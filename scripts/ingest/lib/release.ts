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
 *
 * snapshot-images (S7 D7): the only sanctioned way to version an image migration. It turns the current src/data into a
 * new version ONLY if it proves the change against the current version is image-only (lib/imageonly.ts), records an
 * `image-snapshot` audit entry (not an offer audit) and moves the pointer with the same staging + manifest-hash +
 * pointer-last machinery as publish. `rollback` reverses it; `publish <version>` re-applies it over its own base.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Offer, Product } from "../../../src/lib/types";
import { auditStatus, legacyMarker, recordImageSnapshot, releaseAuditStatus, runsForVersion, type AuditStatus, type ImageSnapshotEntry } from "./audit";
import {
  buildManifest,
  computeVersion,
  type DatasetDiff,
  diffVersions,
  drift,
  filesDigest,
  findVersionWithSameFiles,
  imageMetadataComplete,
  listVersions,
  parseTexts,
  readManifest,
  readPointer,
  readSrcTexts,
  readVersionTexts,
  validateDataset,
  verifyVersion,
  writePointer,
  writeVersion,
} from "./dataset";
import { decisionViolation, loadImageDecisions } from "./imageDecisions";
import { imageAssetProblems, imageOnlyProof, type ImageOnlyProof } from "./imageonly";
import { renameRetry, sha256, writeAtomic } from "./fsutil";
import { withLock } from "./lock";
import { DATA_FILES, datasetsDir, ingestDir, publicDir, srcDataDir, VERSION_RE, versionDir } from "./paths";
import { cleanText } from "./records";
import type { Loaded } from "./types";

// ------------------------------------------------------------------ history (append-only)

export type HistoryEntry = {
  at: string;
  action: "publish" | "rollback" | "repair" | "snapshot-images";
  from: string | null;
  to: string;
  by: string;
  audit?: { state: AuditStatus["state"]; by?: string; at?: string; fileSha256?: string; marker?: string; base?: string };
  allowPending?: { pending: number; runId: string | null };
  note?: string;
  /** rollback only: why (required for new rollback entries; older entries have none) */
  reason?: string;
  /**
   * rollback to a grandfathered release, or to a release that was live before and breaks decisions logged since
   * (`rules: ["image_decisions"]`): the operator's explicit `--accept-image-regressions` acknowledgement that the
   * target shows `products` product(s) the S8 image rules (`rules`) or the decision log forbid
   */
  imageRegressionsAccepted?: { rules: string[]; products: number };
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
  a.state === "legacy"
    ? { state: "legacy", marker: a.marker }
    : a.state === "passed"
      ? { state: "passed", by: a.entry.by, at: a.entry.at, fileSha256: a.entry.fileSha256 }
      : a.state === "image_only"
        ? { state: "image_only", by: a.entry.by, at: a.entry.at, base: a.entry.base }
        : { state: a.state };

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

export type RollbackPlan = {
  from: string;
  to: string;
  diff: DatasetDiff | null;
  refused: string[];
  done: boolean;
  warnings?: string[];
  /** grandfathered target, or a once-live target against decisions logged since: products shown against the S8 image rules / decision log */
  imageRegressions?: { rules: string[]; products: number; accepted: boolean };
};

/**
 * S8 image rules (complete image-quality metadata, the human image decisions of scripts/catalog/images/decisions.jsonl)
 * that a grandfathered legacy release (LEGACY_VERSIONS, bound to its content digest) predates. A rollback to that
 * release stays possible (it is the emergency path), but only with the operator's explicit acknowledgement
 * (`acceptImageRegressions`, CLI `--accept-image-regressions`) on top of --yes/--by/--reason: without it the rollback
 * is refused with the number of live products the target would show against these rules, and with it the history
 * entry records the acknowledgement. Every NEW version (build, snapshot, publish of a built version) must meet them.
 * The same flag is the emergency path back to any release the pointer has been at before when only image_decisions
 * fails (the log is global and append-only, so a later decision can fail every earlier release): refused without it,
 * allowed with it after a loud warning that lists the product ids, and recorded in the history. Publish never has it.
 */
const PRE_LEGACY_RULES: ReadonlySet<string> = new Set(["image_metadata", "image_decisions"]);

/**
 * Points current back at `previous` (or `to`) and regenerates src/data; deletes nothing. Needs `by`; without `yes`
 * it only returns the plan. The target's build validation must have passed, and it is re-validated now.
 */
export function rollback(root: string, opts: { to?: string; by?: string; reason?: string; yes?: boolean; acceptImageRegressions?: boolean } & Hooks = {}): RollbackPlan {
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
    const failed = [...own, ...assets].filter((c) => !c.pass);
    const legacy = legacyMarker(root, target);
    const predates = legacy ? failed.filter((c) => PRE_LEGACY_RULES.has(c.name)) : [];
    // Review M3 B-M1: the decision log is global and append-only, so one later decision can make every earlier release
    // fail image_decisions. A target the pointer has been at before may still be rolled back to with the explicit
    // acknowledgement (the emergency path); a target never live, an unreadable log or any other failure stays refused.
    const logCheck = !legacy && wasLive(root, pointer, target) ? failed.find((c) => c.name === "image_decisions") : undefined;
    const logOverride = logCheck && !loadImageDecisions(root).errors.length ? logCheck : undefined;
    const recheck = failed.filter((c) => !predates.includes(c) && c !== logOverride);
    if (recheck.length) refused.push(`re-validation of ${target} failed: ${recheck.map((c) => `${c.name}: ${c.detail}`).join("; ")}`);
    const warnings = predates.map((c) => `${target} is the grandfathered ${legacy} release and predates the rule ${c.name}: ${c.detail}`);
    let decisionIds: string[] = [];
    if (logOverride) {
      decisionIds = decisionViolationIds(root, tgt.catalog.products);
      warnings.push(
        `WARNING: ${target} was live before but breaks ${decisionIds.length} reviewed image decision(s) logged since (scripts/catalog/images/decisions.jsonl); after this rollback these product(s) show images the log forbids until a new version is published: ${decisionIds.join(", ")}`,
      );
      if (!opts.acceptImageRegressions)
        refused.push(
          `re-validation of ${target} failed: image_decisions: ${logOverride.detail}; ${target} was live before, so re-run with --accept-image-regressions to roll back anyway (emergency path, recorded in the history)`,
        );
    }
    let regressions: RollbackPlan["imageRegressions"];
    if (predates.length) {
      const rules = predates.map((c) => c.name);
      const products = imageRegressionCount(root, tgt.catalog.products);
      const accepted = !!opts.acceptImageRegressions;
      regressions = { rules, products, accepted };
      if (!accepted)
        refused.push(
          `${target} is the grandfathered ${legacy} release and would show ${products} product(s) against the S8 image rules (${predates.map((c) => `${c.name}: ${c.detail.split(":")[0]}`).join(", ")}): images missing an image state or that the reviewed decision log says must be placeholders; re-run with --accept-image-regressions to roll back anyway (recorded in the history)`,
        );
    }
    if (logOverride) regressions = { rules: ["image_decisions"], products: decisionIds.length, accepted: !!opts.acceptImageRegressions };
    const plan: RollbackPlan = { from: pointer.current, to: target, diff: diffVersions(root, pointer.current, target), refused, done: false, ...(warnings.length ? { warnings } : {}), ...(regressions ? { imageRegressions: regressions } : {}) };
    if (refused.length || !opts.yes) return plan;
    syncSrcData(root, target, opts);
    fail(opts, "before-pointer");
    const at = new Date().toISOString();
    writePointer(root, { current: target, previous: pointer.current, publishedAt: at, publishedBy: by! });
    fail(opts, "before-history");
    appendHistory(root, { at, action: "rollback", from: pointer.current, to: target, by: by!, audit: auditRecord(audit), reason: reason!, ...(predates.length ? { note: `pre-S8 image rules not met: ${predates.map((c) => c.name).join(", ")}` } : logOverride ? { note: `image decisions overridden (--accept-image-regressions): ${decisionIds.join(", ")}` } : {}), ...(regressions ? { imageRegressionsAccepted: { rules: regressions.rules, products: regressions.products } } : {}) });
    return { ...plan, done: true };
  };
  return opts.yes ? withLock(root, "ingest rollback", go) : go();
}

/** True when the pointer has been at `version` (every history line's from/to was a pointer value; init writes none). */
function wasLive(root: string, pointer: { current: string; previous: string | null }, version: string): boolean {
  return pointer.current === version || pointer.previous === version || readHistory(root).some((e) => e.from === version || e.to === version);
}

/** Live products that break their decision in scripts/catalog/images/decisions.jsonl. */
function decisionViolationIds(root: string, products: Product[]): string[] {
  const log = loadImageDecisions(root);
  return products.filter((p) => {
    const d = log.decisions.get(p.id);
    return !!d && decisionViolation(p, d) !== null;
  }).map((p) => p.id);
}

/** Live products that break image_metadata or their decision in scripts/catalog/images/decisions.jsonl (each counted once). */
function imageRegressionCount(root: string, products: Product[]): number {
  const log = loadImageDecisions(root);
  return products.filter((p) => {
    if (!imageMetadataComplete(p)) return true;
    const d = log.decisions.get(p.id);
    return !!d && decisionViolation(p, d) !== null;
  }).length;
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

// ------------------------------------------------------------------ snapshot-images (S7 D7)

export type SnapshotPlan = {
  base: string;
  version: string | null;
  proof: ImageOnlyProof | null;
  assets: { checked: number; problems: string[] } | null;
  refused: string[];
  done: boolean;
  /** the same files are already an image-only snapshot of `base` in datasets/ (nothing new written) */
  reused?: boolean;
  note?: string;
};

export type SnapshotOpts = { yes?: boolean; by?: string; today?: string; assetRoots?: string[] } & Hooks;

export const snapshotNote = (p: ImageOnlyProof) =>
  `image-only snapshot, no offer data changed, ${p.imageFieldsChanged} image fields changed ` +
  `(${p.productsChanged} products: ${p.productImageFields} product image fields; ${p.placementGeometry} placement geometries)`;

/**
 * Creates a new LOCAL dataset version from the current src/data only if it proves that src/data differs from the
 * pointer's version in product image metadata (and image-derived placement geometry) alone, that every referenced
 * product image exists, and that the dataset validates. Refuses with a diff summary otherwise. With `yes` + `by` it
 * writes the version (files, then manifest), records the image-snapshot audit entry, syncs src/data (a no-op: it is
 * the source) and moves the pointer last, with a `snapshot-images` history line. Without `yes` it returns the plan.
 */
export function snapshotImages(root: string, opts: SnapshotOpts = {}): SnapshotPlan {
  const go = (): SnapshotPlan => {
    const pointer = readPointer(root);
    if (!pointer) throw new Error("no datasets/current.json; run `ingest init` first");
    const base = pointer.current;
    const by = who(opts.by);
    const refused: string[] = [];
    const plan = (x: Partial<SnapshotPlan>): SnapshotPlan => ({ base, version: null, proof: null, assets: null, refused, done: false, ...x });
    if (opts.yes && !by) refused.push("--by <name> is required: the history and the audit log record who made the snapshot");
    const gate = releaseRefusals(root, base);
    if (gate.length) refused.push(`the current version ${base} is not a release: ${gate.join("; ")}`);
    if (!drift(root, base).length) {
      refused.push(`src/data is byte-identical to the current version ${base}: nothing to snapshot`);
      return plan({});
    }
    const texts = readSrcTexts(root);
    const baseTexts = readVersionTexts(root, base);
    const proof = imageOnlyProof(baseTexts, texts);
    if (!proof.ok)
      refused.push(
        `src/data differs from ${base} in ${proof.problemCount} non-image place(s) (${Object.entries(proof.problemClasses)
          .map(([k, n]) => `${k}: ${n}`)
          .join("; ")}); e.g. ${proof.problems.slice(0, 5).join(" | ")}. Offer data changes need a pipeline run and a human audit`,
      );
    else if (proof.imageFieldsChanged === 0) refused.push(`src/data differs from ${base} only in formatting, not in any image field: nothing to snapshot`);
    const assetRoots = [...(opts.assetRoots ?? []), publicDir(root)];
    const assets = imageAssetProblems(assetRoots, texts);
    if (assets.problems.length) refused.push(`${assets.problems.length} referenced product image(s) missing or wrong: ${assets.problems.slice(0, 5).join("; ")}`);
    if (!proof.ok) return plan({ proof, assets });

    const d = parseTexts(texts);
    const checks = validateDataset(root, d, parseTexts(baseTexts), opts.assetRoots);
    const failed = checks.filter((c) => !c.pass);
    if (failed.length) refused.push(`validation failed: ${failed.map((c) => `${c.name}: ${c.detail}`).join("; ")}`);
    const version = findVersionWithSameFiles(root, texts) ?? computeVersion(texts, opts.today);
    const note = snapshotNote(proof);
    const existing = listVersions(root).includes(version);
    const status = existing ? releaseAuditStatus(root, version) : null;
    const reused = status?.state === "image_only" && status.entry.base === base;
    if (existing && !reused && status?.state !== "missing")
      refused.push(`version ${version} already exists with audit state ${status!.state}; it is not an image-only snapshot of ${base}`);
    const out = plan({ version, proof, assets, note, ...(reused ? { reused } : {}) });
    if (refused.length || !opts.yes) return out;

    if (!existing) writeVersion(versionDir(root, version), texts, buildManifest(root, texts, d, checks, version, { base: readManifest(root, base) }));
    const bad = verifyVersion(root, version);
    if (bad.length) throw new Error(bad.join("; "));
    const at = new Date().toISOString();
    if (!reused) {
      const entry: ImageSnapshotEntry = {
        type: "image-snapshot",
        at,
        version,
        base,
        by: by!,
        filesSha256: filesDigest(texts),
        baseFilesSha256: filesDigest(baseTexts),
        productsChanged: proof.productsChanged,
        imageFieldsChanged: proof.imageFieldsChanged,
        productImageFields: proof.productImageFields,
        placementGeometry: proof.placementGeometry,
        byField: proof.byField,
        note,
      };
      recordImageSnapshot(root, entry);
    }
    const gateNew = releaseRefusals(root, version);
    if (gateNew.length) throw new Error(`the snapshot ${version} is not a release after writing it: ${gateNew.join("; ")}`);
    syncSrcData(root, version, opts);
    fail(opts, "before-pointer");
    writePointer(root, { current: version, previous: base, publishedAt: at, publishedBy: by! });
    fail(opts, "before-history");
    appendHistory(root, { at, action: "snapshot-images", from: base, to: version, by: by!, audit: auditRecord(releaseAuditStatus(root, version)), note });
    return { ...out, done: true };
  };
  return opts.yes ? withLock(root, "ingest snapshot-images", go) : go();
}
