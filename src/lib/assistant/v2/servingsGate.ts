import type { ToolContext, ToolDefinition } from "./contracts";

/**
 * R7-1: servings (persons to cook for / split across) come only from a number of PEOPLE the user stated: "za 4
 * osebe", "4 ljudi", "nas bo 6", "štiričlanska družina", "večerja za 4". Money is never servings: in "zajtrk za 5
 * jurjev", "do 10 €", "imam 20 evrov" the number is the budget. Deterministic on purpose: the model once read »za 5
 * jurjev« as five persons, scaled the recipe ×3 and wrote »Za pet oseb … 19,71 €«.
 */
const WORDS: Record<string, number> = {
  en: 1, ena: 1, eno: 1, enega: 1, eni: 1,
  dva: 2, dve: 2, dvema: 2, dvoje: 2,
  tri: 3, trije: 3, trem: 3, tremi: 3, troje: 3,
  stiri: 4, stirje: 4, stirim: 4, stirimi: 4,
  pet: 5, petim: 5, petimi: 5,
  sest: 6, sestim: 6, sestimi: 6,
  sedem: 7, sedmim: 7, sedmimi: 7,
  osem: 8, osmim: 8, osmimi: 8,
  devet: 9, deset: 10, dvanajst: 12,
};
const PREFIX: Record<string, number> = { eno: 1, dvo: 2, tri: 3, stiri: 4, pet: 5, sest: 6, sedem: 7, osem: 8 };
// Only known count words: a bare [a-z]+ would read "za" in "kosilo za dve osebi" as the number.
const NUM = String.raw`(\d{1,2}|\b(?:${Object.keys(WORDS).sort((a, b) => b.length - a.length).join("|")})\b)`;
/** Nouns that count people (folded): osebe, ljudi, gostje, člani, otroci, odrasli, porcije. */
const PEOPLE = String.raw`(?:oseb\w*|ljud\w*|gost\w*|clan\w*|otro\w*|odrasl\w*|porcij\w*)`;
// "4 osebe", "dve osebi", "za 4 družinske člane" (one word between).
const COUNT_NOUN = new RegExp(String.raw`(?<![\d,.])${NUM}\s+(?:[a-z]+\s+)?${PEOPLE}\b`, "g");
// "večerja za 4", "za 4 do 15 €", "za dva, prosim": "za N" that ends there (no money, no other unit after it).
const ZA_N = new RegExp(String.raw`\bza\s+${NUM}(?![\d,.]\d)(?!\.\s*\d)(?=\s*(?:$|[,!?;:)]|\.(?!\d)|\s(?:in|do|pod|ali|pa|z|s|prosim|naj|max|najvec)\b))`, "g");
// "nas bo 6", "nas je pet", "6 nas bo".
const NAS = new RegExp(String.raw`\bnas\s+(?:je|bo|bomo|bova|sta|so)\s+${NUM}\b|(?<![\d,.])${NUM}\s+nas\b`, "g");
// "4-članska družina", "štiričlanska".
const CLANSK = /(?<![\d,.])(?:(\d{1,2})\s*-?\s*|\b(eno|dvo|tri|stiri|pet|sest|sedem|osem)\s*-?\s*)clansk/g;

function fold(text: string): string {
  return text.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

function num(s: string | undefined): number | null {
  if (!s) return null;
  const n = /^\d+$/.test(s) ? Number(s) : WORDS[s];
  return n && n >= 1 && n <= 100 ? n : null;
}

/** Numbers of people the text states (empty when it states none: a budget is not a count of people). */
export function statedPersons(text: string): number[] {
  const f = fold(text);
  const out = new Set<number>();
  for (const re of [COUNT_NOUN, ZA_N]) for (const m of f.matchAll(re)) {
    const n = num(m[1]);
    if (n) out.add(n);
  }
  for (const m of f.matchAll(NAS)) {
    const n = num(m[1] ?? m[2]);
    if (n) out.add(n);
  }
  for (const m of f.matchAll(CLANSK)) {
    const n = m[1] ? num(m[1]) : PREFIX[m[2]];
    if (n) out.add(n);
  }
  if (/\b(?:zame|zase)\b/.test(f)) out.add(1);
  return [...out];
}

/**
 * find_recipes / price_basket: a `servings` the user did not state (`allowed`: this conversation's persons and the
 * session's servings) is dropped (0 = the recipe's own servings / no split). Other tools are returned unchanged.
 */
export function withStatedServings(tool: ToolDefinition, allowed: () => readonly number[]): ToolDefinition {
  if (tool.name !== "find_recipes" && tool.name !== "price_basket") return tool;
  return {
    ...tool,
    run: async (value: unknown, ctx: ToolContext) => {
      const v = value as { servings?: unknown } | null;
      const drop = !!v && typeof v === "object" && typeof v.servings === "number" && v.servings > 0 && !allowed().includes(v.servings);
      return await tool.run(drop ? { ...v, servings: 0 } : value, ctx);
    },
  };
}
