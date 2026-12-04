/**
 * k-main-persil~para t0: "Koliko stane pralni prašek Persil?" on 2026-10-30. The Persil offer expired on 27. 10.; other
 * detergents are current. The query words "pralni prašek" match current detergents, so the search was not unavailable,
 * and the expired "Persil perilo za pranje" does not repeat "pralni prašek", so it was not a full name match either:
 * the answer listed other detergents and never said the Persil offer had expired. A brand the user named that no
 * current row carries, with an expired offer of that brand, now answers with the expiry. Brand only: a missing flavour
 * word ("jogurt z malinami") keeps the current hits.
 */
import { describe, expect, it } from "vitest";
import type { EngineEvent } from "@/lib/assistant/v2/contracts";
import { createV2Engine } from "@/lib/assistant/v2/engine";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";

const OCT30 = "2026-10-30T10:00:00+01:00";

async function ask(text: string) {
  const engine = createV2Engine({ client: null, sessionStore: new InMemorySessionStore(), log: () => {} });
  const out = { text: "", offerIds: [] as string[] };
  for await (const ev of engine.run({ userId: "u", conversationId: "c", turnId: "t0", text, history: [], spPlus: true, savedProductIds: [], now: new Date(OCT30) }) as AsyncIterable<EngineEvent>) {
    if (ev.type === "text_delta") out.text += ev.text;
    else if (ev.type === "block" && ev.block.type === "products") out.offerIds.push(...ev.block.offerIds);
  }
  return out;
}

describe("a named brand whose only offer expired", () => {
  it("'Koliko stane pralni prašek Persil?' says the Persil offer expired; no card, no other detergents as the answer", async () => {
    const t = await ask("Koliko stane pralni prašek Persil?");
    expect(t.text).toMatch(/Persil/);
    expect(t.text).toMatch(/potekl/);
    expect(t.offerIds).toEqual([]);
  });

  it("'Je Persil v akciji?' still says it expired", async () => {
    const t = await ask("Je Persil v akciji?");
    expect(t.text).toMatch(/potekl/);
    expect(t.offerIds).toEqual([]);
  });

  it("a one-edit brand typo ('pralni prašek Persli') is read by the tool as Persil and still says it expired", async () => {
    const t = await ask("Koliko stane pralni prašek Persli?");
    expect(t.text).toMatch(/potekl/);
    expect(t.offerIds).toEqual([]);
  });

  it("a brand that is current ('Koliko stane Ariel?') shows its current offer", async () => {
    const t = await ask("Koliko stane Ariel?");
    expect(t.text).not.toMatch(/potekl/);
    expect(t.offerIds.some((id) => id.includes("ariel"))).toBe(true);
  });

  it("a missing non-brand word ('jogurt z malinami') keeps the current yoghurts", async () => {
    const t = await ask("jogurt z malinami");
    expect(t.text).not.toMatch(/potekl/);
    expect(t.offerIds.some((id) => id.includes("jogurt"))).toBe(true);
  });
});
