/**
 * SPARko dataset ingestion CLI (CONTRACTS §4; operator flow in docs/data/INGEST.md). Local only: no network, no
 * scheduler, no deploy. `publish` and `rollback` only move `datasets/current.json` and regenerate the `src/data` copy.
 *
 *   tsx scripts/ingest/cli.ts init
 *   tsx scripts/ingest/cli.ts ingest <pdf|folder> [--dry-run] [--catalog-id <id>] [--allow-partial]   (alias: add)
 *   tsx scripts/ingest/cli.ts run <source> [--dry-run] [--resume <runId>] [--catalog-id <id>] [--retire <catalogId>]... [--home-order N] [--overrides <file>]... [--allow-partial]
 *   tsx scripts/ingest/cli.ts upload <pdf> [--name <file.pdf>]           (manual upload: integrity check, copy into <root>/.ingest/inbox)
 *   tsx scripts/ingest/cli.ts discover [--adapter local|feed|authorized-source] [--inbox <dir>]
 *        read-only, scheduler-compatible triage; exit 0 nothing new, 3 new edition(s) waiting, 1 error/rejected
 *   tsx scripts/ingest/cli.ts validate <runId>          (quality report: <run>/quality.json + quality.md)
 *   tsx scripts/ingest/cli.ts review <runId> [--html | --export [file] | --apply <file> --by <name>]
 *   tsx scripts/ingest/cli.ts audit <runId|version> [--export [file] [--n <N>, default all] [--seed <hex>] | --apply <file> --by <name>]
 *   tsx scripts/ingest/cli.ts diff <vA> <vB>
 *   tsx scripts/ingest/cli.ts publish <runId|version> [--yes --by <name>] [--allow-pending]
 *   tsx scripts/ingest/cli.ts rollback [--to <version>] [--yes --by <name> --reason "<why>"] [--accept-image-regressions]
 *        --accept-image-regressions: required to roll back to a grandfathered release (sprint 6) that shows images the
 *        S8 image rules / reviewed decision log forbid; the history records the acknowledgement
 *   tsx scripts/ingest/cli.ts repair [--yes --by <name>]
 *   tsx scripts/ingest/cli.ts snapshot-images [--yes --by <name>]
 *        version an image-only change of src/data (image metadata / placement geometry only; refuses anything else)
 *   tsx scripts/ingest/cli.ts status
 *
 * Global: --root <dir> (default: the repository root). <source> is a directory with run.json + records.jsonl
 * (Lead 2's extraction output), a manually downloaded PDF, or adapter:feed / adapter:authorized-source (stubs).
 * `ingest` takes one PDF or a folder of PDFs: integrity check, duplicate/edition check, then one run per new PDF
 * (sequential, each building on the previous version). It never publishes.
 */
import fs from "node:fs";
import path from "node:path";
import { applyAudit, auditStatus, exportAudit } from "./lib/audit";
import { diffVersions, init, listVersions, pointerState, readManifest } from "./lib/dataset";
import { readLock } from "./lib/lock";
import { RUN_ID_RE, runDir as runDirOf, VERSION_RE } from "./lib/paths";
import { runBatch } from "./lib/batch";
import { discover, uploadPdf } from "./lib/discover";
import { applyReview, exportReviewCsv, listRuns, readRunState, runPipeline, STEPS } from "./lib/pipeline";
import { qualityReport, writeReviewPage } from "./lib/quality";
import { health, publish, readHistory, repair, rollback, snapshotImages } from "./lib/release";

type Args = { _: string[]; flags: Map<string, string[]> };
const BOOL = new Set(["dry-run", "yes", "json", "help", "allow-partial", "allow-pending", "html", "accept-image-regressions"]);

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
const by = (a: Args) => {
  const b = flag(a, "by");
  return b && b !== "true" ? b : undefined;
};

function usage(): never {
  print(fs.readFileSync(__filename, "utf8").split("*/")[0].replace(/^\/\*\*?|^ \* ?/gm, ""));
  process.exit(2);
}

/** A run id resolves to the version it assembled into datasets/. */
function resolveVersion(root: string, target: string): string {
  if (RUN_ID_RE.test(target)) {
    const s = readRunState(root, target);
    if (s.options.dryRun) throw new Error(`run ${target} was a dry run; its version is not in datasets/`);
    if (s.steps.assemble.output?.inDatasets === false) throw new Error(`run ${target} did not pass validation; its version is not in datasets/ (fix and --resume)`);
    const v = s.steps.assemble.output?.version as string | undefined;
    if (!v) throw new Error(`run ${target} has not assembled a version`);
    return v;
  }
  if (!VERSION_RE.test(target)) throw new Error(`not a version or run id: ${target}`);
  return target;
}

function main(argv: string[]): number {
  const a = parseArgs(argv);
  const [cmd, ...rest] = a._;
  const root = path.resolve(flag(a, "root") ?? path.join(__dirname, "..", ".."));
  if (!cmd || has(a, "help")) usage();

  switch (cmd) {
    case "init": {
      const r = init(root, by(a) ?? "ingest-cli");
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
        ...(flag(a, "catalog-id") ? { catalogId: flag(a, "catalog-id") } : {}),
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
    case "ingest":
    case "add": {
      if (!rest[0]) usage();
      const r = runBatch(
        root,
        path.resolve(rest[0]),
        { dryRun: has(a, "dry-run"), allowPartial: has(a, "allow-partial"), ...(flag(a, "catalog-id") ? { catalogId: flag(a, "catalog-id") } : {}) },
        (line) => console.error(line),
      );
      print({
        batchId: r.batchId,
        manifest: r.manifest,
        dryRun: r.dryRun,
        base: r.base,
        candidate: r.candidate,
        items: r.items.map((it) => ({ file: path.basename(it.file), status: it.status, catalogId: it.edition?.catalogId ?? null, reason: it.reason ?? null, run: it.run ?? null })),
        next: r.next,
      });
      return r.items.some((it) => it.status === "rejected" || (it.run?.failed.length ?? 0) > 0) ? 1 : 0;
    }
    case "upload": {
      if (!rest[0]) usage();
      print(uploadPdf(root, path.resolve(rest[0]), flag(a, "name") ? { name: flag(a, "name") } : {}));
      return 0;
    }
    case "discover": {
      const inbox = flag(a, "inbox");
      const r = discover(root, { adapter: flag(a, "adapter") ?? "local", ...(inbox ? { inbox: path.resolve(inbox) } : {}) });
      print(r);
      return r.exitCode;
    }
    case "validate": {
      const runId = rest[0];
      if (!runId || !RUN_ID_RE.test(runId)) usage();
      const q = qualityReport(root, runId);
      const rel = path.relative(root, runDirOf(root, runId)).replace(/\\/g, "/");
      print({ ...q, files: [`${rel}/quality.json`, `${rel}/quality.md`] });
      return q.verdict === "blocked" ? 1 : 0;
    }
    case "review": {
      const runId = rest[0];
      if (!runId || !RUN_ID_RE.test(runId)) usage();
      if (has(a, "html")) {
        const r = writeReviewPage(root, runId);
        print({ ...r, open: r.file, note: "static page; edit decisions there, download the CSV and apply it with review --apply" });
        return 0;
      }
      if (has(a, "apply")) {
        const who = by(a);
        if (!who) throw new Error("--apply needs --by <reviewer name>");
        const r = applyReview(root, runId, path.resolve(flag(a, "apply")!), who);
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
    case "audit": {
      if (!rest[0]) usage();
      const version = resolveVersion(root, rest[0]);
      if (has(a, "apply")) {
        const who = by(a);
        if (!who) throw new Error("--apply needs --by <auditor name>");
        const r = applyAudit(root, version, path.resolve(flag(a, "apply")!), who);
        print({
          version,
          passed: r.passed,
          problems: r.problems,
          signoff: r.entry,
          corrections: r.corrections,
          next: r.problems.length
            ? "fix the sheet and apply again (nothing was recorded)"
            : r.passed
              ? `ingest publish ${version} --yes --by <name>`
              : `audit FAILED: ingest run --resume <runId> --overrides ${r.corrections ?? "<corrections file>"}; the new version needs its own audit`,
        });
        return r.passed ? 0 : 1;
      }
      if (has(a, "export")) {
        const n = flag(a, "n");
        const r = exportAudit(root, version, { n: n ? Number(n) : undefined, seed: flag(a, "seed") });
        const out = flag(a, "export");
        if (out && out !== "true") {
          fs.writeFileSync(path.resolve(out), r.csv);
          print({ written: path.resolve(out), ...r.entry, legacy: r.legacy });
        } else process.stdout.write(r.csv);
        return 0;
      }
      print({ version, audit: auditStatus(root, version) });
      return 0;
    }
    case "diff": {
      const [va, vb] = rest;
      if (!va || !vb) usage();
      print(diffVersions(root, va, vb));
      return 0;
    }
    case "publish": {
      if (!rest[0]) usage();
      const version = resolveVersion(root, rest[0]);
      const plan = publish(root, version, { yes: has(a, "yes"), by: by(a), allowPending: has(a, "allow-pending") });
      const { offers, ...summary } = plan;
      print({
        ...summary,
        offers: offers && { added: offers.added, removed: offers.removed, changed: offers.changed, fullDiff: offers.file },
        note: plan.done
          ? plan.resync
            ? "src/data re-synced to the current version (local only; nothing deployed)"
            : "pointer moved and src/data regenerated (local only; nothing deployed)"
          : plan.refused.length
            ? "REFUSED: nothing changed"
            : plan.resync
              ? "already current and src/data matches; nothing to do"
              : `plan only; re-run with --yes --by <name> to move the pointer`,
      });
      if (offers?.head.length) print(`first ${offers.head.length} offer change(s) (full list: ${offers.file}):\n${offers.head.join("\n")}`);
      return plan.refused.length ? 1 : 0;
    }
    case "rollback": {
      const r = rollback(root, { to: flag(a, "to"), by: by(a), reason: flag(a, "reason") === "true" ? undefined : flag(a, "reason"), yes: has(a, "yes"), acceptImageRegressions: has(a, "accept-image-regressions") });
      // review M3 B-M1: the emergency rollback past the decision log names every product it brings back (stderr, loud)
      for (const w of r.warnings ?? []) console.error(`\n${"!".repeat(72)}\n${w}\n${"!".repeat(72)}`);
      print({
        ...r,
        note: r.done
          ? "pointer moved back and src/data regenerated (local only; nothing deployed or deleted)"
          : r.refused.length
            ? "REFUSED: nothing changed"
            : r.from === r.to
              ? "already current and src/data matches; nothing to do"
              : "plan only; re-run with --yes --by <name> to roll back",
      });
      return r.refused.length ? 1 : 0;
    }
    case "snapshot-images": {
      const r = snapshotImages(root, { by: by(a), yes: has(a, "yes") });
      print({
        base: r.base,
        version: r.version,
        reused: r.reused ?? false,
        imageFields: r.proof && { ok: r.proof.ok, products: r.proof.productsChanged, total: r.proof.imageFieldsChanged, byField: r.proof.byField },
        nonImageDifferences: r.proof && r.proof.problemCount ? { count: r.proof.problemCount, classes: r.proof.problemClasses, examples: r.proof.problems } : null,
        assets: r.assets && { checked: r.assets.checked, problems: r.assets.problems.length, examples: r.assets.problems.slice(0, 10) },
        refused: r.refused,
        note: r.done
          ? `${r.note}; pointer moved to ${r.version} (local only; nothing deployed). Undo: ingest rollback --yes --by <name> --reason "<why>"`
          : r.refused.length
            ? "REFUSED: nothing changed"
            : "plan only; re-run with --yes --by <name> to write the version and move the pointer",
      });
      return r.refused.length ? 1 : 0;
    }
    case "repair": {
      const yes = has(a, "yes");
      const r = repair(root, { by: by(a), yes });
      const planOnly = !yes && !r.refused.length && !r.before.ok;
      print({
        ...r,
        next: r.refused.length
          ? "refused; nothing changed"
          : r.done
            ? null
            : r.before.ok
              ? "healthy; nothing to repair"
              : "PLAN ONLY (no --yes): nothing changed. Re-run with --yes --by <name> to re-sync src/data to the pointer and record it",
      });
      if (planOnly) console.error("ingest repair: plan only, nothing changed; re-run with --yes --by <name>");
      // L-R6-1: a repair that was needed but not applied is not a success (exit 2), so scripts cannot mistake it for one
      return r.refused.length ? 1 : r.done ? (r.after.ok ? 0 : 1) : planOnly ? 2 : 0;
    }
    case "status": {
      const { pointer: p, error: pointerError } = pointerState(root);
      if (pointerError) {
        // L-R6-2: report an unusable pointer instead of crashing
        print({
          pointer: `invalid (${pointerError})`,
          healthy: false,
          versions: listVersions(root),
          lastHistory: readHistory(root).slice(-3),
          fix: "nothing was changed. Restore the pointer file (git checkout -- datasets/current.json, or rewrite it to name lastHistory's last `to` version), then run `ingest status` and `ingest repair --yes --by <name>`",
          lock: readLock(root),
        });
        return 1;
      }
      const m = p ? readManifest(root, p.current) : null;
      const h = health(root);
      print({
        pointer: p,
        healthy: h.ok,
        versions: listVersions(root),
        current: m && { counts: m.counts, validation: m.validation.passed, catalogs: m.catalogs.filter((c) => c.role === "live").map((c) => c.id), audit: auditStatus(root, p!.current).state },
        srcDataDrift: p ? h.srcDataDrift : null,
        historyMatchesPointer: h.historyMatchesPointer,
        leftoverStaging: h.staging,
        fix: h.ok ? null : "ingest repair --yes --by <name> (re-syncs src/data to the pointer and records it; refuses unless the pointer names a validated, audited release)",
        lastHistory: readHistory(root).slice(-5),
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
