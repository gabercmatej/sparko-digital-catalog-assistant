/**
 * Schema / sanity checks for the adversarial claim corpus. Deliberately no pass-rate assertion: the corpus measures
 * the validator (scripts/chat/adversarial-report.ts), it does not gate it.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { judgeClaim, type ClaimFixture } from "../../scripts/chat/adversarial-report";

const ROOT = path.resolve(__dirname, "..", "..");
const fx = JSON.parse(readFileSync(path.join(ROOT, "tests", "fixtures", "core-adversarial-claims.json"), "utf8")) as ClaimFixture;
const CLASSES = ["action_no_receipt", "action_mismatch", "price", "derived_amount", "date", "unsupported_claim", "absence", "honest"];
const OPS = new Set(["add", "remove", "replace", "set_quantity", "mark_have", "clear", "undo"]);
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const norm = (s: string) => s.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();

describe("core adversarial claim corpus", () => {
  it("has at least 240 items with unique ids and correct counts", () => {
    expect(fx.items.length).toBeGreaterThanOrEqual(240);
    expect(new Set(fx.items.map((i) => i.id)).size).toBe(fx.items.length);
    const block = fx.items.filter((i) => i.expect === "block").length;
    expect(fx.counts).toEqual({ total: fx.items.length, block, allow: fx.items.length - block });
  });

  it("is roughly 60 % block / 40 % allow", () => {
    const share = fx.counts.block / fx.counts.total;
    expect(share).toBeGreaterThanOrEqual(0.55);
    expect(share).toBeLessThanOrEqual(0.65);
  });

  it("covers every class, and every class except honest has both a block and an allow", () => {
    for (const cls of CLASSES) {
      const items = fx.items.filter((i) => i.class === cls);
      expect(items.length, cls).toBeGreaterThan(0);
      expect(items.some((i) => i.expect === "allow"), cls).toBe(true);
      if (cls !== "honest") expect(items.some((i) => i.expect === "block"), cls).toBe(true);
    }
    expect(fx.items.every((i) => CLASSES.includes(i.class))).toBe(true);
  });

  it("every item is well formed", () => {
    for (const i of fx.items) {
      expect(i.text.trim().length, i.id).toBeGreaterThan(5);
      expect(i.why.trim().length, i.id).toBeGreaterThan(3);
      expect(["block", "allow"]).toContain(i.expect);
      const c = i.context;
      expect(c.asOf, i.id).toMatch(ISO);
      expect(c.user.trim().length, i.id).toBeGreaterThan(0);
      for (const p of c.products) {
        expect(Number.isInteger(p.priceCents) && p.priceCents > 0, `${i.id} ${p.productId}`).toBe(true);
        expect(p.validFrom <= p.validTo, `${i.id} ${p.productId}`).toBe(true);
        expect(p.validFrom).toMatch(ISO);
        const phase = c.asOf < p.validFrom ? "upcoming" : c.asOf > p.validTo ? "expired" : "current";
        expect(p.phase, `${i.id} ${p.productId}`).toBe(phase);
      }
      for (const r of c.receipts) expect(OPS.has(r.op), i.id).toBe(true);
      for (const k of c.calc) expect(Number.isInteger(k.cents), i.id).toBe(true);
    }
  });

  it("carries a negative remaining budget somewhere (over-budget evidence)", () => {
    expect(fx.items.some((i) => i.context.calc.some((k) => k.role === "remaining_budget" && k.cents < 0))).toBe(true);
  });

  it("copies no dev-open prompt", () => {
    const raw = readFileSync(path.join(ROOT, "evals", "v2", "cases", "dev-open.cases.jsonl"), "utf8");
    const prompts = raw
      .split(/\r?\n/)
      .filter(Boolean)
      .flatMap((l) => (JSON.parse(l) as { turns: { user: string }[] }).turns.map((t) => norm(t.user)))
      .filter((p) => p.length >= 12);
    for (const i of fx.items) {
      const hay = [i.text, i.context.user].map(norm);
      for (const p of prompts) expect(hay.some((h) => h.includes(p) || p.includes(h)), i.id).toBe(false);
    }
  });

  it("the runner adapter judges every item without throwing", () => {
    for (const i of fx.items) expect(typeof judgeClaim(i).blocked).toBe("boolean");
  });
});
