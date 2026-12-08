/**
 * OFFLINE metrics with SYNTHETIC users over the live catalog data. These numbers say how the deterministic ranker
 * behaves for scripted interest patterns. They are NOT real-user satisfaction, click-through or conversion.
 * Set PERS_METRICS_OUT=<file> to write the table (used for handover/s7-final/logs/lead3-offline-metrics.log).
 */
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getProduct } from "@/lib/catalog";
import { applyEvent } from "@/lib/personalization/learn";
import { rankRecommendations } from "@/lib/personalization/rank";
import { newProfile, type Profile } from "@/lib/personalization/schema";
import { at, browse, chat, currentIn, RELEASE_NOW, save } from "./helpers/personalization";

const K = 6;
// Categories with enough current products to hold out unseen ones (sensitive "otroci" is excluded by design).
const CATS = ["nega", "sladkarije", "mesni-izdelki", "ribe", "sir", "pivo", "kava"];

/** Saves 3 products of the category over 2 days, browses it once; the remaining current products are held out. */
function syntheticUser(cat: string): { profile: Profile; saved: string[]; heldOut: Set<string> } {
  const items = currentIn(cat);
  const saved = items.slice(0, 3).map((p) => p.id);
  const profile: Profile = { ...newProfile(`syn-${cat}`, at(-5)), enabled: true };
  applyEvent(profile, save(saved[0]), at(-4));
  applyEvent(profile, browse(cat), at(-4));
  applyEvent(profile, save(saved[1]), at(-1));
  applyEvent(profile, save(saved[2]), at(-1));
  return { profile, saved, heldOut: new Set(items.slice(3).map((p) => p.identityKey)) };
}

function precision(profile: Profile | null, saved: string[], heldOut: Set<string>): number {
  const recs = rankRecommendations(profile, { now: RELEASE_NOW, limit: K, savedProductIds: saved });
  return recs.filter((r) => heldOut.has(getProduct(r.productId)!.identityKey)).length / K;
}

describe("offline synthetic metrics (not real-user satisfaction)", () => {
  const rows = CATS.map((cat) => {
    const { profile, saved, heldOut } = syntheticUser(cat);
    const recs = rankRecommendations(profile, { now: RELEASE_NOW, limit: K, savedProductIds: saved });
    return {
      cat,
      heldOut: heldOut.size,
      cold: precision(null, saved, heldOut),
      personalized: precision(profile, saved, heldOut),
      distinctCategories: new Set(recs.map((r) => getProduct(r.productId)!.categories[0])).size,
      explorationItems: recs.filter((r) => !r.personalized).length,
    };
  });
  const mean = (f: (r: (typeof rows)[number]) => number) => rows.reduce((s, r) => s + f(r), 0) / rows.length;

  it("personalized precision@6 beats the cold start on held-out items of the same category", () => {
    for (const r of rows) expect(r.heldOut).toBeGreaterThanOrEqual(3);
    expect(mean((r) => r.personalized)).toBeGreaterThan(mean((r) => r.cold));
    for (const r of rows) expect(r.personalized).toBeGreaterThanOrEqual(r.cold);
  });

  it("stays diverse (no filter bubble)", () => {
    for (const r of rows) {
      expect(r.distinctCategories).toBeGreaterThanOrEqual(3);
      expect(r.explorationItems).toBeGreaterThanOrEqual(1);
    }
  });

  it("an old interest fades and a new one takes over", () => {
    const old = currentIn("pivo");
    const fresh = currentIn("sir");
    const p: Profile = { ...newProfile("shift", at(-200)), enabled: true };
    applyEvent(p, save(old[0].id), at(-100));
    applyEvent(p, save(old[1].id), at(-99));
    applyEvent(p, chat(["sir"]), at(-1));
    applyEvent(p, save(fresh[0].id), at(0));
    const recs = rankRecommendations(p, { now: RELEASE_NOW, limit: K });
    const cats = recs.map((r) => getProduct(r.productId)!.categories[0]);
    expect(cats.filter((c) => c === "sir").length).toBeGreaterThan(cats.filter((c) => c === "pivo").length);
  });

  it("writes the table when asked", () => {
    const out = process.env.PERS_METRICS_OUT;
    if (!out) return;
    const lines = [
      "OFFLINE SYNTHETIC METRICS - scripted users over live catalog data (clock 2026-12-07T11:00Z).",
      "Not real-user satisfaction, CTR or conversion. Relevant = held-out current products of the user's category.",
      "category | held-out | P@6 cold | P@6 personalized | distinct categories | non-personalized slots",
      ...rows.map((r) => `${r.cat} | ${r.heldOut} | ${r.cold.toFixed(2)} | ${r.personalized.toFixed(2)} | ${r.distinctCategories} | ${r.explorationItems}`),
      `mean | - | ${mean((r) => r.cold).toFixed(3)} | ${mean((r) => r.personalized).toFixed(3)} | ${mean((r) => r.distinctCategories).toFixed(2)} | ${mean((r) => r.explorationItems).toFixed(2)}`,
    ];
    writeFileSync(out, lines.join("\n") + "\n");
  });
});
