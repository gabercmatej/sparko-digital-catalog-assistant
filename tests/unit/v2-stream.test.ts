import { describe, expect, it } from "vitest";
import type { EngineEvent } from "@/lib/assistant/v2/contracts";
import { autoProductsBlock, resolveDirective, stripDirectives } from "@/lib/assistant/v2/blocks";
import { buildFallback, UNRESOLVED_REFERENT_NONE_SHOWN_TEXT, UNRESOLVED_REFERENT_TEXT } from "@/lib/assistant/v2/fallback";
import { buildRepairInstruction } from "@/lib/assistant/v2/prompt";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { actionOfClaim, isActionClaim, parseSse, StreamGate, toSse, type GateOutput } from "@/lib/assistant/v2/stream";

const PID = "sopek-nageljnov-4426";
const OID = "offer-sopek-nageljnov-4426";
const WINE = "vino-refosk-vinakoper-4426";
const WINE_OFFER = "offer-vino-refosk-vinakoper-4426";

function ledger(): TurnLedger {
  const l = new TurnLedger("2026-10-30");
  l.addResult({
    facts: [
      { kind: "price", productId: PID, offerId: OID, cents: 399, label: "price" },
      { kind: "price", productId: WINE, offerId: WINE_OFFER, cents: 359, label: "price" },
    ],
    productIds: [PID, WINE],
    offerIds: [OID, WINE_OFFER],
  });
  return l;
}

const texts = (out: GateOutput[]) => out.filter((o) => o.type === "text").map((o) => (o as { text: string }).text).join("");

/** Feed a string in fixed-size chunks; collect everything released. */
function feed(gate: StreamGate, s: string, size = 5): { out: GateOutput[]; violation?: unknown } {
  const out: GateOutput[] = [];
  for (let i = 0; i < s.length; i += size) {
    const r = gate.push(s.slice(i, i + size));
    out.push(...r.out);
    if (r.violation) return { out, violation: r.violation };
  }
  const r = gate.end();
  out.push(...r.out);
  return { out, violation: r.violation };
}

describe("StreamGate", () => {
  it("releases a sentence only after the next one has started", () => {
    const g = new StreamGate(ledger());
    expect(texts(g.push("Sopek stane 3,99 €.").out)).toBe("");
    expect(texts(g.push(" Vino").out)).toBe("Sopek stane 3,99 €. ");
    expect(texts(g.push(" stane 3,59 €.").out)).toBe("");
    expect(texts(g.end().out)).toBe("Vino stane 3,59 €.");
    expect(g.released).toBe("Sopek stane 3,99 €. Vino stane 3,59 €.");
  });

  it("stops at the first sentence with an unverified number and keeps the clean prefix", () => {
    const g = new StreamGate(ledger());
    const r = feed(g, "Sopek stane 3,99 €. Vino stane 9,99 €. Konec.");
    expect(texts(r.out).trim()).toBe("Sopek stane 3,99 €.");
    expect(r.violation).toMatchObject({ violations: [{ kind: "money", value: 999 }] });
    expect(g.isStopped).toBe(true);
    expect(g.push("Še nekaj.").out).toEqual([]);
  });

  it("turns directives into blocks and actions, split across chunks", () => {
    const g = new StreamGate(ledger());
    const r = feed(g, `Tole sem našel: ⟦products:${OID},${WINE}|card⟧ ⟦save:${PID}⟧ ⟦save:${OID}⟧ ⟦choices:Še vina;Cenejše⟧`, 3);
    expect(r.violation).toBeUndefined();
    expect(texts(r.out).trim()).toBe("Tole sem našel:");
    expect(g.blocks).toEqual([
      { type: "products", offerIds: [OID, WINE_OFFER], layout: "card" },
      { type: "choices", options: [{ label: "Še vina", message: "Še vina" }, { label: "Cenejše", message: "Cenejše" }] },
    ]);
    expect(g.actions).toEqual([{ type: "save", productId: PID }]); // duplicate save suppressed
    expect(g.shown.map((s) => s.productId)).toEqual([PID, WINE]);
  });

  it("drops directives with unknown ids and dangling directives", () => {
    const g = new StreamGate(ledger());
    feed(g, "Poglej: ⟦products:izmisljen-1⟧ ⟦leaflet:nic⟧ ⟦products:");
    expect(g.blocks).toEqual([]);
    expect(g.actions).toEqual([]);
    // 3 directives + the "Poglej:" heading that introduced nothing
    expect(g.dropped.length).toBe(4);
    expect(g.released).toBe("");
  });

  it("drops an overlong unclosed directive instead of buffering forever", () => {
    const g = new StreamGate(ledger());
    g.push("⟦choices:" + "a".repeat(500));
    expect(g.dropped.length).toBe(1);
    g.push("Nadaljujem. ");
    expect(texts(g.end().out)).toContain("Nadaljujem.");
  });
});

describe("resolveDirective", () => {
  it("handles every directive kind", () => {
    const l = ledger();
    expect(resolveDirective(`products:${PID}`, l)).toMatchObject({ kind: "block", block: { type: "products", offerIds: [OID], layout: "list" } });
    expect(resolveDirective(`leaflet:${PID}`, l)).toEqual({ kind: "action", action: { type: "open_leaflet", productId: PID } });
    expect(resolveDirective(`remove:${OID}`, l)).toEqual({ kind: "action", action: { type: "remove", productId: PID } });
    expect(resolveDirective("choices:Do 5 €;Pod 10", l)).toEqual({ kind: "dropped", reason: "no options" });
    expect(resolveDirective("weather:today", l)).toEqual({ kind: "dropped", reason: "unknown directive weather" });
    expect(resolveDirective("nonsense", l)).toEqual({ kind: "dropped", reason: "malformed" });
  });

  it("caps choices at four", () => {
    const r = resolveDirective("choices:A;B;C;D;E", ledger());
    expect(r.kind === "block" && r.block.type === "choices" ? r.block.options.length : 0).toBe(4);
  });

  it("stripDirectives removes complete and dangling directives", () => {
    expect(stripDirectives(`Tukaj: ⟦products:${OID}⟧ in ⟦choices:A`)).toBe("Tukaj:  in ");
  });
});

describe("save / leaflet need a displayable product (F-9)", () => {
  const MILK = "sveze-mleko-spar-3-5-pet-1l-4426";
  // On 3. 12. 2026 no catalog is valid; a tool result (or forged id) surfaces the 4426 offer, which without archive mode
  // is expired and never shown.
  const expired = () => {
    const l = new TurnLedger("2026-12-03");
    l.addResult({ facts: [], productIds: [MILK], offerIds: [`offer-${MILK}`] } as never);
    return l;
  };
  const current = () => {
    const l = new TurnLedger("2026-10-30");
    l.addKnownOffer(MILK, `offer-${MILK}`);
    return l;
  };

  it("drops save and leaflet for an expired product; remove still works", () => {
    expect(resolveDirective(`save:${MILK}`, expired())).toEqual({ kind: "dropped", reason: "not displayable", action: "save" });
    expect(resolveDirective(`leaflet:${MILK}`, expired())).toEqual({ kind: "dropped", reason: "offer not usable", action: "leaflet" });
    expect(resolveDirective(`remove:${MILK}`, expired())).toEqual({ kind: "action", action: { type: "remove", productId: MILK } });
    expect(resolveDirective(`save:${MILK}`, current())).toEqual({ kind: "action", action: { type: "save", productId: MILK } });
  });

  it("drops save for a hidden product (the reference of a »cenejše« turn)", () => {
    const l = current();
    l.setDisplayPolicy({ excludeProductIds: [MILK] });
    expect(resolveDirective(`save:${MILK}`, l)).toMatchObject({ kind: "dropped", action: "save" });
  });

  it("the answer never claims a refused save, whether the claim comes before or after the directive", () => {
    for (const s of [`Shranil sem ti sveže mleko na seznam. ⟦save:${MILK}⟧ Želiš še kaj?`, `⟦save:${MILK}⟧ Sveže mleko je zdaj shranjeno na tvojem seznamu. Želiš še kaj?`]) {
      const g = new StreamGate(expired());
      const r = feed(g, s, 4);
      expect(r.violation, s).toBeUndefined();
      expect(g.actions, s).toEqual([]);
      expect(g.released, s).not.toMatch(/shranil|shranjen/i);
      expect(g.released, s).toContain("ne morem shraniti");
      expect(g.released, s).toContain("Želiš še kaj?");
    }
  });

  it("a successful save keeps its claim and the text order", () => {
    const g = new StreamGate(current());
    feed(g, `Shranil sem ti sveže mleko na seznam. ⟦save:${MILK}⟧ Želiš še kaj?`, 4);
    expect(g.actions).toEqual([{ type: "save", productId: MILK }]);
    expect(g.released).toBe("Shranil sem ti sveže mleko na seznam. Želiš še kaj?");
  });

  it("offers, conditionals and questions are not action claims", () => {
    for (const s of ["Dodal bi še kruh.", "Ali ga želiš shraniti?", "Ga najdeš med shranjenimi izdelki.", "Ali si ga že dodal?"]) expect(isActionClaim(s), s).toBe(false);
    for (const s of ["Shranil sem ti ga.", "Dodala sem ga na seznam.", "Izdelek je shranjen.", "Odstranil sem ga s seznama."]) expect(isActionClaim(s), s).toBe(true);
  });
});

describe("an action claim without its directive is never released (S5 Change 4)", () => {
  const MILK = "sveze-mleko-spar-3-5-pet-1l-4426";
  const current = () => {
    const l = new TurnLedger("2026-10-30");
    l.addKnownOffer(MILK, `offer-${MILK}`);
    return l;
  };

  it("a claim with no directive by the end of the turn is replaced by one honest line; the rest stays", () => {
    const g = new StreamGate(current(), { drop: true });
    feed(g, "Dodal sem sveže mleko na tvoj seznam. Želiš še kaj?", 4);
    expect(g.actions).toEqual([]);
    expect(g.released).not.toMatch(/dodal sem/i);
    expect(g.released).toContain("še nisem shranil");
    expect(g.released).toContain("Želiš še kaj?");
    expect(g.dropped.some((d) => d.includes("missing action"))).toBe(true);
  });

  it("a state from an earlier turn (»že«) and a list rebuilt by price_basket are not false claims", () => {
    const a = new StreamGate(current(), { drop: true });
    feed(a, "Sveže mleko je že shranjeno. Želiš še kaj?");
    expect(a.released).toBe("Sveže mleko je že shranjeno. Želiš še kaj?");
    const b = new StreamGate(current(), { drop: true });
    b.push("Dodal sem ga na seznam. Želiš še kaj?");
    b.end({ listChanged: true });
    expect(b.released).toBe("Dodal sem ga na seznam. Želiš še kaj?");
  });

  it("a claim in one text block keeps waiting for a directive in a later block of the same turn", () => {
    const g = new StreamGate(current(), { drop: true });
    const out: GateOutput[] = [];
    out.push(...g.push("Shranil sem ti sveže mleko. ").out);
    out.push(...g.endBlock().out); // a tool call follows
    expect(texts(out)).toBe("");
    out.push(...g.push(`\n\n⟦save:${MILK}⟧ Želiš še kaj?`).out);
    out.push(...g.end().out);
    expect(g.actions).toEqual([{ type: "save", productId: MILK }]);
    expect(g.released.replace(/\s+/g, " ")).toBe("Shranil sem ti sveže mleko. Želiš še kaj?");
  });

  it("actionOfClaim names the action by its verb", () => {
    expect(actionOfClaim("Shranil sem ga.")).toBe("save");
    expect(actionOfClaim("Dodala sem ga na seznam.")).toBe("save");
    expect(actionOfClaim("Odstranil sem ga.")).toBe("remove");
    expect(actionOfClaim("Odprl sem letak.")).toBe("leaflet");
  });
});

describe("whitespace around directives", () => {
  it("no blank lines at the start after a leading directive, even when they arrive in later chunks", () => {
    const g = new StreamGate(ledger());
    feed(g, `⟦products:${OID}⟧\n\nTole je sopek.`, 1);
    expect(g.released).toBe("Tole je sopek.");
  });

  it("a card between paragraphs never doubles the blank line", () => {
    const g = new StreamGate(ledger());
    feed(g, `Prvi odstavek.\n\n⟦products:${OID}⟧\n\nDrugi odstavek.`, 3);
    expect(g.released).toBe("Prvi odstavek.\n\nDrugi odstavek.");
  });
});

describe("SSE framing", () => {
  it("round-trips events, including partial chunks", () => {
    const events: EngineEvent[] = [
      { type: "text_delta", text: "Živjo,\nsvet." },
      { type: "tool", name: "search_products", ok: true, ms: 12 },
      { type: "done", mode: "live", contextProductIds: [PID] },
    ];
    const wire = events.map(toSse).join("");
    expect(toSse(events[0]).startsWith("event: text_delta\ndata: ")).toBe(true);
    const cut = wire.length - 10;
    const a = parseSse(wire.slice(0, cut));
    const b = parseSse(a.rest + wire.slice(cut));
    expect([...a.events, ...b.events]).toEqual(events);
    expect(b.rest).toBe("");
  });
});

describe("autoProductsBlock", () => {
  const l = () => {
    const x = new TurnLedger("2026-10-30");
    x.addResult({
      facts: [
        { kind: "price", productId: PID, offerId: OID, cents: 399, label: "price" },
        { kind: "price", productId: WINE, offerId: WINE_OFFER, cents: 359, label: "price" },
      ],
      productIds: [PID, WINE],
      offerIds: [OID, WINE_OFFER],
    });
    return x;
  };

  it("attaches products named with their own price, in mention order", () => {
    const r = autoProductsBlock("- Vino Refošk: 3,59 €\n- Šopek nageljnov stane 3,99 €", l());
    expect(r?.block).toEqual({ type: "products", offerIds: [WINE_OFFER, OID], layout: "list" });
  });

  it("ignores a product mentioned without its price or with another product's price", () => {
    expect(autoProductsBlock("Šopek nageljnov je lepa izbira.", l())).toBeNull();
    expect(autoProductsBlock("Šopek nageljnov stane 3,59 €.", l())).toBeNull();
  });
});

describe("buildFallback", () => {
  const base = { reason: "not_configured" as const, asOf: "2026-10-30" };

  it("says honestly that nothing was found for an empty search result", () => {
    const fb = buildFallback({ ...base, prefetch: { ok: true, asOf: "2026-10-30", data: { results: [], dropped_terms: [{ term: "kaviar", reason: "no_match" }] }, facts: [], productIds: [], offerIds: [] } as never });
    expect(fb.blocks).toEqual([]);
    expect(fb.text).toContain("»kaviar«");
    expect(fb.text).toContain("nisem našel");
  });

  it("asks which product is meant for an unresolved referent", () => {
    expect(buildFallback({ ...base, prefetch: null, followUp: { unresolvedReferent: true } }).text).toBe(UNRESOLVED_REFERENT_TEXT);
    expect(buildFallback({ ...base, prefetch: null, followUp: { unresolvedReferent: true, hasShown: true } }).text).toBe(UNRESOLVED_REFERENT_TEXT);
  });

  it("the unresolved-referent answer is a question and points to shown products only when some were shown", () => {
    const shown = buildFallback({ ...base, prefetch: null, followUp: { unresolvedReferent: true, hasShown: true } }).text;
    const none = buildFallback({ ...base, prefetch: null, followUp: { unresolvedReferent: true, hasShown: false } }).text;
    expect(shown).toContain("?");
    expect(shown).toMatch(/prikazanimi/);
    expect(none).toContain("?");
    expect(none).not.toMatch(/prikazan/);
    expect(none).toBe(UNRESOLVED_REFERENT_NONE_SHOWN_TEXT);
  });

  it("performs a resolved action with a card for the product", () => {
    const fb = buildFallback({ ...base, prefetch: null, followUp: { action: { type: "save", productId: WINE, offerId: WINE_OFFER, name: "Vino Refošk" } } });
    expect(fb.actions).toEqual([{ type: "save", productId: WINE }]);
    expect(fb.blocks).toEqual([{ type: "products", offerIds: [WINE_OFFER], layout: "card" }]);
    expect(fb.text).toContain("Vino Refošk");
  });
});

describe("buildRepairInstruction", () => {
  it("lists the exact allowed values", () => {
    const text = buildRepairInstruction("povzetek", "", "Stane 2,99 €.", ["znesek ni med dejstvi"], ["Vino Refošk: 3,59 €"]);
    expect(text).toContain("Dovoljene vrednosti");
    expect(text).toContain("- Vino Refošk: 3,59 €");
    expect(text).not.toContain("arhivski");
  });

  it("in archive mode names the archive frame and forbids currentness words", () => {
    const text = buildRepairInstruction("povzetek", "", "Ta teden je v akciji vino.", ["arhiv"], [], { validFrom: "2026-10-28", validTo: "2026-11-10" });
    expect(text).toContain("od 2026-10-28 do 2026-11-10");
    expect(text).toContain("»ta teden«");
  });
});

describe("StreamGate drop mode", () => {
  it("removes only the violating sentence and keeps streaming", () => {
    const g = new StreamGate(ledger(), { drop: true });
    const r = feed(g, "Sopek stane 3,99 €. Vino stane 9,99 €. Vino Refošk stane 3,59 €.");
    expect(r.violation).toBeUndefined();
    expect(texts(r.out)).toBe("Sopek stane 3,99 €. Vino Refošk stane 3,59 €.");
    expect(g.violations).toHaveLength(1);
    expect(g.violations[0]).toMatchObject({ sentence: "Vino stane 9,99 €. ", violations: [{ kind: "money", value: 999 }] });
    expect(g.isStopped).toBe(false);
  });

  it("takes the rest of a list line with a removed sentence, not the next line", () => {
    const g = new StreamGate(ledger(), { drop: true });
    const r = feed(g, "Ponudba:\n- Vino stane 9,99 €. Odlično je.\n- Sopek stane 3,99 €.\nTo je vse.");
    const t = texts(r.out);
    expect(t).not.toContain("9,99");
    expect(t).not.toContain("Odlično");
    expect(t).toContain("- Sopek stane 3,99 €.");
    expect(t).toContain("To je vse.");
    expect(g.violations).toHaveLength(1);
  });

  it("stop mode is unchanged: the first violation stops the gate", () => {
    const g = new StreamGate(ledger());
    const r = feed(g, "Sopek stane 3,99 €. Vino stane 9,99 €. Vino Refošk stane 3,59 €.");
    expect(r.violation).toBeDefined();
    expect(g.violations).toHaveLength(0);
    expect(texts(r.out).trim()).toBe("Sopek stane 3,99 €.");
  });
});
