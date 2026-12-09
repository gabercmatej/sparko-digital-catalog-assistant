import { describe, it, expect } from "vitest";
import { EVAL_CASES, EVAL_NOW } from "../fixtures/lead4-rec-eval-cases";
import { activeProducts } from "@/lib/activeCatalog";
import { getProduct, products } from "@/lib/catalog";
import { shoppingEventSchema } from "@/lib/personalization/schema";
import { newProfile } from "@/lib/personalization/schema";
import { applyEvent, applyStated } from "@/lib/personalization/learn";
import { dietVerdict } from "@/lib/personalization/diet";

const now = new Date(EVAL_NOW);
const active = new Set(activeProducts(now).map((p) => p.id));
const slugs = new Set(products.flatMap((p) => p.categories));
const DAY = 86_400_000;

describe("lead4 recommendation eval cases (data validity)", () => {
  it("has 12-14 cases with unique kebab-case ids and a large active catalog", () => {
    expect(EVAL_CASES.length).toBeGreaterThanOrEqual(12);
    expect(EVAL_CASES.length).toBeLessThanOrEqual(14);
    const ids = EVAL_CASES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(active.size).toBeGreaterThan(300);
  });

  for (const c of EVAL_CASES) {
    describe(c.id, () => {
      const trainingIds = new Set<string>();
      for (const { event } of c.events) {
        if ("productId" in event) trainingIds.add(event.productId);
        if ("productIds" in event) for (const id of event.productIds ?? []) trainingIds.add(id);
      }
      const used = new Set([...trainingIds, ...(c.context?.savedProductIds ?? []), ...(c.context?.request?.productIds ?? [])]);
      const diets = c.stated.filter((s) => s.kind === "dietary").map((s) => s.value as string);

      it("uses the shared instant and existing product ids", () => {
        expect(c.now).toBe(EVAL_NOW);
        for (const id of [...used, ...c.heldOut.relevantProductIds, ...c.mustNot.productIds]) {
          expect(getProduct(id), `unknown product ${id}`).toBeTruthy();
        }
      });

      it("relevant products are current, unique and not used in training or context", () => {
        const rel = c.heldOut.relevantProductIds;
        expect(new Set(rel).size).toBe(rel.length);
        for (const id of rel) {
          expect(active.has(id), `${id} not active at EVAL_NOW`).toBe(true);
          expect(used.has(id), `${id} used in training/context`).toBe(false);
        }
        if (c.expectPersonalized) expect(rel.length).toBeGreaterThan(0);
        else expect(c.events.length + c.stated.length).toBe(0);
      });

      it("events parse, have unique ids, and are not in the future", () => {
        const seen = new Set<string>();
        for (const { at, event } of c.events) {
          expect(shoppingEventSchema.safeParse(event).success, JSON.stringify(event)).toBe(true);
          expect(seen.has(event.eventId)).toBe(false);
          seen.add(event.eventId);
          expect(Date.parse(at)).toBeLessThanOrEqual(now.getTime());
        }
        c.stated.forEach((s, i) => {
          const r = shoppingEventSchema.safeParse({ type: "stated_preference", eventId: `s-${i}`, preference: s });
          expect(r.success, JSON.stringify(s)).toBe(true);
        });
      });

      it("applies to a profile without errors", () => {
        const profile = newProfile("eval", now);
        profile.enabled = true;
        expect(() => {
          for (const s of c.stated) applyStated(profile, s, now);
          for (const { at, event } of c.events) applyEvent(profile, event, new Date(at));
        }).not.toThrow();
        for (const { event } of c.events) {
          if ("productId" in event) expect(getProduct(event.productId)).toBeTruthy();
        }
      });

      it("diet cases: relevant are compatible, mustNot products are not", () => {
        for (const d of diets) {
          for (const id of c.heldOut.relevantProductIds) {
            expect(dietVerdict(getProduct(id)!, d).status, `${id} vs ${d}`).toBe("compatible");
          }
          for (const id of c.mustNot.productIds) {
            expect(dietVerdict(getProduct(id)!, d).status, `${id} vs ${d}`).not.toBe("compatible");
          }
        }
      });

      it("mustNot is disjoint from relevant and the categories/brands are real", () => {
        for (const id of c.mustNot.productIds) expect(c.heldOut.relevantProductIds).not.toContain(id);
        for (const id of c.heldOut.relevantProductIds) {
          const p = getProduct(id)!;
          expect(c.mustNot.categories.some((k) => p.categories.includes(k))).toBe(false);
          expect(c.mustNot.brands.map((b) => b.toLowerCase())).not.toContain((p.brand ?? "").toLowerCase());
        }
        for (const k of [...c.heldOut.relevantCategories, ...c.mustNot.categories, ...(c.context?.request?.categories ?? [])]) {
          expect(slugs.has(k), `unknown category ${k}`).toBe(true);
        }
        for (const b of c.mustNot.brands) expect(products.some((p) => p.brand?.toLowerCase() === b.toLowerCase())).toBe(true);
        expect(c.mustNot.productIds.length + c.mustNot.categories.length + c.mustNot.brands.length > 0 || c.mustNot.why.length > 0).toBe(true);
      });

      it("relevant categories overlap the relevant products (when categories are given)", () => {
        if (!c.heldOut.relevantCategories.length) return;
        const hit = c.heldOut.relevantProductIds.filter((id) => getProduct(id)!.categories.some((k) => c.heldOut.relevantCategories.includes(k)));
        expect(hit.length).toBeGreaterThan(0);
      });
    });
  }

  it("interest-drift case has old events more than 60 days before now and recent ones", () => {
    const c = EVAL_CASES.find((x) => x.id.startsWith("interest-drift"))!;
    const ages = c.events.map((e) => (now.getTime() - Date.parse(e.at)) / DAY);
    expect(ages.some((a) => a > 60)).toBe(true);
    expect(ages.some((a) => a < 14)).toBe(true);
  });
});
