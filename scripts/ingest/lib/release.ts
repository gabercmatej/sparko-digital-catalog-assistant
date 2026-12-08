/**
 * publish / rollback / repair (CONTRACTS §4; review findings C4, H8, M4). Local only: they move
 * `datasets/current.json` and regenerate the `src/data` copy; nothing is deployed and nothing is deleted.
 *
 * Gates (publish): the version's files match its manifest; its build validation passed AND a re-validation now, against
 * the current version, passes; no id of the current version stops resolving; a passing human audit (`ingest audit`)
 * covers exactly the offers it adds or changes (the sprint 6 live version is grandfathered by id); no schema-invalid
 * extractor line is unresolved; no review item is pending unless `--allow-pending --by` (recorded in the history);
 * `--yes` and `--by <name>`. Without `--yes` it only prints the plan and writes the per-offer diff.
 *
 * Crash safety (H8): the new `src/data` files are staged in a temp dir on the same volume, their hashes are checked
 * against the manifest, each file is renamed into place, and the pointer is written LAST (temp + rename). An
 * interruption at any step leaves either the old pointer (src/data drifts from it: `status` shows it, `repair` or a
 * repeated `publish` fixes it) or the new pointer with a complete src/data. `datasets/history.jsonl` is append-only.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Offer, Product } from "../../../src/lib/types";
import { auditStatus, releaseAuditStatus, runsForVersion, type AuditStatus } from "./audit";
import { type DatasetDiff, diffVersions, drift, listVersions, parseTexts, readManifest, readPointer, readVersionTexts, validateDataset, verifyVersion, writePointer } from "./dataset";
import { renameRetry, sha256, writeAtomic } from "./fsutil";
import { withLock } from "./lock";
import { DATA_FILES, datasetsDir, ingestDir, srcDataDir, VERSION_RE } from "./paths";
import { cleanText } from "./records";
import type { Loaded } from "./types";

// ------------------------------------------------------------------ history (append-only)

export type HistoryEntry = {
  at: string;
  action: "publish" | "rollback" | "repair";
  from: string | null;
  to: string;
  by: string;
  audit?: { state: AuditStatus["state"]; by?: string; at?: string; fileSha256?: string; marker?: string };
  allowPending?: { pending: number; runId: string | null };
  note?: string;
  /** rollback only: why (required for new rollback entries; older entries have none) */
  reason?: string;
};

export const historyPath = (root: string) => path.join(datasetsDir(root), "history.jsonl");

export function readHistory(root: string): HistoryEntry[] {
  const f = historyPath(root);
  if (!fs.existsSync(f)) return [];
  return fs
    .readFileSync(f, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as HistoryEntry);
}

function appendHistory(root: string, e: HistoryEntry): void {
  fs.mkdirSync(datasetsDir(root), { recursive: true });
  fs.appendFileSync(historyPath(root), JSON.stringify(e) + "\n");
}

// ------------------------------------------------------------------ crash-safe src/data sync

/** Test hook: throw at a named point to prove recovery (never set by the CLI). */
export type FailPoint = "after-stage" | "mid-swap" | "before-pointer" | "before-history";
type Hooks = { failAt?: FailPoint };
const fail = (h: Hooks, p: FailPoint) => {
  if (h.failAt === p) throw new Error(`injected failure at ${p}`);
};

/**
 * Makes `src/data` byte-identical to `version`: stage every file in `.ingest/staging-*` (same volume), verify the
 * staged hashes against the manifest, then rename each differing file into place. Idempotent.
 */
export function syncSrcData(root: string, version: string, hooks: Hooks = {}): string[] {
  const bad = verifyVersion(root, version);
  if (bad.length) throw new Error(bad.join("; "));
  const m = readManifest(root, version);
  const texts = readVersionTexts(root, version);
  const stage = path.join(ingestDir(root), `staging-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  fs.mkdirSync(stage, { recursive: true });
  const swapped: string[] = [];
  try {
    for (const f of DATA_FILES) fs.writeFileSync(path.join(stage, f), texts[f]);
    for (const f of DATA_FILES)
      if (sha256(fs.readFileSync(path.join(stage, f))) !== m.files[f]?.sha256) throw new Error(`staged ${f} does not match the manifest of ${version}`);
    fail(hooks, "after-stage");
    fs.mkdirSync(srcDataDir(root), { recursive: true });
    for (const f of DATA_FILES) {
      const target = path.join(srcDataDir(root), f);
      if (fs.existsSync(target) && sha256(fs.readFileSync(target)) === m.files[f].sha256) continue;
      renameRetry(path.join(stage, f), target);
      swapped.push(f);
      if (swapped.length === 1) fail(hooks, "mid-swap");
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  const drifted = drift(root, version);
  if (drifted.length) throw new Error(`src/data copy failed: ${drifted.join(", ")}`);
  return swapped;
}

// ------------------------------------------------------------------ per-offer diff

type OfferView = { o: Offer; p: Product | undefined };
const offerViews = (d: Loaded) => {
  const products = new Map([...d.catalog.products, ...d.historical.products].map((p) => [p.id, p]));
  return new Map<string, OfferView>([...d.catalog.offers, ...d.historical.offers].map((o) => [o.id, { o, p: products.get(o.productId) }]));
};
const eur = (c: number | null | undefined) => (c == null ? "-" : (c / 100).toFixed(2));
const loyalty = (o: Offer) => [o.conditions.spPlusRequired ? "SPAR plus" : "", o.conditions.couponRequired ? "kupon" : ""].filter(Boolean).join("+") || "-";
const nameOf = (v: OfferView) => cleanText([v.p?.brand, v.p?.name, v.p?.packSize].filter(Boolean).join(" "), 80) ?? v.o.productId;
const line = (sign: string, v: OfferView) =>
  `${sign} ${v.o.id} | ${v.o.catalogId} | ${nameOf(v)} | ${eur(v.o.priceCents)} (reg ${eur(v.o.regularPriceCents)}) | ${v.o.validity.from ?? "?"}..${v.o.validity.to ?? "?"} | ${loyalty(v.o)}`;

export type OfferDiff = { added: number; removed: number; changed: number; lines: string[] };

/** Every added (+), removed (-) and changed (~) offer between two datasets, with the user-visible fields. */
export function offerDiff(a: Loaded | null, b: Loaded): OfferDiff {
  const A = a ? offerViews(a) : new Map<string, OfferView>();
  const B = offerViews(b);
  const lines: string[] = [];
  let added = 0;
  let removed = 0;
  let changed = 0;
  for (const [id, v] of [...B].sort(([x], [y]) => x.localeCompare(y))) {
    const old = A.get(id);
    if (!old) {
      added++;
      lines.push(line("+", v));
      continue;
    }
    const fields: [string, string, string][] = [
      ["name", nameOf(old), nameOf(v)],
      ["price", eur(old.o.priceCents), eur(v.o.priceCents)],
      ["regularPrice", eur(old.o.regularPriceCents), eur(v.o.regularPriceCents)],
      ["validity", `${old.o.validity.from}..${old.o.validity.to}`, `${v.o.validity.from}..${v.o.validity.to}`],
      ["loyalty", loyalty(old.o), loyalty(v.o)],
    ];
    const diffs = fields.filter(([, x, y]) => x !== y);
    if (diffs.length) lines.push(`~ ${id}: ${diffs.map(([k, x, y]) => `${k} ${x} -> ${y}`).join("; ")}`);
    else if (JSON.stringify(old.o) !== JSON.stringify(v.o)) lines.push(`~ ${id}: other fields (conditions/verification/unit price)`);
    else continue;
    changed++;
  }
  for (const [id, v] of [...A].sort(([x], [y]) => x.localeCompare(y)))
    if (!B.has(id)) {
      removed++;
      lines.push(line("-", v));
    }
  return { added, removed, changed, lines };
}

// ------------------------------------------------------------------ publish

export type PublishPlan = {
  version: string;
  from: string | null;
  diff: DatasetDiff | null;
  offers: { added: number; removed: number; changed: number; file: string; head: string[] } | null;
  audit: AuditStatus | null;
  pendingReview: number;
  invalidRecords: number;
  refused: string[];
  done: boolean;
  /** true when the version was already current and only src/data was re-synced (or nothing had to change). */
  resync?: boolean;
};

export type PublishOpts = { yes?: boolean; by?: string; allowPending?: boolean } & Hooks;

const who = (by: string | undefined) => {
  const b = cleanText(by ?? "", 80);
  return b && b !== "true" ? b : null;
};

/** The history line's record of the audit that let a version become (or stay) the release. */
const auditRecord = (a: AuditStatus): NonNullable<HistoryEntry["audit"]> =>
  a.state === "legacy" ? { state: "legacy", marker: a.marker } : a.state === "passed" ? { state: "passed", by: a.entry.by, at: a.entry.at, fileSha256: a.entry.fileSha256 } : { state: a.state };

/**
 * R6-03: what stops `version` from being the release that src/data is copied from - by publish re-run, rollback or
 * repair alike: its files must match its manifest, its build validation must have passed, and a human audit must have
 * passed (`releaseAuditStatus`: against the base it was signed off on) or the version must be the grandfathered one.
 */
export function releaseRefusals(root: string, version: string): string[] {
  const bad = verifyVersion(root, version);
  if (bad.length) return bad;
  const out: string[] = [];
  const m = readManifest(root, version);
  if (!m.validation.passed) out.push(`${version} failed its build validation (${m.validation.checks.filter((c) => !c.pass).map((c) => c.name).join(", ")})`);
  const a = releaseAuditStatus(root, version);
  if (a.state === "missing") out.push(`${version} has no human audit`);
  else if (a.state === "failed") out.push(`the audit of ${version} by ${a.entry.by} failed`);
  else if (a.state === "stale") out.push(`the audit of ${version} does not cover its files (${a.reason})`);
  return out;
}

/** The plan (always) and, with `yes` + `by` and no refusal, the publication. */
export function publish(root: string, version: string, opts: PublishOpts = {}): PublishPlan {
  const go = (): PublishPlan => {
    if (!VERSION_RE.test(version) || !listVersions(root).includes(version)) throw new Error(`unknown dataset version ${version}`);
    const pointer = readPointer(root);
    const by = who(opts.by);
    const refused: string[] = [];
    if (opts.yes && !by) refused.push("--by <name> is required: the history records who published");

    // already current: only heal a drifted src/data (idempotent re-run after an interrupted publish)
    if (pointer?.current === version) {
      refused.push(...releaseRefusals(root, version));
      const drifted = drift(root, version);
      const audit = releaseAuditStatus(root, version);
      const plan: PublishPlan = { version, from: version, diff: null, offers: null, audit, pendingReview: 0, invalidRecords: 0, refused, done: false, resync: true };
      if (!drifted.length || refused.length || !opts.yes) return plan;
      syncSrcData(root, version, opts);
      appendHistory(root, { at: new Date().toISOString(), action: "repair", from: version, to: version, by: by!, audit: auditRecord(audit), note: `publish re-run re-synced src/data (${drifted.join(", ")})` });
      return { ...plan, done: true };
    }

    refused.push(...verifyVersion(root, version));
    const m = readManifest(root, version);
    if (!m.validation.passed) refused.push(`build validation failed: ${m.validation.checks.filter((c) => !c.pass).map((c) => c.name).join(", ")}`);
    const next = parseTexts(readVersionTexts(root, version));
    const cur = pointer ? parseTexts(readVersionTexts(root, pointer.current)) : null;
    const recheck = validateDataset(root, next, cur).filter((c) => !c.pass);
    if (recheck.length) refused.push(`re-validation at publish time failed: ${recheck.map((c) => `${c.name}: ${c.detail}`).join("; ")}`);
    const diff = pointer ? diffVersions(root, pointer.current, version) : null;
    if (diff?.lostIds.length) refused.push(`${diff.lostIds.length} id(s) of ${pointer!.current} would stop resolving (e.g. ${diff.lostIds.slice(0, 3).join(", ")})`);
    if (diff?.aliases.removed.length) refused.push(`alias(es) removed: ${diff.aliases.removed.slice(0, 3).join(", ")}`);

    const audit = auditStatus(root, version);
    if (audit.state === "missing") refused.push(`no human audit: ingest audit ${version} --export <file>, check the rows against the PDF, ingest audit ${version} --apply <file> --by <name>`);
    else if (audit.state === "failed")
      refused.push(`the audit by ${audit.entry.by} failed (${audit.entry.wrong} wrong, ${audit.entry.rejected} rejected): apply the corrections (${audit.entry.corrections ?? "see the audit sheet"}) with ingest run --resume <runId> --overrides <file>; the corrected version needs its own audit`);
    else if (audit.state === "stale") refused.push(`the audit is stale (${audit.reason}): export and audit again`);

    const run = runsForVersion(root, version)[0] ?? null;
    const invalidRecords = run?.invalidRecords ?? 0;
    const pendingReview = run?.pendingReview ?? 0;
    if (invalidRecords) refused.push(`${invalidRecords} schema-invalid extractor line(s) are unresolved in run ${run!.runId}: reject them (ingest review ${run!.runId} --export / --apply) or re-extract; --allow-pending does not cover them`);
    if (pendingReview && !(opts.allowPending && by)) refused.push(`${pendingReview} review item(s) of run ${run!.runId} are pending: decide them (ingest review ${run!.runId}) or publish with --allow-pending --by <name>`);

    const od = offerDiff(cur, next);
    const diffFile = run ? path.join(run.dir, `publish-diff-${version}.txt`) : path.join(ingestDir(root), "plans", `publish-diff-${version}.txt`);
    writeAtomic(diffFile, `# offers ${pointer?.current ?? "(none)"} -> ${version}: +${od.added} -${od.removed} ~${od.changed}\n${od.lines.join("\n")}\n`);
    const plan: PublishPlan = {
      version,
      from: pointer?.current ?? null,
      diff,
      offers: { added: od.added, removed: od.removed, changed: od.changed, file: path.relative(root, diffFile).replace(/\\/g, "/"), head: od.lines.slice(0, 20) },
      audit,
      pendingReview,
      invalidRecords,
      refused,
      done: false,
    };
    if (refused.length || !opts.yes) return plan;

    syncSrcData(root, version, opts);
    fail(opts, "before-pointer");
    const at = new Date().toISOString();
    writePointer(root, { current: version, previous: pointer?.current ?? null, publishedAt: at, publishedBy: by! });
    fail(opts, "before-history");
    appendHistory(root, {
      at,
      action: "publish",
      from: pointer?.current ?? null,
      to: version,
      by: by!,
      audit: auditRecord(audit),
      ...(pendingReview ? { allowPending: { pending: pendingReview, runId: run?.runId ?? null } } : {}),
    });
    return { ...plan, done: true };
  };
  return opts.yes ? withLock(root, "ingest publish", go) : go();
}

// ------------------------------------------------------------------ rollback

export type RollbackPlan = { from: string; to: string; diff: DatasetDiff | null; refused: string[]; done: boolean };

/**
 * Points current back at `previous` (or `to`) and regenerates src/data; deletes nothing. Needs `by`; without `yes`
 * it only returns the plan. The target's build validation must have passed, and it is re-validated now.
 */
export function rollback(root: string, opts: { to?: string; by?: string; reason?: string; yes?: boolean } & Hooks = {}): RollbackPlan {
  const go = (): RollbackPlan => {
    const pointer = readPointer(root);
    if (!pointer) throw new Error("no datasets/current.json; run `ingest init` first");
    const target = opts.to ?? pointer.previous;
    if (!target) throw new Error("no previous version to roll back to");
    if (!VERSION_RE.test(target) || !listVersions(root).includes(target)) throw new Error(`unknown dataset version ${target}`);
    const by = who(opts.by);
    const refused: string[] = [];
    if (!by) refused.push("--by <name> is required: the history records who rolled back");
    const reason = cleanText(opts.reason ?? "", 200);
    if (!reason) refused.push("--reason \"<text>\" is required: the history records why the pointer moved back");
    // R6-03: a rollback target must be a release (validated and audited, or grandfathered), like a publish
    refused.push(...releaseRefusals(root, target));
    const audit = releaseAuditStatus(root, target);
    if (target === pointer.current) {
      const drifted = drift(root, target);
      if (!drifted.length || refused.length || !opts.yes) return { from: target, to: target, diff: null, refused, done: false };
      syncSrcData(root, target, opts);
      appendHistory(root, { at: new Date().toISOString(), action: "repair", from: target, to: target, by: by!, audit: auditRecord(audit), note: `rollback re-run re-synced src/data (${drifted.join(", ")})` });
      return { from: target, to: target, diff: null, refused, done: true };
    }
    // full re-validation of the target on its own (no append-only/compatibility rules: a rollback is allowed to stop
    // resolving the ids the rolled-back version added; diff.lostIds reports them); its assets are checked for what
    // the current version does not already ship (the asset files are never deleted by the CLI)
    const tgt = parseTexts(readVersionTexts(root, target));
    const own = validateDataset(root, tgt, null).filter((c) => c.name !== "assets");
    const assets = validateDataset(root, tgt, parseTexts(readVersionTexts(root, pointer.current))).filter((c) => c.name === "assets");
    const recheck = [...own, ...assets].filter((c) => !c.pass);
    if (recheck.length) refused.push(`re-validation of ${target} failed: ${recheck.map((c) => `${c.name}: ${c.detail}`).join("; ")}`);
    const plan: RollbackPlan = { from: pointer.current, to: target, diff: diffVersions(root, pointer.current, target), refused, done: false };
    if (refused.length || !opts.yes) return plan;
    syncSrcData(root, target, opts);
    fail(opts, "before-pointer");
    const at = new Date().toISOString();
    writePointer(root, { current: target, previous: pointer.current, publishedAt: at, publishedBy: by! });
    fail(opts, "before-history");
    appendHistory(root, { at, action: "rollback", from: pointer.current, to: target, by: by!, audit: auditRecord(audit), reason: reason! });
    return { ...plan, done: true };
  };
  return opts.yes ? withLock(root, "ingest rollback", go) : go();
}

// ------------------------------------------------------------------ repair + health

export type Health = { current: string | null; srcDataDrift: string[]; historyMatchesPointer: boolean; staging: string[]; ok: boolean };

/** Drift of src/data from the pointer, a pointer move without a history line, and leftover staging dirs. */
export function health(root: string): Health {
  const p = readPointer(root);
  const hist = readHistory(root);
  const last = hist.at(-1);
  const historyMatchesPointer = !p || (hist.length === 0 ? true : last!.to === p.current);
  const dir = path.join(root, ".ingest");
  const staging = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.startsWith("staging-")) : [];
  const srcDataDrift = p ? drift(root) : [];
  return { current: p?.current ?? null, srcDataDrift, historyMatchesPointer, staging, ok: !srcDataDrift.length && historyMatchesPointer && !staging.length };
}

export type RepairPlan = { current: string; before: Health; after: Health; resynced: string[]; audit: AuditStatus; refused: string[]; done: boolean };

/**
 * Brings src/data back to the pointer's version after an interrupted publish/rollback, removes leftover staging dirs,
 * and records a pointer move that has no history line (the history itself is only appended to). Never moves the pointer.
 * R6-03: like publish and rollback it needs `--yes` and `--by` (without `--yes` it only returns the plan), and it
 * refuses - changing nothing - unless the pointer names a release (`releaseRefusals`: files match the manifest,
 * validation passed, human audit passed or grandfathered). A hand-edited pointer to anything else is not "repaired".
 */
export function repair(root: string, opts: { by?: string; yes?: boolean } & Hooks = {}): RepairPlan {
  const go = (): RepairPlan => {
    const p = readPointer(root);
    if (!p) throw new Error("no datasets/current.json; run `ingest init` first");
    const before = health(root);
    const by = who(opts.by);
    const refused: string[] = [];
    if (!by) refused.push("--by <name> is required: the history records who repaired");
    const gate = releaseRefusals(root, p.current);
    if (gate.length)
      refused.push(
        `datasets/current.json names ${p.current}, which is not a release that repair may copy into src/data: ${gate.join("; ")}. ` +
          `Move the pointer with \`ingest publish <version> --yes --by <name>\` or \`ingest rollback --to <version> --yes --by <name> --reason "<why>"\``,
      );
    const audit = releaseAuditStatus(root, p.current);
    const plan: RepairPlan = { current: p.current, before, after: before, resynced: [], audit, refused, done: false };
    if (refused.length || !opts.yes) return plan;
    for (const s of before.staging) fs.rmSync(path.join(root, ".ingest", s), { recursive: true, force: true });
    const resynced = before.srcDataDrift.length ? syncSrcData(root, p.current, opts) : [];
    if (resynced.length || !before.historyMatchesPointer)
      appendHistory(root, {
        at: new Date().toISOString(),
        action: "repair",
        from: readHistory(root).at(-1)?.to ?? null,
        to: p.current,
        by: by!,
        audit: auditRecord(audit),
        note: [
          resynced.length ? `re-synced src/data (${resynced.join(", ")})` : "",
          before.historyMatchesPointer ? "" : `pointer moved to ${p.current} (${p.publishedBy}, ${p.publishedAt}) without a history line`,
        ]
          .filter(Boolean)
          .join("; "),
      });
    return { ...plan, after: health(root), resynced, done: true };
  };
  return opts.yes ? withLock(root, "ingest repair", go) : go();
}
