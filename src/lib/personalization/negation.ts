/**
 * S8 Lead 4 (wave 2): negated or contradicted printed diet wording.
 *
 * A diet word on a product is NOT a printed diet claim when the same clause negates it ("ni vegansko",
 * "ni primerno za vegane", "nevegansko", "ni brez glutena", "not vegan") or a warning contradicts it
 * ("vsebuje mleko" for vegan, "lahko vsebuje sledi glutena" for gluten-free). "Ne vsebuje …" is never a
 * contradiction ("ne vsebuje glutena" says the opposite), and naming lactose-free milk is not "contains lactose".
 *
 * Traces ("lahko vsebuje", "sledi") contradict only the allergen diets (gluten / lactose): a vegan product with a
 * cross-contamination note is still vegan by its label.
 *
 * Fail-closed: a false positive only removes a label / makes the product "incompatible"; it can never make a product
 * look compatible. Deterministic, no model calls.
 */
import type { DIETARY_OPTIONS } from "./schema";

type DietId = (typeof DIETARY_OPTIONS)[number];

/** Lowercase, no diacritics, punctuation kept (it bounds a clause), whitespace collapsed. */
export function plainText(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/\s+/g, " ");
}

/** The wording that makes a printed claim for each diet (same families as the knowledge builder's rules). */
const CLAIM: Record<DietId, string> = {
  vegansko: String.raw`vegan\w*`,
  vegetarijansko: String.raw`vegetar\w*`,
  "brez-glutena": String.raw`(?:brez\s+glutena|gluten[\s-]*free|brezglutensk\w*)`,
  "brez-laktoze": String.raw`(?:brez\s+laktoze|lactose[\s-]*free|brezlaktozn\w*)`,
};

/** One word of the same clause (no . , ; : ! ? ( ) / inside). */
const WORD = String.raw`[^\s.,;:!?()/]+`;
/** A word that may sit between a "contains" verb and the ingredient: not "brez" / "sledi" / "traces" (those change the meaning). */
const FILLER = String.raw`(?!(?:brez|sledi|sled|traces|without)\b)${WORD}`;

/** A negator, then up to four words of the same clause, then the claim: "ni vegansko", "ni primerno za vegane". */
const NEGATED = String.raw`\b(?:ni|niso|nista|ne|nikakor|not|non|no)(?:\s+${WORD}){0,4}?\s+`;
/** Negation glued to the word: "nevegansko", "non-vegan", "nevegetarijanski". */
const GLUED = String.raw`\b(?:ne|non[\s-]?)`;
/** "vsebuje X" (definite), not "ne vsebuje" / "lahko vsebuje". */
const CONTAINS = String.raw`(?<!\bne\s)(?<!\blahko\s)\b(?:vsebuje|vsebujejo|contains)(?:\s+${FILLER}){0,3}?\s+`;
/** "lahko vsebuje (sledi) X", "sledi X", "may contain X", "traces of X". */
const TRACES = String.raw`(?<!\bne\s)\b(?:lahko\s+vsebuje(?:jo)?|may\s+contain|sledi|sled|traces\s+of)(?:\s+${FILLER}){0,2}?\s+`;

/** Ingredients that contradict a diet when the product says it contains them. */
const CONTRADICTS: Record<DietId, string> = {
  vegansko: String.raw`(?:mlek\w*|mlecn\w*|jajc\w*|medu|medom|med(?=\s*(?:$|[.,;:!?)]))|zelatin\w*|meso|mesa|mesn\w*|rib\w*|smetan\w*|maslo|masla|sirotk\w*|milk|egg\w*|honey|gelatin\w*)`,
  vegetarijansko: String.raw`(?:zelatin\w*|meso|mesa|mesn\w*|rib\w*|sirisc\w*|gelatin\w*|meat)`,
  "brez-glutena": String.raw`(?:gluten\w*|psenic\w*|jecmen\w*|rz|rzi|oves|ovsa|pir\w*|wheat|barley|rye)`,
  "brez-laktoze": String.raw`(?:laktoz\w*|lactose)`,
};
const TRACES_CONTRADICT: ReadonlySet<DietId> = new Set<DietId>(["brez-glutena", "brez-laktoze"]);

const cache = new Map<DietId, RegExp[]>();
function patterns(diet: DietId): RegExp[] {
  let res = cache.get(diet);
  if (!res) {
    const claim = CLAIM[diet];
    const bad = `${CONTRADICTS[diet]}\\b`;
    res = [new RegExp(`${NEGATED}${claim}`, "u"), new RegExp(`${CONTAINS}${bad}`, "u")];
    if (TRACES_CONTRADICT.has(diet)) res.push(new RegExp(`${TRACES}${bad}`, "u"));
    if (diet === "vegansko" || diet === "vegetarijansko") res.push(new RegExp(`${GLUED}${claim}`, "u"));
    cache.set(diet, res);
  }
  return res;
}

/** The first phrase in `text` that negates or contradicts a printed `diet` claim, or null. */
export function dietNegation(text: string, diet: DietId): string | null {
  const t = plainText(text);
  for (const re of patterns(diet)) {
    const m = re.exec(t);
    if (m) return m[0].trim();
  }
  return null;
}
