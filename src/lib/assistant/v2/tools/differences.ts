/**
 * Pre-computed product attribute facts and the differences between two products, so the model never has to read
 * them out of names. Every value comes from the knowledge layer (printed wording only) or the catalog record; an
 * attribute unknown for either product is not reported as a difference (never guessed).
 */
import { getKnowledge, valueOf, type DietFlag } from "@/lib/catalog/knowledge";
import type { Product } from "@/lib/types";

export type AttributeFacts = {
  /** Head-noun lemma of the product kind ("mleko", "jogurt"), null when unknown. */
  kind: string | null;
  brand: string | null;
  line: string | null;
  /** Total pack content in base units (g / ml / kos), null when unknown or approximate range. */
  pack_total: { amount: number; unit: "g" | "ml" | "kos" } | null;
  pack_count: number | null;
  fat_percent: number | null;
  /** Printed variant ids (zero, light, bio, brez_laktoze …). */
  variants: string[];
  /** Printed diet markers only. */
  diet: DietFlag[];
};

export type DifferenceAttribute = "kind" | "brand" | "line" | "pack_total" | "pack_count" | "fat_percent" | "variants" | "diet";
/** One difference: reference value vs candidate value (as display-safe strings / numbers). */
export type Difference = { attribute: DifferenceAttribute; reference: string | number | null; candidate: string | number | null };

export function attributeFacts(p: Product): AttributeFacts {
  const k = getKnowledge(p.id);
  const pack = k ? valueOf(k.pack) : null;
  return {
    kind: k ? valueOf(k.subType) : null,
    brand: p.brand,
    line: p.line,
    pack_total: pack && !pack.range ? { amount: pack.total, unit: pack.unit } : null,
    pack_count: pack ? pack.count : null,
    fat_percent: k ? valueOf(k.fatPercent) : null,
    variants: k ? [...k.variants.value].sort() : [],
    diet: k ? (Object.keys(k.diet) as DietFlag[]).sort() : [],
  };
}

const fmtPack = (t: AttributeFacts["pack_total"]) => (t ? `${t.amount} ${t.unit}` : null);
const fmtList = (xs: string[]) => (xs.length ? xs.join(", ") : "none");

/** Differences of candidate vs reference. Attributes unknown on either side are skipped, except variants / diet (printed or not). */
export function differences(ref: AttributeFacts, cand: AttributeFacts): Difference[] {
  const out: Difference[] = [];
  const both = <T,>(a: T | null, b: T | null) => a !== null && b !== null;
  if (both(ref.kind, cand.kind) && ref.kind !== cand.kind) out.push({ attribute: "kind", reference: ref.kind, candidate: cand.kind });
  if ((ref.brand ?? "") !== (cand.brand ?? "") && (ref.brand || cand.brand)) out.push({ attribute: "brand", reference: ref.brand, candidate: cand.brand });
  if (ref.line && cand.line && ref.line !== cand.line) out.push({ attribute: "line", reference: ref.line, candidate: cand.line });
  if (both(ref.pack_total, cand.pack_total) && (ref.pack_total!.amount !== cand.pack_total!.amount || ref.pack_total!.unit !== cand.pack_total!.unit)) {
    out.push({ attribute: "pack_total", reference: fmtPack(ref.pack_total), candidate: fmtPack(cand.pack_total) });
  }
  if (both(ref.pack_count, cand.pack_count) && ref.pack_count !== cand.pack_count) out.push({ attribute: "pack_count", reference: ref.pack_count, candidate: cand.pack_count });
  if (both(ref.fat_percent, cand.fat_percent) && ref.fat_percent !== cand.fat_percent) out.push({ attribute: "fat_percent", reference: ref.fat_percent, candidate: cand.fat_percent });
  if (ref.variants.join() !== cand.variants.join()) out.push({ attribute: "variants", reference: fmtList(ref.variants), candidate: fmtList(cand.variants) });
  if (ref.diet.join() !== cand.diet.join()) out.push({ attribute: "diet", reference: fmtList(ref.diet), candidate: fmtList(cand.diet) });
  return out;
}

/** Pack size comparison on the same unit: candidate / reference ratio, null when not comparable. */
export function sizeRatio(ref: AttributeFacts, cand: AttributeFacts): number | null {
  if (!ref.pack_total || !cand.pack_total || ref.pack_total.unit !== cand.pack_total.unit || ref.pack_total.amount <= 0) return null;
  return cand.pack_total.amount / ref.pack_total.amount;
}
