/**
 * SPARko dataset ingestion CLI (CONTRACTS §4). Local only: no network, no scheduler, no deploy.
 * `publish` and `rollback` only move `datasets/current.json` and regenerate the `src/data` copy.
 *
 *   tsx scripts/ingest/cli.ts init
 *   tsx scripts/ingest/cli.ts run <source> [--dry-run] [--resume <runId>] [--retire <catalogId>]... [--home-order N] [--overrides <file>]... [--allow-partial]
 *   tsx scripts/ingest/cli.ts review <runId> [--export [file] | --apply <file> --by <name>]
 *   tsx scripts/ingest/cli.ts diff <vA> <vB>
 *   tsx scripts/ingest/cli.ts publish <runId|version> [--yes]
 *   tsx scripts/ingest/cli.ts rollback [--to <version>]
 *   tsx scripts/ingest/cli.ts status
 *
 * Global: --root <dir> (default: the repository root). <source> is a directory with run.json + records.jsonl
 * (Lead 2's extraction output), a manually downloaded PDF, or adapter:feed / adapter:authorized-source (stubs).
 */
import fs from "node:fs";
import path from "node:path";
import { diffVersions, drift, init, listVersions, publish, readManifest, readPointer, rollback } from "./lib/dataset";
import { readLock } from "./lib/lock";
import { RUN_ID_RE, VERSION_RE } from "./lib/paths";
import { applyReview, exportReviewCsv, listRuns, readRunState, runPipeline, STEPS } from "./lib/pipeline";

type Args = { _: string[]; flags: Map<string, string[]> };
const BOOL = new Set(["dry-run", "yes", "json", "help", "allow-partial", "allow-pending"]);

function parseArgs(argv: string[]): Args {
  const a: Args = { _: [], flags: new Map() };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith("--")) {
      a._.push(t);
      continue;
    }
    const [k, inline] = t.slice(2).split("=", 2);
    let v = inline;
    if (v === undefined && !BOOL.has(k) && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) v = argv[++i];
    a.flags.set(k, [...(a.flags.get(k) ?? []), v ?? "true"]);
  }
  return a;
}

const flag = (a: Args, k: string) => a.flags.get(k)?.at(-1);
const flags = (a: Args, k: string) => (a.flags.get(k) ?? []).flatMap((v) => v.split(",")).filter(Boolean);
const has = (a: Args, k: string) => a.flags.has(k);
const print = (v: unknown) => console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2));

function usage(): never {
  print(fs.readFileSync(__filename, "utf8").split("*/")[0].replace(/^\/\*\*?|^ \* ?/gm, ""));
  process.exit(2);
}

function main(argv: string[]): number {
  const a = parseArgs(argv);
  const [cmd, ...rest] = a._;
  const root = path.resolve(flag(a, "root") ?? path.join(__dirname, "..", ".."));
  if (!cmd || has(a, "help")) usage();

  switch (cmd) {
    case "init": {
      const r = init(root, flag(a, "by") ?? "ingest-cli");
      print({ version: r.version, created: r.created, validation: r.manifest.validation.passed, counts: r.manifest.counts });
      return r.manifest.validation.passed ? 0 : 1;
    }
    case "run": {
      const resume = flag(a, "resume");
      if (!rest[0] && !resume) usage();
      const homeOrder = flag(a, "home-order");
      const r = runPipeline(root, {
        source: rest[0] ?? "",
        resume,
        dryRun: has(a, "dry-run"),
        retire: flags(a, "retire"),
        homeOrder: homeOrder ? Number(homeOrder) : null,
        overrides: flags(a, "overrides"),
        allowPartial: has(a, "allow-partial"),
      });
      const s = r.state;
      print({
        runId: r.runId,
        status: s.status,
        dir: path.relative(root, r.dir).replace(/\\/g, "/"),
        executed: r.executed,
        skipped: r.skipped,
        failed: STEPS.filter((n) => s.steps[n].status === "failed").map((n) => ({ step: n, error: s.steps[n].error })),
        version: s.steps.assemble.output?.version ?? null,
        gate: s.steps.publish_gate.output ?? null,
      });
      return s.status === "failed" ? 1 : 0;
    }
    case "review": {
      const runId = rest[0];
      if (!runId || !RUN_ID_RE.test(runId)) usage();
      if (has(a, "apply")) {
        const by = flag(a, "by");
        if (!by || by === "true") throw new Error("--apply needs --by <reviewer name>");
        const r = applyReview(root, runId, path.resolve(flag(a, "apply")!), by);
        print({ ...r, next: `ingest run --resume ${runId}` });
        return r.problems.length ? 1 : 0;
      }
      if (has(a, "export")) {
        const csv = exportReviewCsv(root, runId);
        const out = flag(a, "export");
        if (out && out !== "true") {
          fs.writeFileSync(path.resolve(out), csv);
          print({ written: path.resolve(out), rows: csv.trim().split(/\r?\n/).length - 1 });
        } else process.stdout.write(csv);
        return 0;
      }
      const s = readRunState(root, runId);
      print({ runId, status: s.status, review: s.steps.review.output, gate: s.steps.publish_gate.output });
      return 0;
    }
    case "diff": {
      const [va, vb] = rest;
      if (!va || !vb) usage();
      print(diffVersions(root, va, vb));
      return 0;
    }
    case "publish": {
      let target = rest[0];
      if (!target) usage();
      if (RUN_ID_RE.test(target)) {
        const s = readRunState(root, target);
        if (s.options.dryRun) throw new Error(`run ${target} was a dry run; its version is not in datasets/`);
        if (s.steps.assemble.output?.inDatasets === false) throw new Error(`run ${target} did not pass validation; its version is not in datasets/ (fix and --resume)`);
        const v = s.steps.assemble.output?.version as string | undefined;
        if (!v) throw new Error(`run ${target} has not assembled a version`);
        target = v;
      }
      if (!VERSION_RE.test(target)) throw new Error(`not a version or run id: ${target}`);
      const plan = publish(root, target, { yes: has(a, "yes"), by: flag(a, "by") ?? "ingest-cli" });
      print({ ...plan, note: plan.done ? "pointer moved and src/data regenerated (local only; nothing deployed)" : plan.refused.length ? "refused" : "plan only; re-run with --yes to move the pointer" });
      return plan.refused.length ? 1 : 0;
    }
    case "rollback": {
      // CONTRACTS §4: rollback acts immediately (it is the emergency path); it only moves the pointer, deletes nothing
      print({ ...rollback(root, { to: flag(a, "to"), by: flag(a, "by") ?? "ingest-cli" }), note: "pointer moved back and src/data regenerated (local only; nothing deployed or deleted)" });
      return 0;
    }
    case "status": {
      const p = readPointer(root);
      const m = p ? readManifest(root, p.current) : null;
      print({
        pointer: p,
        versions: listVersions(root),
        current: m && { counts: m.counts, validation: m.validation.passed, catalogs: m.catalogs.filter((c) => c.role === "live").map((c) => c.id) },
        srcDataDrift: p ? drift(root) : null,
        lock: readLock(root),
        runs: listRuns(root).map((r) => ({ runId: r.runId, status: r.status, dryRun: r.options.dryRun, version: r.steps.assemble.output?.version ?? null, updatedAt: r.updatedAt })),
      });
      return 0;
    }
    default:
      usage();
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  console.error(`ingest: ${(e as Error).message}`);
  process.exitCode = 1;
}
