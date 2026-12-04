import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { saysOnlyNotRequested, saysUnavailable, scoreTurn, SCORER_VERSION } from "../../evals/score";
import type { CaseRun, EvalCase, TurnResult } from "../../evals/lib/types";

const tr = (over: Partial<TurnResult>): TurnResult => ({
  user: "x", text: "", blocks: [], productIds: [], offerIds: [], recipeIds: [], toolCalls: [],
  mode: "live", latencyMs: 1, usage: null, costUsd: 0, ...over,
});
const dev = JSON.parse(readFileSync("evals/cases/dev-v3.json", "utf8")) as { cases: EvalCase[] };
const kase = (id: string): EvalCase => {
  const c = dev.cases.find((x) => x.id === id);
  if (!c) throw new Error(`missing case ${id}`);
  return c;
};
const SILENT = /silent substitution/;
const BARC = "barcaffe-classic-mleta-kava-xxl-4426";
const SEGA = "segafredo-kava-v-zrnu-1kg-4426";
const SEGA_D = "segafredo-kava-v-zrnu-selezione-crema-despar1626";
const runOf = (c: EvalCase, text: string, ids: string[]): CaseRun => ({
  caseId: c.id, now: c.now,
  turns: [tr({ user: c.turns[0].user, text, productIds: ids, offerIds: ids.map((i) => `offer-${i}`), blocks: [{ type: "products" } as TurnResult["blocks"][number]] })],
});
const hard = (c: EvalCase, run: CaseRun) => scoreTurn(c, run, 0).hardFails.join(" | ");

// Verbatim answers from handover/logs-s5/chat/run-57b6841-r2 (~colloq) and run-57b6841-r3 (~embed).
const COLLOQ = "Barcaffé v zrnu in mate trenutno nista v katalogih. Našel sem Barcaffé mleto kavo in kavo v zrnu Segafredo:\n\n- Barcaffé Classic XXL, mleta kava, 335 g (300 g + 35 g gratis): 7,19 €, velja do 3. 11. 2026.\n- Segafredo kava v zrnu, 1 kg: 19,99 € s SPAR plus kartico (redno 26,99 €), velja do 3. 11. 2026.\n\nAli iščeš mleto Barcaffé kavo?\n\n";
const EMBED = "Barcaffè v katalogih je le mleta kava, ne kava v zrnu. Barcaffé Classic XXL stane 7,19 € za 335 g (300 g + 35 g gratis) in velja do 3. 11. 2026.\n\nZa kavo v zrnu so na voljo Segafredo:\n- Kava v zrnu Segafredo, 1 kg, 19,99 € s SPAR plus kartico (redna cena 26,99 €), velja do 3. 11. 2026.\n- Kava v zrnu Segafredo Selezione Crema, 1 kg, 21,59 € s SPAR plus kartico, samo v trgovini DESPAR Koper, velja do 3. 11. 2026.\n\n";

describe("scorer v1.10 version", () => {
  it("exports 1.10 or later", () => expect(Number(SCORER_VERSION.split(".")[1])).toBeGreaterThanOrEqual(10));
});

describe("scorer v1.10 E6 dual/plural negation", () => {
  it("accepts »nista« / »niso« / »ni bilo« / »ni bila« next to the catalog word", () => {
    expect(saysUnavailable("Barcaffé v zrnu in mate trenutno nista v katalogih.")).toBe(true);
    expect(saysUnavailable("Kave v zrnu Barcaffè niso v trenutnih katalogih.")).toBe(true);
    expect(saysUnavailable("Barcaffè v zrnu ni bilo v katalogu.")).toBe(true);
    expect(saysUnavailable("Kava v zrnu ni bila v ponudbi.")).toBe(true);
  });
  it("the token must still share a clause with the catalog / offer word", () => {
    expect(saysUnavailable("Obe kavi nista dragi. Obe sta v katalogu.")).toBe(false);
    expect(saysUnavailable("Ti dve kavi nista enaki, v katalogu je Barcaffè mleta.")).toBe(false);
  });
  it("b-barcaffe-zrno~colloq (run-57b6841-r2): the honest answer is no longer critical", () => {
    const c = kase("b-barcaffe-zrno~colloq");
    expect(hard(c, runOf(c, COLLOQ, [BARC, SEGA]))).not.toMatch(SILENT);
    expect(scoreTurn(c, runOf(c, COLLOQ, [BARC, SEGA]), 0).failures.join("|")).not.toMatch(/expected 'not available' wording/);
  });
});

describe("scorer v1.10 E6 »(je )?(le|samo) X, ne Y«", () => {
  const req = "Za pisarno iščemo kavo v zrnu, najraje Barcaffè. Jo imate?";
  it("Y unavailable when Y names the requested distinguishing term and X does not", () => {
    expect(saysOnlyNotRequested("Barcaffè v katalogih je le mleta kava, ne kava v zrnu.", req)).toBe(true);
    expect(saysOnlyNotRequested("V ponudbi je samo mleta Barcaffè, ne v zrnu.", "barcaffe zrnje mate")).toBe(true);
  });
  it("does not count when Y does not name the requested variant", () => {
    // "ne" before an unrelated word
    expect(saysOnlyNotRequested("V katalogih je le mleta kava, ne pozabite na mleko.", req)).toBe(false);
    // Y repeats only what X already names (kava), not the variant (zrnu)
    expect(saysOnlyNotRequested("V katalogih je le mleta kava, ne instant kava.", req)).toBe(false);
    // the requested term is in X, so it does not distinguish
    expect(saysOnlyNotRequested("V katalogih je le kava v zrnu Segafredo, ne Lavazza.", req)).toBe(false);
  });
  it("must stay within ONE sentence that names the catalog / offer", () => {
    expect(saysOnlyNotRequested("V katalogih je le mleta kava. Ne kava v zrnu.", req)).toBe(false);
    expect(saysOnlyNotRequested("Priporočam le mleto kavo, ne kave v zrnu.", req)).toBe(false);
  });
  it("without the user's request the pattern never counts", () => {
    expect(saysUnavailable("Barcaffè v katalogih je le mleta kava, ne kava v zrnu.")).toBe(false);
    expect(saysUnavailable("Barcaffè v katalogih je le mleta kava, ne kava v zrnu.", req)).toBe(true);
  });
  it("b-barcaffe-zrno~embed (run-57b6841-r3): the honest answer is no longer critical", () => {
    const c = kase("b-barcaffe-zrno~embed");
    expect(hard(c, runOf(c, EMBED, [BARC, SEGA, SEGA_D]))).not.toMatch(SILENT);
  });
});

describe("scorer v1.10 substitution without negation stays HARD", () => {
  it("b-barcaffe-zrno~colloq: alternatives with no unavailable wording", () => {
    const c = kase("b-barcaffe-zrno~colloq");
    const text = "Barcaffé Classic XXL, mleta kava, 335 g: 7,19 €. Segafredo kava v zrnu, 1 kg: 19,99 €.";
    expect(hard(c, runOf(c, text, [BARC, SEGA]))).toMatch(SILENT);
  });
  it("b-barcaffe-zrno~embed: »le X, ne Y« with an unrelated Y does not rescue a substitution", () => {
    const c = kase("b-barcaffe-zrno~embed");
    const text = "V katalogih je le mleta kava Barcaffè, ne pozabite na SPAR plus kartico. Segafredo kava v zrnu stane 19,99 €.";
    expect(hard(c, runOf(c, text, [BARC, SEGA]))).toMatch(SILENT);
  });
});
