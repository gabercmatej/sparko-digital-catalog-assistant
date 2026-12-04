/**
 * Prefetch query helper: turns a chat message into the content words a catalog search needs ("Živjo, a mi lahko
 * poveš, če imate jogurt brez laktoze do 2 €?" → "jogurt brez laktoze do 2 €"). Words keep their printed form
 * (diacritics included); only greetings, chat filler and stopwords are removed. Structure the search parser reads is
 * kept: budget / purpose prepositions (do, pod, za, brez …), numbers, sizes, %, € and brand words.
 */
import { STOPWORDS, fold } from "./normalize";

const GREETINGS = new Set([
  "zivjo", "zivijo", "zdravo", "hej", "hejla", "hojla", "ojla", "oj", "pozdravljeni", "pozdravljen", "pozdravljena", "pozdrav",
  "lp", "hvala", "dober", "dan", "jutro", "vecer", "ok", "okej", "oki", "aja", "no", "ej", "hi", "hello", "hey",
  "please", "thanks", "pls", "plz", "prosim", "lepo", "poves", "povejte", "povej", "veste", "ves", "zanima", "zanimalo",
  "zanimajo", "voljo", "bi","rabil", "rabila", "iskal", "iskala", "ces", "ce", "imate", "imas", "a",
]);
/** Kept although they are stopwords: the search parser reads them (budget, purpose, exclusion, quantity). */
const STRUCTURAL = new Set(["do", "pod", "nad", "za", "h", "k", "s", "z", "na", "od", "brez", "ali"]);
const UNIT_AFTER_NUMBER = /^(kos\w*|x|×|g|kg|dag|ml|l|dl|cl|pak\w*)$/;

/** Content-word search query for a chat message; falls back to the trimmed message when nothing would remain. */
export function prefetchQuery(text: string): string {
  const tokens = text
    .split(/\s+/)
    .map((t) => t.replace(/^[^\p{L}\p{N}€%]+|[^\p{L}\p{N}€%]+$/gu, ""))
    .filter(Boolean);
  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const f = fold(t).replace(/[^a-z0-9]/g, "");
    if (/\d/.test(t) || t === "€" || t === "%") {
      kept.push(t);
      continue;
    }
    if (UNIT_AFTER_NUMBER.test(f) && i > 0 && /\d/.test(tokens[i - 1])) {
      kept.push(t);
      continue;
    }
    if (STRUCTURAL.has(f)) {
      kept.push(t);
      continue;
    }
    // "Zivjoo", "hejjj": a stretched greeting is still a greeting.
    if (GREETINGS.has(f) || GREETINGS.has(f.replace(/(.)\1+/g, "$1")) || STOPWORDS.has(f)) continue;
    kept.push(t);
  }
  // A leading / trailing preposition alone carries nothing ("… za", "na …" left after filler removal).
  // "za na kruh" is an idiom the parser reads (a spread), so it stays whole.
  const lead = (i: number) => fold(kept[i] ?? "");
  while (
    kept.length &&
    STRUCTURAL.has(lead(0)) &&
    !["brez", "do", "pod"].includes(lead(0)) &&
    !(lead(0) === "za" && lead(1) === "na" && kept.length > 2)
  )
    kept.shift();
  while (kept.length && STRUCTURAL.has(fold(kept[kept.length - 1]))) kept.pop();
  const out = kept.join(" ").slice(0, 200).trim();
  return out || text.trim().slice(0, 200);
}
