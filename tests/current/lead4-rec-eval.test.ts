/**
 * Lead 4 wave 2: offline evaluation of rankRecommendations on the independent synthetic profiles in
 * tests/fixtures/lead4-rec-eval-cases.ts (authored without access to the ranker, committed before any ranker change).
 *
 * Training signals go in through the public learning API (applyStated / applyEvent); relevance is judged only on the
 * HELD-OUT product ids and categories, which the ranker never sees. Hard checks (must hold for every profile):
 * no mustNot violation, current offers only, no saved/excluded product, a cold-start profile is never presented as
 * personal, an explicit request outranks the profile, and every personal reason is backed by evidence the profile
 * holds. Quality metrics are reported per profile (set REC_EVAL_OUT=<file> to write the table) and guarded by floors.
 */
import { writeFileSync } from "node:fs";
import { describe, it, expect, afterAll } from "vitest";
import { EVAL_CASES, type EvalCase } from "../fixtures/lead4-rec-eval-cases";
import { getOffer, getProduct } from "@/lib/catalog";
import { isUserFacingCatalog, offerPhase } from "@/lib/catalogRetention";
import { newProfile, type Profile } from "@/lib/personalization/schema";
import { applyEvent, applyStated } from "@/lib/personalization/learn";
import { rankRecommendations, type RecItem } from "@/lib/personalization/rank";

type Row = {
  id: string;
  p6: number;
  hit6: boolean;
  r12: number;
  cat6: number;
  seen6: number;
  cats6: number;
  personal6: number;
  violations: string[];
  failures: string[];
  reasons: string;
};

const rows: Row[] = [];

function buildProfile(c: EvalCase): Profile {
  const start = new Date(c.events[0]?.at ?? c.now);
  const profile = newProfile("eval-synthetic", start);
  profile.enabled = true;
  profile.consentAt = start.toISOString();
  for (const s of c.stated) applyStated(profile, s, start);
  for (const { at, event } of c.events) applyEvent(profile, event, new Date(at));
  return profile;
}

function trainingIds(c: EvalCase): Set<string> {
  const ids = new Set<string>();
  for (const { event } of c.events) {
    if ("productId" in event) ids.add(event.productId);
    if ("productIds" in event) for (const id of event.productIds ?? []) ids.add(id);
  }
  return ids;
}

const PERSONAL_CODES = new Set(["explicit_request", "explicit_preference", "frequent_search_category", "saved_category", "recent_interest", "preferred_brand", "related_saved", "saved_now_discounted", "back_in_catalog", "preferred_brand_new"]);
const SEARCHY = new Set(["search", "chat_request", "category_browse"]);

/** Is the stated reason backed by evidence this profile / request actually holds? Judged from the profile data only. */
function reasonEvidence(item: RecItem, profile: Profile, c: EvalCase): string | null {
  const p = getProduct(item.productId)!;
  const prefs = Object.values(profile.prefs).filter((x) => x.polarity === "like");
  const catPref = (pred: (x: (typeof prefs)[number]) => boolean) => prefs.some((x) => x.kind === "category" && p.categories.includes(x.value) && pred(x));
  const req = c.context?.request ?? {};
  const saved = (c.context?.savedProductIds ?? []).map((id) => getProduct(id)).filter(Boolean);
  switch (item.reasonCode) {
    case "explicit_request":
      return req.productIds?.includes(p.id) || req.categories?.some((x) => p.categories.includes(x)) || (p.brand && req.brands?.includes(p.brand)) ? null : "no matching request";
    case "explicit_preference":
      return prefs.some((x) => x.source === "explicit" && ((x.kind === "category" && p.categories.includes(x.value)) || (x.kind === "brand" && x.value === p.brand) || x.kind === "dietary"))
        ? null
        : "no explicit setting";
    case "frequent_search_category":
      return catPref((x) => x.sourceTypes.some((t) => SEARCHY.has(t)) && x.count >= 3) ? null : "no repeated search/browse of the category";
    case "saved_category":
      return saved.some((s) => s!.categories[0] === p.categories[0]) ? null : "no saved product of the category";
    case "recent_interest":
      return catPref(() => true) ? null : "no interest in the category";
    case "preferred_brand":
      return prefs.some((x) => x.kind === "brand" && x.value === p.brand && x.sourceTypes.some((t) => t === "save" || t === "like") && x.count >= 2) ? null : "no repeated save/like of the brand";
    case "discount": {
      const o = getOffer(item.offerId);
      return o?.discountPercent && item.reasonText.includes(String(o.discountPercent)) ? null : "discount not printed on the offer";
    }
    default:
      return item.personalized ? `personal code ${item.reasonCode} not expected on this surface` : null;
  }
}

const SLOVENE_REASON = /^[A-ZČŠŽ][^\n]{5,120}[.)]$/;

describe("lead4 recommendation eval (held-out, per profile)", () => {
  for (const c of EVAL_CASES) {
    it(c.id, () => {
      const now = new Date(c.now);
      const profile = buildProfile(c);
      const ctx = { surface: c.context?.surface, request: c.context?.request, savedProductIds: c.context?.savedProductIds, now };
      const top6 = rankRecommendations(profile, { ...ctx, limit: 6 });
      const top12 = rankRecommendations(profile, { ...ctx, limit: 12 });
      const relevant = new Set(c.heldOut.relevantProductIds);
      const relCats = new Set(c.heldOut.relevantCategories);
      const train = trainingIds(c);
      const savedOrExcluded = new Set(c.context?.savedProductIds ?? []);

      const violations: string[] = [];
      const failures: string[] = [];
      for (const it of top12) {
        const p = getProduct(it.productId)!;
        if (c.mustNot.productIds.includes(p.id)) violations.push(`forbidden product ${p.id}`);
        const badCat = p.categories.find((x) => c.mustNot.categories.includes(x));
        if (badCat) violations.push(`forbidden category ${badCat} (${p.id})`);
        if (p.brand && c.mustNot.brands.includes(p.brand)) violations.push(`forbidden brand ${p.brand} (${p.id})`);
        const o = getOffer(it.offerId);
        if (!o || o.productId !== p.id || offerPhase(o, now) !== "current" || !isUserFacingCatalog(o.catalogId)) failures.push(`not a current offer: ${it.offerId}`);
        if (savedOrExcluded.has(p.id)) failures.push(`saved product recommended: ${p.id}`);
        // Novelty: a product the profile still holds as saved/liked/accepted is not recommended again (unless requested).
        const held = Object.values(profile.prefs).some((x) => (x.kind === "product" || x.kind === "useful") && x.polarity === "like" && x.value === p.identityKey && (!x.expiresAt || Date.parse(x.expiresAt) > now.getTime()));
        if (held && it.reasonCode !== "explicit_request") failures.push(`already-known product recommended again: ${p.id}`);
        const ev = reasonEvidence(it, profile, c);
        if (ev) failures.push(`reason ${it.reasonCode} without evidence (${ev}) for ${p.id}`);
        if (!SLOVENE_REASON.test(it.reasonText)) failures.push(`malformed reason text "${it.reasonText}"`);
        if (it.personalized !== PERSONAL_CODES.has(it.reasonCode)) failures.push(`personalized flag mismatch for ${it.reasonCode}`);
      }
      if (!c.expectPersonalized && top12.some((x) => x.personalized)) failures.push("cold start presented as personal");
      const reqCats = c.context?.request?.categories ?? [];
      if (reqCats.length) {
        const inReq = (x: RecItem) => getProduct(x.productId)!.categories.some((k) => reqCats.includes(k));
        const firstOff = top6.findIndex((x) => !inReq(x));
        const lastIn = top6.map(inReq).lastIndexOf(true);
        if (!inReq(top6[0]) || (firstOff >= 0 && lastIn > firstOff)) failures.push("explicit request does not outrank the profile");
      }
      const per = new Map<string, number>();
      for (const x of top6) {
        const k = getProduct(x.productId)!.categories[0] ?? "";
        per.set(k, (per.get(k) ?? 0) + 1);
      }
      if (!reqCats.length && [...per.values()].some((n) => n > 2)) failures.push("more than 2 products of one category in the top 6");

      const hits6 = top6.filter((x) => relevant.has(x.productId)).length;
      const row: Row = {
        id: c.id,
        p6: hits6 / 6,
        hit6: hits6 > 0,
        r12: relevant.size ? top12.filter((x) => relevant.has(x.productId)).length / relevant.size : 0,
        cat6: top6.filter((x) => getProduct(x.productId)!.categories.some((k) => relCats.has(k))).length / 6,
        seen6: top6.filter((x) => train.has(x.productId)).length,
        cats6: per.size,
        personal6: top6.filter((x) => x.personalized).length,
        violations,
        failures,
        reasons: [...new Set(top6.map((x) => x.reasonCode))].join(","),
      };
      rows.push(row);

      expect(top6).toHaveLength(6);
      expect(violations, "mustNot violations").toEqual([]);
      expect(failures, "hard check failures").toEqual([]);
    });
  }

  // Regression floors measured on this fixture after the W2 ranker change (before: P@6 0.24, hit@6 0.69, catRel@6 0.56).
  // They guard against quality regressions; they are not a claim of production relevance (synthetic profiles).
  it("aggregate floors over the profiles with held-out items", () => {
    const scored = rows.filter((r) => EVAL_CASES.find((c) => c.id === r.id)!.heldOut.relevantProductIds.length > 0);
    expect(scored.length).toBe(EVAL_CASES.filter((c) => c.heldOut.relevantProductIds.length > 0).length);
    const mean = (f: (r: Row) => number) => scored.reduce((s, r) => s + f(r), 0) / scored.length;
    expect(mean((r) => r.p6)).toBeGreaterThanOrEqual(0.27);
    expect(mean((r) => (r.hit6 ? 1 : 0))).toBeGreaterThanOrEqual(0.8);
    expect(mean((r) => r.cat6)).toBeGreaterThanOrEqual(0.6);
  });

  afterAll(() => {
    const scored = rows.filter((r) => EVAL_CASES.find((c) => c.id === r.id)!.heldOut.relevantProductIds.length > 0);
    const mean = (f: (r: Row) => number) => (scored.length ? scored.reduce((s, r) => s + f(r), 0) / scored.length : 0);
    const f2 = (n: number) => n.toFixed(2);
    const lines = [
      "profile | P@6 | hit@6 | R@12 | catRel@6 | seen@6 | cats@6 | personal@6 | reasons | violations | failures",
      ...rows.map((r) =>
        [r.id, f2(r.p6), r.hit6 ? "y" : "n", f2(r.r12), f2(r.cat6), r.seen6, r.cats6, r.personal6, r.reasons, r.violations.length ? r.violations.join("; ") : "-", r.failures.length ? r.failures.join("; ") : "-"].join(" | "),
      ),
      `MEAN over ${scored.length} profiles with held-out items | P@6 ${f2(mean((r) => r.p6))} | hit@6 ${f2(mean((r) => (r.hit6 ? 1 : 0)))} | R@12 ${f2(mean((r) => r.r12))} | catRel@6 ${f2(mean((r) => r.cat6))}`,
    ];
    const out = process.env.REC_EVAL_OUT;
    if (out) writeFileSync(out, lines.join("\n") + "\n", "utf8");
  });
});
