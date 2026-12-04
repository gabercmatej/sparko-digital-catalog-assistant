import { UNRESOLVED_REFERENT_NONE_SHOWN_TEXT } from "@/lib/assistant/v2/fallback";
import { describe, expect, it } from "vitest";
import type { EngineEvent, SessionState } from "@/lib/assistant/v2/contracts";
import { createV2Engine } from "@/lib/assistant/v2/engine";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { formatPrice, getOffer } from "@/lib/catalog";
import { offerWindow } from "@/lib/promoCalendar";
import {
  applyFollowUp,
  contentWords,
  describeKnownOffer,
  emptyState,
  interpretFollowUp,
  MAX_SHOWN,
  normalizeState,
  PAGE_SIZE,
  recordShown,
  rememberQuery,
  renderStateForPrompt,
  resolveOrdinal,
} from "@/lib/assistant/v2/state";

const PID = "sopek-nageljnov-4426";
const OID = "offer-sopek-nageljnov-4426";
const WINE = "vino-refosk-vinakoper-4426";
const WINE_OFFER = "offer-vino-refosk-vinakoper-4426";

function shownState(): SessionState {
  return recordShown(emptyState(), [{ productId: PID, offerId: OID }, { productId: WINE, offerId: WINE_OFFER }], 1);
}

describe("recordShown / resolveOrdinal", () => {
  it("numbers products in display order, dedupes and caps", () => {
    const s = recordShown(emptyState(), [{ productId: PID, offerId: OID }, { productId: PID, offerId: OID }, { productId: WINE, offerId: WINE_OFFER }], 3);
    expect(s.referents.shown.map((r) => [r.ordinal, r.productId, r.turn])).toEqual([[1, PID, 3], [2, WINE, 3]]);
    const many = recordShown(emptyState(), Array.from({ length: 20 }, (_, i) => ({ productId: `p${i}`, offerId: `o${i}` })), 1);
    expect(many.referents.shown.length).toBe(MAX_SHOWN);
  });

  it("sets focus only when exactly one product was shown; an empty list leaves the state alone", () => {
    expect(recordShown(emptyState(), [{ productId: PID, offerId: OID }], 1).referents.focusProductId).toBe(PID);
    expect(shownState().referents.focusProductId).toBeUndefined();
    const s = shownState();
    expect(recordShown(s, [], 2)).toBe(s);
  });

  it("resolves ordinals, with -1 as the last one", () => {
    const s = shownState();
    expect(resolveOrdinal(s, 1)?.productId).toBe(PID);
    expect(resolveOrdinal(s, -1)?.productId).toBe(WINE);
    expect(resolveOrdinal(s, 7)).toBeUndefined();
  });
});

describe("interpretFollowUp", () => {
  it("reads ordinal references (also without diacritics)", () => {
    const fu = interpretFollowUp("Koliko stane tisti prvi?", shownState());
    expect(fu.kinds).toContain("ordinal");
    expect(fu.focus?.productId).toBe(PID);
    expect(interpretFollowUp("in zadnji?", shownState()).focus?.productId).toBe(WINE);
  });

  it("does not read 'še druge' as the second product", () => {
    const s = rememberQuery(shownState(), "rože", 0);
    const fu = interpretFollowUp("Pokaži še druge", s);
    expect(fu.kinds).toEqual(["more"]);
    expect(fu.focus).toBeUndefined();
    // lastOffset is the first ranked result not consumed yet (the engine advances it past what an answer showed).
    expect(fu.more).toEqual({ query: "rože", offset: 0 });
    const s5 = rememberQuery(shownState(), "rože", PAGE_SIZE);
    expect(interpretFollowUp("Pokaži še druge", s5).more).toEqual({ query: "rože", offset: PAGE_SIZE });
  });

  it("'pokazi se druge' without a previous query is not paging", () => {
    expect(interpretFollowUp("pokazi se druge", shownState()).kinds).not.toContain("more");
  });

  it("reads budget, diet and exclusions", () => {
    const fu = interpretFollowUp("Naj bo do 10 €, brez laktoze in brez čebule.", emptyState());
    expect(fu.constraints.budgetCents).toBe(1000);
    expect(fu.constraints.diet).toEqual(["lactose_free"]);
    expect(fu.constraints.excludeTerms).toEqual(["cebule"]);
    expect(interpretFollowUp("proračun je 12,50 evrov", emptyState()).constraints.budgetCents).toBe(1250);
  });

  it("keeps earlier diet constraints when adding new ones", () => {
    const s = { ...emptyState(), constraints: { diet: ["vegan" as const] } };
    expect(interpretFollowUp("in brez glutena", s).constraints.diet).toEqual(["vegan", "gluten_free"]);
  });

  it("reads 'cheaper' against the focus product", () => {
    const s = recordShown(emptyState(), [{ productId: PID, offerId: OID }], 1);
    const fu = interpretFollowUp("Enako, ampak ceneje", s);
    expect(fu.kinds).toContain("cheaper");
    expect(fu.focus?.productId).toBe(PID);
    expect(fu.cheaper?.anchor.productId).toBe(PID);
    expect(fu.hints.join(" ")).toContain("NIŽJO");
  });

  it("reads pack size corrections", () => {
    const larger = interpretFollowUp("ne, mislil sem večje pakiranje", shownState());
    expect(larger.kinds).toContain("larger_pack");
    expect(larger.constraints.preferLargerPack).toBe(true);
    const smaller = interpretFollowUp("raje manjše pakiranje", shownState());
    expect(smaller.kinds).toEqual(["smaller_pack"]);
    expect(smaller.constraints.preferLargerPack).toBe(false);
    expect(interpretFollowUp("pokaži več izdelkov", shownState()).kinds).not.toContain("larger_pack");
  });

  it("returns nothing for a plain new question", () => {
    expect(interpretFollowUp("Kaj je v akciji za vino?", emptyState())).toEqual({ kinds: [], constraints: {}, hints: [], noNewQuery: false, unresolvedReferent: false });
  });

  it("noNewQuery: constraint-only messages carry no product words; a new product word is a new query", () => {
    const s = rememberQuery(shownState(), "jogurt", 0);
    expect(interpretFollowUp("do 3 €", s).noNewQuery).toBe(true);
    expect(interpretFollowUp("naj bo brez laktoze", s).noNewQuery).toBe(true);
    expect(interpretFollowUp("pivo do 4 €", s).noNewQuery).toBe(false);
    expect(contentWords("Kaj pa sir do 3 eur?")).toEqual(["sir"]);
  });

  it("reads save / remove / leaflet actions on a resolved product", () => {
    expect(interpretFollowUp("dodaj drugega med shranjene", shownState())).toMatchObject({ action: "save", focus: { productId: WINE } });
    expect(interpretFollowUp("odstrani prvega", shownState())).toMatchObject({ action: "remove", focus: { productId: PID } });
    const one = recordShown(emptyState(), [{ productId: PID, offerId: OID }], 1);
    expect(interpretFollowUp("shrani ga", one)).toMatchObject({ action: "save", focus: { productId: PID } });
  });

  it("flags a referent with nothing to refer to instead of treating it as a search", () => {
    const fu = interpretFollowUp("dodaj tistega drugega", emptyState());
    expect(fu.unresolvedReferent).toBe(true);
    expect(fu.focus).toBeUndefined();
    expect(interpretFollowUp("dodaj tistega drugega", shownState()).unresolvedReferent).toBe(false);
  });
});

describe("topic scope of constraints and focus", () => {
  // "vino do 5 €", then wines were shown and one is in focus.
  function wineTopic(): SessionState {
    const s = rememberQuery(recordShown(emptyState(), [{ productId: WINE, offerId: WINE_OFFER }], 1), "vino", 0);
    return { ...s, constraints: { budgetCents: 500, preferLargerPack: true, excludeProductIds: ["x"], diet: ["vegan"], excludeTerms: ["arasidov"], banner: "spar" } };
  }

  it("a message about another product starts a new topic: the price cap, pack preference and focus go, diet/exclusions/banner stay", () => {
    const fu = interpretFollowUp("Kaj pa kava?", wineTopic());
    expect(fu.newTopic).toBe(true);
    const next = applyFollowUp(wineTopic(), fu);
    expect(next.constraints).toEqual({ diet: ["vegan"], excludeTerms: ["arasidov"], banner: "spar" });
    expect(next.referents.focusProductId).toBeUndefined();
    // The shown list stays: "tisti prvi" can still mean the wine.
    expect(next.referents.shown.map((r) => r.productId)).toEqual([WINE]);
  });

  it("'bio' is read as the organic diet and stays within its topic only", () => {
    expect(interpretFollowUp("imate bio jajca?", emptyState()).constraints.diet).toEqual(["organic"]);
    expect(interpretFollowUp("ekološko mleko", emptyState()).constraints.diet).toEqual(["organic"]);
    expect(contentWords("bio jajca")).toEqual(["jajca"]);
    const organic = { ...wineTopic(), constraints: { ...wineTopic().constraints, diet: ["vegan" as const, "organic" as const] } };
    expect(applyFollowUp(organic, interpretFollowUp("Kaj pa kava?", organic)).constraints.diet).toEqual(["vegan"]);
    expect(applyFollowUp(organic, interpretFollowUp("pa kava brez glutena", organic)).constraints.diet).toEqual(["vegan", "gluten_free"]);
    expect(applyFollowUp(organic, interpretFollowUp("pa bio kava", organic)).constraints.diet).toEqual(["vegan", "organic"]);
    expect(applyFollowUp(organic, interpretFollowUp("rdeče vino?", organic)).constraints.diet).toEqual(["vegan", "organic"]);
    expect(renderStateForPrompt({ ...emptyState(), constraints: { diet: ["organic"] } })).toContain("bio");
  });

  it("a new topic with its own budget keeps only the new budget", () => {
    const next = applyFollowUp(wineTopic(), interpretFollowUp("pa kava do 8 €", wineTopic()));
    expect(next.constraints.budgetCents).toBe(800);
    expect(next.constraints.preferLargerPack).toBeUndefined();
  });

  it("the same topic, a refinement or a reference keeps everything", () => {
    for (const text of ["rdeče vino?", "Refošk ali kaj drugega?", "do 7 €", "naj bo brez laktoze", "tisti prvi", "pokaži še druge", "Enako, ampak ceneje", "koliko stanejo 3 takšni?"]) {
      const fu = interpretFollowUp(text, wineTopic());
      expect(fu.newTopic, text).toBeFalsy();
      const next = applyFollowUp(wineTopic(), fu);
      expect(next.constraints.preferLargerPack, text).toBe(true);
      expect(next.referents.focusProductId, text).toBe(WINE);
    }
  });

  it("the first question of a conversation is not a topic change", () => {
    expect(interpretFollowUp("Kaj je v akciji za vino?", emptyState()).newTopic).toBeFalsy();
  });

  it("'cheaper' naming another product does not anchor on the old focus", () => {
    const fu = interpretFollowUp("kaj cenejšega od kave?", wineTopic());
    expect(fu.cheaper).toBeUndefined();
    expect(fu.focus).toBeUndefined();
    expect(fu.newTopic).toBe(true);
    // Generic words are not product words: the focus stays the anchor.
    expect(interpretFollowUp("je kakšna cenejša možnost?", wineTopic()).cheaper?.anchor.productId).toBe(WINE);
  });
});

describe("normalizeState / renderStateForPrompt", () => {
  it("repairs partial stored shapes", () => {
    const s = normalizeState({ v: -3, referents: {} } as unknown as SessionState);
    expect(s).toEqual(emptyState());
    expect(normalizeState(null)).toEqual(emptyState());
  });

  it("renders a compact Slovenian summary, empty for an empty state", () => {
    expect(renderStateForPrompt(emptyState())).toBe("");
    const s = rememberQuery({ ...shownState(), constraints: { budgetCents: 1000, diet: ["lactose_free"] } }, "rože");
    const out = renderStateForPrompt(s);
    expect(out).toContain("#1");
    expect(out).toContain(PID);
    expect(out).toContain("rože");
    expect(out).toContain("brez laktoze");
  });
});

describe("structured turn memory (S5 Change 4)", () => {
  const dayOf = (offerId: string) => offerWindow(getOffer(offerId)!)!.from;
  const money = (s: string) => [...s.matchAll(/(\d+),(\d{2}) €/g)].map((m) => Number(m[1]) * 100 + Number(m[2]));

  it("renders pack, price, unit price and status from the ledger-seeded offer; every amount is a ledger fact", () => {
    const asOf = dayOf(WINE_OFFER);
    const ledger = new TurnLedger(asOf);
    const known = ledger.addKnownOffer(WINE, WINE_OFFER);
    expect(known).not.toBeNull();
    const line = describeKnownOffer({ productId: WINE, offerId: WINE_OFFER }, known, { onList: true });
    const o = getOffer(WINE_OFFER)!;
    expect(line).toContain(formatPrice(o.priceCents));
    expect(line).toMatch(/velja do /);
    expect(line).toContain("na seznamu");
    const amounts = money(line);
    expect(amounts.length).toBeGreaterThan(0);
    for (const c of amounts) expect(ledger.hasMoney(c)).toBe(true);
  });

  it("an expired offer with nothing in its place carries no price", () => {
    const line = describeKnownOffer({ productId: WINE, offerId: WINE_OFFER }, null);
    expect(line).toContain("ponudba je potekla");
    expect(money(line)).toEqual([]);
  });

  it("archive offers are labelled archived, never 'velja'", () => {
    const line = describeKnownOffer({ productId: WINE, offerId: WINE_OFFER }, { productId: WINE, offerId: WINE_OFFER }, { archive: true });
    expect(line).toMatch(/arhivska ponudba/);
    expect(line).not.toMatch(/velja/);
  });

  it("the state block lists each shown product with its details", () => {
    const out = renderStateForPrompt(shownState(), { [PID]: "1 kos · cena 9,99 €", [WINE]: "0,75 l · cena 4,99 €" });
    expect(out).toMatch(/- #1 .*\(productId sopek-nageljnov-4426, offerId offer-sopek-nageljnov-4426\) — 1 kos · cena 9,99 €/);
    expect(out).toMatch(/- #2 .* — 0,75 l · cena 4,99 €/);
  });
});

describe("InMemorySessionStore", () => {
  it("uses optimistic versions and isolates users", async () => {
    const store = new InMemorySessionStore();
    const s1 = { ...emptyState(), v: 1 };
    expect(await store.put("u1", "c1", s1, null)).toBe("ok");
    expect(await store.put("u1", "c1", { ...s1, v: 2 }, null)).toBe("conflict");
    expect(await store.put("u1", "c1", { ...s1, v: 2 }, 1)).toBe("ok");
    expect((await store.get("u1", "c1"))?.v).toBe(2);
    expect(await store.get("u2", "c1")).toBeNull();
    expect(await store.get("u1", "c2")).toBeNull();
  });

  it("returns copies, not live references", async () => {
    const store = new InMemorySessionStore();
    const s = shownState();
    await store.put("u", "c", { ...s, v: 1 }, null);
    const got = await store.get("u", "c");
    got!.referents.shown.length = 0;
    expect((await store.get("u", "c"))?.referents.shown.length).toBe(2);
  });

  it("expires entries after the TTL", async () => {
    let t = 0;
    const store = new InMemorySessionStore(() => t);
    await store.put("u", "c", { ...emptyState(), v: 1 }, null);
    t = 1000 * 60 * 60 * 24 * 30;
    expect(await store.get("u", "c")).toBeNull();
  });
});

describe("engine offline path", () => {
  it("answers deterministically without a model and commits state", async () => {
    const store = new InMemorySessionStore();
    const lines: string[] = [];
    const engine = createV2Engine({ client: null, sessionStore: store, log: (l) => lines.push(l), offlineReason: "not_configured" });
    const events: EngineEvent[] = [];
    for await (const e of engine.run({
      userId: "u",
      conversationId: "c",
      turnId: "t1",
      text: "Koliko stane sopek nageljnov?",
      history: [],
      spPlus: false,
      savedProductIds: [],
      now: new Date("2026-10-30T10:00:00Z"),
    })) {
      events.push(e);
    }
    expect(events.some((e) => e.type === "text_delta" && e.text.length > 0)).toBe(true);
    const done = events.at(-1);
    expect(done).toMatchObject({ type: "done", mode: "fallback" });
    expect((await store.get("u", "c"))?.v).toBe(1);
    expect(lines.join("\n")).toContain("mode=fallback/");
    expect(lines.join("\n")).not.toMatch(/sk-ant/);
  });

  const turn = (text: string) => ({ userId: "u", conversationId: "c", turnId: "t", text, history: [], spPlus: false, savedProductIds: [], now: new Date("2026-10-30T10:00:00Z") });
  async function collect(engine: ReturnType<typeof createV2Engine>, text: string): Promise<EngineEvent[]> {
    const out: EngineEvent[] = [];
    for await (const e of engine.run(turn(text))) out.push(e);
    return out;
  }

  it("asks which product is meant when a referent has nothing to point at (no literal search)", async () => {
    const engine = createV2Engine({ client: null, sessionStore: new InMemorySessionStore(), log: () => {}, offlineReason: "not_configured" });
    const events = await collect(engine, "Dodaj tistega drugega");
    expect(events.some((e) => e.type === "tool")).toBe(false);
    expect(events.some((e) => e.type === "block")).toBe(false);
    expect(events.find((e) => e.type === "text_delta")).toMatchObject({ text: UNRESOLVED_REFERENT_NONE_SHOWN_TEXT });
  });

  it("performs the save action on the referred product in the offline answer", async () => {
    const store = new InMemorySessionStore();
    await store.put("u", "c", { ...shownState(), v: 1 }, null);
    const engine = createV2Engine({ client: null, sessionStore: store, log: () => {}, offlineReason: "not_configured" });
    const events = await collect(engine, "dodaj drugega med shranjene");
    expect(events).toContainEqual({ type: "action", action: { type: "save", productId: WINE } });
    expect(events).toContainEqual({ type: "block", block: { type: "products", offerIds: [WINE_OFFER], layout: "card" } });
  });

  it("emits the prefetch as a tool event and searches the new words of a budget message", async () => {
    const store = new InMemorySessionStore();
    await store.put("u", "c", { ...rememberQuery(emptyState(), "goba", 0), v: 1 }, null);
    const engine = createV2Engine({ client: null, sessionStore: store, log: () => {}, offlineReason: "not_configured" });
    const events = await collect(engine, "pivo do 4 €");
    expect(events.find((e) => e.type === "tool")).toMatchObject({ type: "tool", name: "search_products", ok: true });
    expect((await store.get("u", "c"))?.referents.lastQuery).toBe("pivo do 4 €");
  });
});
