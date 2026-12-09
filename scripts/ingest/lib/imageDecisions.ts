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
 * without two independent passing reviews (other than the producer) counts as a placeholder.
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

/** Why a restore line may not be honoured as a restore (null = it may): recover.py `valid_restore`, minus the ceiling. */
export function restoreRefusal(d: ImageDecision): string | null {
  if (d.decision !== "restore") return "not a restore";
  const revs = d.reviews ?? [];
  if (revs.some((v) => v.verdict !== "pass")) return "a reviewer did not pass it";
  const passes = new Set(revs.filter((v) => v.verdict === "pass").map((v) => v.by));
  if (d.producer) passes.delete(d.producer);
  if (passes.size < 2) return "fewer than two independent passing visual reviews";
  if (!d.quality || !(d.quality in RANK)) return "no quality recorded";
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
