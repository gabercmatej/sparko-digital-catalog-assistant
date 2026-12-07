import { describe, expect, it } from "vitest";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { validateSentence } from "@/lib/assistant/v2/validator";
import { StreamGate } from "@/lib/assistant/v2/stream";
import { englishFragment, languageIssues, repairHomoglyphs } from "@/lib/assistant/v2/outputGuard";

const ledger = () => new TurnLedger("2026-12-04");
const run = (text: string, chunk = 5) => {
  const g = new StreamGate(ledger(), { drop: true });
  const out: string[] = [];
  const take = (r: { out: { type: string; text?: string }[] }) => r.out.forEach((o) => o.type === "text" && out.push(o.text!));
  for (let i = 0; i < text.length; i += chunk) take(g.push(text.slice(i, i + chunk)));
  take(g.end());
  return { text: out.join(""), g };
};

describe("S6 guard: homoglyphs", () => {
  it("maps Cyrillic / Greek lookalikes inside Latin words", () => {
    expect(repairHomoglyphs("Мleko je v аkciji")).toBe("Mleko je v akciji"); // М, а Cyrillic
    expect(repairHomoglyphs("Mlekο in sοk")).toBe("Mleko in sok"); // Greek omicron
  });
  it("leaves pure Latin, č š ž, units and a whole foreign word alone", () => {
    expect(repairHomoglyphs("Čokolada šest žog 500 g, 25 µg, 1,99 €")).toBe("Čokolada šest žog 500 g, 25 µg, 1,99 €");
    expect(repairHomoglyphs("cena цена")).toBe("cena цена");
  });
  it("does not map a word with a non-confusable foreign letter", () => {
    expect(repairHomoglyphs("mlekб")).toBe("mlekб");
  });
});

describe("S6 guard: foreign script", () => {
  it("flags whole Cyrillic / CJK / Arabic words", () => {
    for (const s of ["Mleko je цена dobra.", "Sir 价格 je ugoden.", "Kruh مرحبا danes."]) expect(languageIssues(s)).toHaveLength(1);
  });
  it("accepts a homoglyph-only word (repaired upstream) and common characters", () => {
    expect(languageIssues("Мleko stane 1,99 € (−20 %) ✓ 😀 25 µg")).toEqual([]);
  });
});

describe("S6 guard: English fragments (true positives)", () => {
  it.each([
    "Mleko je ugodno and the price is 1,19 €.",
    "Izdelek je v akciji, however cena je nižja.",
    "To je izdelek which will be on sale.",
    "Kruh je na voljo, and the price is good.",
    "This is the best offer for you.",
    "Recommend this product because it is cheap.",
  ])("flags %s", (s) => expect(englishFragment(s)).not.toBeNull());
});

describe("S6 guard: English brand names are not flagged", () => {
  it.each([
    "Chicken Nuggets stanejo 3,49 € in so v akciji.",
    "Coca-Cola Zero 1,5 l je danes 1,29 €.",
    "Fresh & Easy solata je na voljo v katalogu.",
    "Priporočam Barcaffe Classic 200 g po 4,99 €.",
    "Kettle Chips Sea Salt and Vinegar 130 g je 1,79 €.",
    "V akciji je Lord of the Rings DVD, pa tudi Fish and Chips v zamrzovalniku.",
    "Priporočam Bread of the Day iz pekarne.",
    "Imamo The Body Shop gel za tuširanje in Tea for Two čaj.",
    "Mleko 3,5 % m. m., 1 l je 1,09 € – cena za kilogram ni navedena.",
    "Tudi to je dobra izbira za vas, saj je cenejša in ima manj sladkorja.",
    "Burger King kuponi so na strani 12.",
  ])("keeps %s", (s) => expect(englishFragment(s)).toBeNull());
});

describe("S6 guard: wiring", () => {
  it("validateSentence reports a language violation with a rewrite reason", () => {
    const v = validateSentence("Mleko je dobro and the price is low.", ledger());
    expect(v.map((x) => x.kind)).toEqual(["language"]);
    expect(v[0].reason).toMatch(/slovenščini/);
  });
  it("the gate repairs homoglyphs and releases the sentence", () => {
    const r = run("Mlеko je dobro. Sir je tudi dober.");
    expect(r.text).toBe("Mleko je dobro. Sir je tudi dober.");
    expect(r.g.violations).toHaveLength(0);
  });
  it("the gate drops only the sentence with foreign words and records a violation", () => {
    const r = run("Mleko je dobro. Сыр стоит дёшево. Kruh je svež.");
    expect(r.text).toBe("Mleko je dobro. Kruh je svež.");
    expect(r.g.violations).toHaveLength(1);
    expect(r.g.violations[0].violations[0].kind).toBe("language");
  });
  it("the gate drops a stray English sentence but keeps Slovenian ones with an English brand", () => {
    const r = run("Priporočam Chicken Nuggets. However the price is high. Kruh je svež.");
    expect(r.text).toBe("Priporočam Chicken Nuggets. Kruh je svež.");
    expect(r.g.violations).toHaveLength(1);
  });
  it("works at any chunking", () => {
    for (const n of [1, 3, 17]) expect(run("Mleko je dobro. Сыр стоит дёшево. Kruh je svež.", n).text).toBe("Mleko je dobro. Kruh je svež.");
  });
});
