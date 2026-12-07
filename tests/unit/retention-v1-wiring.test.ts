/**
 * V1 assistant wiring of the catalog retention policy: one notice per conversation, past-tense validity label,
 * discount view. The production config is inert on the pinned V3.1 data, so the policy is switched on here by
 * mocking catalogRetention with a config that retains V3.1's spar-4326 (same code path as the real ids).
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/catalogRetention", async (orig) => {
  const real = await orig<typeof import("@/lib/catalogRetention")>();
  const { CATALOG_RETENTION } = await import("@/config/catalogRetention");
  const cfg = { ...CATALOG_RETENTION, retainedCatalogIds: ["spar-4326"] };
  return {
    ...real,
    isRetained: (id: string) => real.isRetained(id, cfg),
    offerPhase: (o: never, now?: Date) => real.offerPhase(o, now, cfg),
    isOfferShoppable: (o: never, now?: Date) => real.isOfferShoppable(o, now, cfg),
    isOfferPriceable: (o: never, now?: Date) => real.isOfferPriceable(o, now, cfg),
    hasShoppableOffers: (now?: Date) => real.hasShoppableOffers(now, cfg),
    retentionNotice: (now?: Date) => real.retentionNotice(now, cfg),
  };
});

const { offers } = await import("@/lib/catalog");
const { validityLabel } = await import("@/lib/offerStatus");
const { withRetentionNotice } = await import("@/lib/assistant/orchestrate");
const { rankDiscounts } = await import("@/lib/assistant/discounts");
const { retentionNotice } = await import("@/lib/catalogRetention");

const d = (s: string) => new Date(`${s}T10:00:00Z`);
const base = offers.find((o) => o.id === "offer-bonboni-halloween-4326")!; // to 27. 10.
const AFTER = d("2026-11-10"); // every spar-4326 page rule (to 3. 11.) is over

type Res = Parameters<typeof withRetentionNotice>[0];
const reply = (offerIds: string[]): Res => ({
  status: 200,
  body: {
    conversationId: "c",
    mode: "deterministic",
    actions: [],
    message: { text: "Odgovor.", blocks: offerIds.length ? [{ type: "products", offerIds }] : [], contextProductIds: [] },
  } as never,
});

describe("validityLabel", () => {
  it("present tense while valid, past tense for a retained offer after its printed validity", () => {
    expect(validityLabel(base, d("2026-10-22"))).toMatch(/^Velja /);
    const past = validityLabel(base, AFTER);
    expect(past).toMatch(/^Veljalo /);
    expect(past).toMatch(/27\.\s10\.\s2026/u); // printed date, never extended
  });
});

describe("withRetentionNotice", () => {
  it("appends the notice once per conversation, only to replies that show an offer past its printed validity", () => {
    const notice = retentionNotice(AFTER)!;
    expect(notice).toContain("Katalogi so na voljo za testiranje aplikacije.");
    const first = withRetentionNotice(reply([base.id]), [{ role: "user", text: "bonboni" }], AFTER);
    expect(first.status === 200 && first.body.message.text.endsWith(notice)).toBe(true);
    const text = first.status === 200 ? first.body.message.text : "";
    const again = withRetentionNotice(reply([base.id]), [{ role: "assistant", text }, { role: "user", text: "še" }], AFTER);
    expect(again.status === 200 && again.body.message.text).toBe("Odgovor.");
    const noCards = withRetentionNotice(reply([]), [], AFTER);
    expect(noCards.status === 200 && noCards.body.message.text).toBe("Odgovor.");
    const during = withRetentionNotice(reply([base.id]), [], d("2026-10-22"));
    expect(during.status === 200 && during.body.message.text).toBe("Odgovor.");
  });
});

describe("rankDiscounts", () => {
  it("keeps retained offers in the discount view after expiry (never empty because of expiry)", () => {
    const ranked = rankDiscounts({ now: AFTER });
    expect(ranked.length).toBeGreaterThan(0);
    expect(ranked.every((r) => r.offer.catalogId === "spar-4326")).toBe(true);
  });
});
