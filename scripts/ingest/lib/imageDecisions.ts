/**
 * The reviewed image decision log (`scripts/catalog/images/decisions.jsonl`, written by `python -m
 * scripts.catalog.images recover record`) seen from `ingest`. Read only: no ingest, publish, rollback or reprocess
 * step ever writes, rewrites or truncates the log. Its decisions bind every dataset:
 *
 *   placeholder  the product must not show an image (quality needs_review or missing), whatever a later import,
 *                re-import or reprocess of the same PDF produces for it
 *   restore      the product shows either exactly the reviewed pixels (src under the reviewed asset directory,
 *                quality at most the decision's) or no image at all; never a different, unreviewed picture
 *
 * The latest line per productId wins (the log is append-only), as in recover.py `load_decisions`. A restore line
 * that recover.py `valid_restore` would refuse counts as a placeholder: a failing review, a review listing an unsafe
 * defect (UNSAFE below), the producer among the passing reviewers, fewer than two independent passing reviews, or a
 * quality that is not restorable or above the line's ceiling (default acceptable_source).
 */
import fs from "node:fs";
import path from "node:path";
import type { Product } from "../../../src/lib/types";

export type ImageQuality = "verified_clean" | "acceptable_source" | "needs_review" | "missing";
export const IMAGE_QUALITIES: readonly ImageQuality[] = ["verified_clean", "acceptable_source", "needs_review", "missing"];
const RANK: Record<ImageQuality, number> = { missing: 0, needs_review: 1, acceptable_source: 2, verified_clean: 3 };

export type ImageDecision = {
  productId: string;
  decision: "restore" | "placeholder";
  producer?: string;
  quality?: ImageQuality;
  ceiling?: string;
  masterSha256?: string;
  recipe?: { method?: string };
  reviews?: { by?: string; verdict?: string; defects?: string[] }[];
  line: number;
};

export const DECISIONS_REL = ["scripts", "catalog", "images", "decisions.jsonl"] as const;
export const decisionsPath = (root: string) => path.join(root, ...DECISIONS_REL);

export type DecisionLog = { file: string | null; decisions: Map<string, ImageDecision>; errors: string[] };

/** Loads `<root>/scripts/catalog/images/decisions.jsonl` (absent: no decisions). Unreadable lines are reported, never skipped silently. */
export function loadImageDecisions(root: string): DecisionLog {
  const file = decisionsPath(root);
  const decisions = new Map<string, ImageDecision>();
  const errors: string[] = [];
  if (!fs.existsSync(file)) return { file: null, decisions, errors };
  fs.readFileSync(file, "utf8")
    .split(/\r?\n/)
    .forEach((text, i) => {
      if (!text.trim()) return;
      try {
        const r = JSON.parse(text) as Omit<ImageDecision, "line">;
        if (typeof r.productId !== "string" || (r.decision !== "restore" && r.decision !== "placeholder")) throw new Error("needs productId and decision restore|placeholder");
        decisions.set(r.productId, { ...r, line: i + 1 });
      } catch (e) {
        errors.push(`decisions.jsonl line ${i + 1}: ${(e as Error).message}`);
      }
    });
  return { file, decisions, errors };
}

/** Defects that keep the placeholder whatever the verdict: recover.py `UNSAFE` (= reviews.py / apply.final_quality). */
export const UNSAFE_DEFECTS: ReadonlySet<string> = new Set(["cut_off", "partial_product", "wrong_product", "name_mismatch", "price_badge", "text_contamination", "neighbour_contamination"]);
/** Qualities a restore may carry, lowest first (recover.py `valid_restore` order). */
const RESTORABLE = ["acceptable_source", "verified_clean"] as const;

/**
 * Why a restore line may not be honoured as a restore (null = it may). Parity with recover.py `valid_restore`, in its
 * order, plus two stricter checks: every review must name its reviewer, and the reviewed pixels must carry a sha256.
 */
export function restoreRefusal(d: ImageDecision): string | null {
  if (d.decision !== "restore") return "not a restore";
  const revs = d.reviews ?? [];
  if (revs.some((v) => v.verdict !== "pass")) return "a reviewer did not pass it";
  if (revs.some((v) => (v.defects ?? []).some((x) => UNSAFE_DEFECTS.has(x)))) return "a reviewer reported an unsafe defect";
  if (revs.some((v) => typeof v.by !== "string" || !v.by.trim())) return "a review names no reviewer";
  const passes = new Set(revs.map((v) => v.by));
  if (d.producer !== undefined && passes.has(d.producer)) return "producer reviewed own candidate";
  if (passes.size < 2) return `${passes.size} independent passing reviews (< 2)`;
  const ceiling = d.ceiling ?? "acceptable_source";
  const qi = RESTORABLE.indexOf(d.quality as (typeof RESTORABLE)[number]);
  const ci = RESTORABLE.indexOf(ceiling as (typeof RESTORABLE)[number]);
  if (ci < 0) return `ceiling ${ceiling} is not a restorable quality`;
  if (qi < 0 || qi > ci) return `quality ${d.quality ?? "(none)"} above ceiling ${ceiling}`;
  if (!d.masterSha256 || !/^[0-9a-f]{64}$/.test(d.masterSha256)) return "no reviewed pixel sha256";
  return null;
}

/** Public directory prefix of the reviewed asset of a restore decision. */
export function reviewedPrefix(d: ImageDecision): string {
  return d.recipe?.method === "v2" ? `/products/v2/${d.productId}/` : `/products/v3/${d.productId}/${(d.masterSha256 ?? "").slice(0, 12)}/`;
}

/** Effective quality of a dataset image (absent = a pre-S7 legacy row, which the app shows like acceptable_source). */
export const effectiveQuality = (image: Product["image"]): ImageQuality => (image.quality as ImageQuality | undefined) ?? "acceptable_source";

/** Why the product's image breaks its decision (null = honoured). */
export function decisionViolation(p: Product, d: ImageDecision): string | null {
  const q = effectiveQuality(p.image);
  if (RANK[q] <= RANK.needs_review) return null; // no image shown: honours every decision
  if (d.decision === "placeholder") return `placeholder decision (line ${d.line}) but shows ${p.image.src} as ${p.image.quality ?? "legacy (no quality)"}`;
  const why = restoreRefusal(d);
  if (why) return `restore decision (line ${d.line}) is not reviewed (${why}) but shows ${p.image.src}`;
  if (!p.image.src.startsWith(reviewedPrefix(d))) return `restore decision (line ${d.line}) reviewed ${reviewedPrefix(d)} but shows ${p.image.src}`;
  if (RANK[q] > RANK[d.quality!]) return `restore decision (line ${d.line}) allows ${d.quality}, dataset says ${q}`;
  return null;
}

/**
 * The image a freshly staged product gets when the log has a decision for it (ingest re-import / reprocess of a PDF
 * whose products were reviewed before). placeholder -> needs_review; a reviewed v3 restore whose asset files exist in
 * one of `publicRoots` -> exactly those files at the decision's quality; anything else -> needs_review (no guess).
 */
export function imageFromDecision(d: ImageDecision, image: Product["image"], publicRoots: string[]): { image: Product["image"]; applied: string } {
  const hide = (why: string) => ({ image: { ...image, quality: "needs_review" as const }, applied: why });
  if (d.decision === "placeholder") return hide("placeholder");
  const why = restoreRefusal(d);
  if (why) return hide(`restore not honoured: ${why}`);
  if (d.recipe?.method === "v2") return hide("restore (v2 asset) is applied by recover apply, not by ingest");
  const prefix = reviewedPrefix(d);
  for (const root of publicRoots) {
    const dir = path.join(root, ...prefix.split("/").filter(Boolean));
    if (!fs.existsSync(dir)) continue;
    const sizes = fs
      .readdirSync(dir)
      .map((f) => /^(\d+)\.webp$/.exec(f))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b);
    if (!sizes.length) continue;
    const variants = sizes.map((s) => ({ src: `${prefix}${s}.webp`, width: s, height: s }));
    const main = variants.find((v) => v.width === 320) ?? variants[variants.length - 1];
    return { image: { src: main.src, width: main.width, height: main.height, variants, quality: d.quality! }, applied: `restore ${prefix}` };
  }
  return hide(`restore asset ${prefix} not present`);
}
