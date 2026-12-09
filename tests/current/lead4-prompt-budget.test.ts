/**
 * S8 Lead 4 wave 2 (cost control): what personalization adds to a chat turn.
 * - Switch OFF / not opted in: hints are null, the profile block is empty and the core user message is byte-identical
 *   to a turn without personalization (no extra prompt tokens, no extra model call: personalization never calls a
 *   model, it only adds this block to the one existing request).
 * - Switch ON + opted in: the block is bounded. Size is measured here for a typical and a worst-case profile; tokens
 *   are estimated from characters (~3.5 chars per token for Slovenian text with ids). Offline, no model.
 */
import { describe, expect, it } from "vitest";
import { products } from "@/lib/catalog";
import type { CorePersonalHints } from "@/lib/assistant/v2/contracts";
import { coreUserMessage, personalHintsBlock } from "@/lib/assistant/v2/core/prompt";

const estTokens = (chars: number) => Math.ceil(chars / 3.5);
const blockChars = (h: CorePersonalHints) => personalHintsBlock(h).join("\n").length + 1; // + the joining newline

const typical: CorePersonalHints = {
  categories: [
    { label: "Kava in čaj", source: "inferred" },
    { label: "Sadje", source: "explicit" },
  ],
  brands: [{ name: "Barcaffe", source: "inferred" }],
  dislikes: { categories: ["Ribe"], brands: [] },
  rejectedProductIds: [],
  priceSensitivity: null,
  discountInterest: "da",
};

const long = (n: number) => "X".repeat(n);
const worst: CorePersonalHints = {
  categories: Array.from({ length: 8 }, (_, i) => ({ label: long(60) + i, source: "inferred" as const })),
  brands: Array.from({ length: 8 }, (_, i) => ({ name: long(60) + i, source: "inferred" as const })),
  dislikes: { categories: Array.from({ length: 8 }, () => long(60)), brands: Array.from({ length: 8 }, () => long(60)) },
  rejectedProductIds: products.slice(0, 20).map((p) => p.id),
  priceSensitivity: "kakovost",
  discountInterest: "da",
};

describe("profile block prompt budget", () => {
  it("no hints: no block and the turn message is identical to one without personalization", () => {
    expect(personalHintsBlock(null)).toEqual([]);
    expect(personalHintsBlock(undefined)).toEqual([]);
    const empty: CorePersonalHints = { categories: [], brands: [], dislikes: { categories: [], brands: [] }, rejectedProductIds: [], priceSensitivity: null, discountInterest: null };
    expect(personalHintsBlock(empty)).toEqual([]);
    const base = coreUserMessage("Imaš kavo v akciji?", [], "stanje");
    expect(coreUserMessage("Imaš kavo v akciji?", [], "stanje", null)).toBe(base);
    expect(coreUserMessage("Imaš kavo v akciji?", [], "stanje", empty)).toBe(base);
  });

  it("opted in: the block is bounded (typical and worst case measured)", () => {
    const t = blockChars(typical);
    const w = blockChars(worst);
    console.log(`profile block: typical ${t} chars ~${estTokens(t)} tokens; worst case ${w} chars ~${estTokens(w)} tokens`);
    expect(t).toBeLessThan(700);
    expect(w).toBeLessThan(3200);
  });
});
