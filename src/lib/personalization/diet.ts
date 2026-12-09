/**
 * F2 (S7 final): a stated dietary preference is a HARD, fail-closed filter on everything personalization
 * recommends (rail, new-catalog surface, chat hints). Deterministic, no model calls.
 *
 * A product the diet cannot apply to (no edible category, non-food department: cleaning, cosmetics, kitchenware,
 * toys …) stays compatible. An edible product is compatible only when it can be POSITIVELY classified:
 *   1. the diet's wording is printed on it (knowledge `diet` flag / variant: "vegan", "brez glutena" …), or
 *   2. none of its categories is excluded for the diet, its knowledge sub-type (head-noun lemma) is on the diet's
 *      allow-list, and no word of its name / descriptor / line / aliases names an excluded ingredient.
 * Anything else (unknown sub-type, ambiguous kinds such as sauces, stock cubes, sweets with possible gelatine, pet
 * food) is excluded. The catalog has no ingredient lists, so hidden ingredients (rennet in cheese, fining agents in
 * wine and beer, milk or eggs in bread, traces) cannot be seen; those limits are listed in STATUS-integration.md.
 */
import { getKnowledge, hasDiet, hasVariant, valueOf, type DietFlag, type ProductKnowledge } from "@/lib/catalog/knowledge";
import { kindOf, type KindGroup } from "@/lib/search/kinds";
import { fold, wordTokens } from "@/lib/search/normalize";
import type { Product } from "@/lib/types";
import { DIETARY_OPTIONS } from "./schema";

export type DietId = (typeof DIETARY_OPTIONS)[number];

/** Categories of things people eat or drink (pet food included). Everything else is non-food. */
const EDIBLE_CATEGORIES = new Set([
  "sadje", "prigrizki", "pekovsko", "kruh", "meso", "kava", "zelenjava", "prilogi", "sladko", "perutnina", "mesni-izdelki",
  "ribe", "zamrznjeno", "osnovna-zivila", "namazi", "omake", "slascice", "kosilo", "sokovi", "pijace", "sir", "mlecni-izdelki",
  "sladkarije", "jogurti", "zacimbe", "zajtrk", "malica", "zita", "testenine", "vecerja", "otroska-hrana", "grickalke", "voda",
  "pivo", "alkoholne-pijace", "vino", "caj", "hisni-ljubljencki",
]);
const EDIBLE_DEPARTMENTS = new Set(["food", "drinks", "alcohol", "pets"]);

const FLESH_CATEGORIES = ["meso", "perutnina", "mesni-izdelki", "ribe"];
const DAIRY_CATEGORIES = ["mlecni-izdelki", "sir", "jogurti"];

const lemmasOf = (...lists: string[][]) => new Set(lists.flat());
const PRODUCE_NUTS_HERBS: KindGroup[] = ["produce", "nuts", "herbs"];
/** Unprocessed meat and fish (no binders, breading or fillers in the kind itself). */
const PLAIN_MEAT_FISH = [
  "meso", "file", "zrezek", "stegno", "krilce", "perut", "prsa", "rebro", "rebrca", "kare", "kotlet", "piscanec", "puran", "racka",
  "prsut", "riba", "losos", "tuna", "sardela", "skusa", "kozica", "lignji", "hobotnica", "okun", "orada", "brancin", "postrv", "bakalar", "steak",
];
const PLAIN_DRINKS = ["sok", "voda", "vino", "cola", "limonada", "caj", "kava", "energijska", "sirup", "penina", "sampanjec", "nektar", "tonik"];
const SPIRITS = ["viski", "vodka", "gin", "rum", "zganje", "brandy", "konjak"];

type Rule = {
  /** Printed flags / variants that make the product compatible on their own. */
  printed: { flags: DietFlag[]; variants: string[] };
  excludedCategories: string[];
  /** Kind groups whose every lemma is allowed (minus `deniedLemmas`). */
  allowedGroups: KindGroup[];
  /** Individually allowed lemmas from other groups. */
  allowedLemmas: Set<string>;
  deniedLemmas: Set<string>;
  /** A word whose kind is in one of these groups excludes the product. */
  bannedWordGroups: KindGroup[];
  /** A word that is one of these lemmas (any inflection) excludes the product. */
  bannedWordLemmas: Set<string>;
  /** A word starting with one of these folded roots excludes the product (collisions handled by `rootExceptions`). */
  bannedRoots: string[];
};

// Folded word roots. Chosen to avoid common collisions: "ribez" (currant), "ribana" (grated), "jajcevec" (aubergine),
// "sirup", "maslina" (olive), "medved" (bear-shaped sweets), "sladkor" / "sladoled" (vs "slad" = malt).
const MEAT_FISH_ROOTS = [
  "mesn", "piscan", "svinj", "govej", "goved", "telec", "telet", "jagnj", "kozlic", "divjac", "salam", "prsut", "sunk", "slanin",
  "pancet", "klobas", "hrenov", "frankfurt", "krvavic", "pecenic", "cevap", "pleskav", "zrezk", "zrezek", "biftek", "rozbif", "wagyu",
  "bresaol", "mortadel", "pastram", "jetrn", "jeter", "bolonj", "bolognes", "carbonar", "zelatin", "losos", "tunin", "tunjevin", "sardel",
  "sardin", "skus", "incun", "bakala", "oslic", "postrv", "orad", "brancin", "okun", "skamp", "kozic", "lignj", "hobotnic", "klapavic",
  "dagnj", "skoljk", "kaviar", "surimi", "pagar", "sarenk", "ribj", "ribic", "gumi",
  // "morski sadeži" (seafood), "morska solata"; over-excludes sea salt, which is acceptable (fail closed).
  "morsk",
];
const MEAT_FISH_WORDS = ["meso", "mesa", "mesu", "mesom", "riba", "ribe", "ribi", "ribo", "ribam", "ribah", "tuna", "tune", "tuno", "file", "mast", "loj", "kebab", "gyros"];
const DAIRY_EGG_HONEY_ROOTS = [
  "mlek", "mlecn", "sirn", "smetan", "jogurt", "skut", "maslen", "kefir", "skyr", "mileram", "pinjen", "sirotk", "kazein", "laktoz", "jajcn",
  "cokolad", "puding", "pudding", "sladoled", "kajmak", "vrhnj", "mozzarel", "mascarpon", "parmez", "parmigian", "ricott", "burrat",
  "gavd", "gouda", "edam", "emental", "camember", "medenj", "karamel",
];
const DAIRY_EGG_HONEY_WORDS = [
  "sir", "sira", "siru", "sirom", "siri", "sirov", "maslo", "masla", "maslu", "maslom", "med", "meda", "medu", "medom", "medeni", "medena",
  "medeno", "medene", "jajce", "jajca", "jajc", "jajcem", "jajcek", "jajcki", "feta", "brie",
];
const GLUTEN_ROOTS = [
  "psenic", "pir", "rzen", "rzi", "jecmen", "jecm", "ovs", "kamut", "bulgur", "kuskus", "seitan", "panko", "drobtin", "panir", "pohan",
  "krusn", "kruh", "piskot", "keks", "vafelj", "napolitan", "testenin", "spaget", "rezanc", "njok", "raviol", "tortelin", "lazanj",
  "pizz", "pivo", "piva", "pivu", "pivom", "radler", "burek", "rogljic", "krof", "peciv", "kosmic", "musli", "granol", "kreker", "grisin",
  "presec", "zemlj", "toast", "tortilj", "mariniran", "omak", "zacimb", "juh",
];
/** Baked goods and cakes whose sub-type may be a flavour ("Čoko-banana torta" → banana): flour, eggs, butter, cream. */
const CAKE_ROOTS = ["panetton", "pandor", "potic", "brioch", "palacink", "strudl", "zavitk", "kolac"];
const CAKE_WORDS = ["torta", "torte", "torti", "torto", "tortam", "tortica", "tortice", "tortic"];
/** Egg-based sauces and dishes (mayonnaise; "francoska solata" is a mayonnaise salad). */
const EGG_DISH_ROOTS = ["majonez", "tatarsk", "aioli", "francosk"];
const GLUTEN_WORDS = ["rz", "slad", "sladu", "sladni", "sladna", "moka", "moke", "moko", "pica", "pice", "pico"];

const RULES: Record<DietId, Rule> = {
  vegetarijansko: {
    printed: { flags: ["vegetarian", "vegan"], variants: ["vegan"] },
    excludedCategories: [...FLESH_CATEGORIES],
    allowedGroups: ["dairy", "drinks", "sweets", "bakery", "snacks", "spreads", "cereals", "nuts", "staples", "herbs", "produce"],
    allowedLemmas: new Set(),
    // Kinds that often hide meat, fish stock or gelatine.
    deniedLemmas: lemmasOf(["pica", "pizza", "burek", "juha", "juhe", "kocka", "omaka", "pasteta", "mesanica", "konzerva", "zacimba"], ["guma", "bonbon", "bombon", "desert", "torta"]),
    bannedWordGroups: ["meat"],
    bannedWordLemmas: new Set(),
    bannedRoots: MEAT_FISH_ROOTS,
  },
  vegansko: {
    printed: { flags: ["vegan"], variants: ["vegan"] },
    excludedCategories: [...FLESH_CATEGORIES, ...DAIRY_CATEGORIES],
    allowedGroups: PRODUCE_NUTS_HERBS,
    allowedLemmas: lemmasOf(
      PLAIN_DRINKS, SPIRITS, ["pivo", "radler", "pijaca"],
      ["kruh", "hlebec", "tortilja", "grisini"], ["cips", "rizevci"], ["marmelada", "dzem"],
      ["moka", "sladkor", "sol", "olje", "kis", "kecap", "gorcica", "testenine", "spageti", "makaroni", "riz", "kus", "polenta", "ajvar", "humus", "tofu", "fizol", "koruza", "ovseni", "pasata"],
    ),
    deniedLemmas: new Set(),
    bannedWordGroups: ["meat", "dairy"],
    bannedWordLemmas: lemmasOf(["med"]),
    bannedRoots: [...MEAT_FISH_ROOTS, ...DAIRY_EGG_HONEY_ROOTS, ...CAKE_ROOTS, ...EGG_DISH_ROOTS],
  },
  "brez-glutena": {
    printed: { flags: ["gluten_free"], variants: ["brez_glutena"] },
    excludedCategories: [],
    allowedGroups: PRODUCE_NUTS_HERBS,
    allowedLemmas: lemmasOf(
      PLAIN_MEAT_FISH, PLAIN_DRINKS, ["brandy", "konjak", "rum", "zganje"],
      ["mleko", "jogurt", "sir", "smetana", "maslo", "margarina", "skuta", "kefir", "jajce", "skyr", "mozzarella", "parmezan", "edamec", "gavda", "kremsir", "vrhnje", "kajmak"],
      ["sladkor", "sol", "olje", "kis", "riz", "polenta", "koruza", "fizol", "humus", "tofu", "pasata"], ["marmelada", "dzem", "med"],
    ),
    deniedLemmas: new Set(),
    bannedWordGroups: [],
    bannedWordLemmas: new Set(),
    // "polnjen" (stuffed): the filling is unknown and often bound with breadcrumbs.
    bannedRoots: [...GLUTEN_ROOTS, ...CAKE_ROOTS, "polnjen"],
  },
  "brez-laktoze": {
    printed: { flags: ["lactose_free", "vegan"], variants: ["brez_laktoze", "vegan"] },
    excludedCategories: [...DAIRY_CATEGORIES],
    allowedGroups: PRODUCE_NUTS_HERBS,
    allowedLemmas: lemmasOf(
      PLAIN_MEAT_FISH, PLAIN_DRINKS, SPIRITS, ["pivo", "radler"], ["marmelada", "dzem", "med"],
      ["moka", "sladkor", "sol", "olje", "kis", "kecap", "gorcica", "testenine", "spageti", "makaroni", "riz", "kus", "polenta", "ajvar", "tofu", "fizol", "koruza", "ovseni", "pasata", "rezanci"],
    ),
    deniedLemmas: new Set(),
    bannedWordGroups: ["dairy"],
    bannedWordLemmas: new Set(),
    bannedRoots: [...DAIRY_EGG_HONEY_ROOTS.filter((r) => r !== "medenj" && r !== "jajcn"), ...CAKE_ROOTS],
  },
};
const BANNED_WORDS: Record<DietId, Set<string>> = {
  // Cakes may hold gelatine (vegetarian), eggs / dairy (vegan), flour (gluten), cream / butter (lactose).
  vegetarijansko: new Set([...MEAT_FISH_WORDS, ...CAKE_WORDS]),
  vegansko: new Set([...MEAT_FISH_WORDS, ...DAIRY_EGG_HONEY_WORDS, ...CAKE_WORDS]),
  "brez-glutena": new Set([...GLUTEN_WORDS, ...CAKE_WORDS]),
  "brez-laktoze": new Set([...DAIRY_EGG_HONEY_WORDS.filter((w) => /^(sir|masl)/.test(w)), ...CAKE_WORDS]),
};
/** Words that start like a banned root but are something else. */
const ROOT_EXCEPTIONS = new Set(["sirup", "sirupa", "sirupom", "maslina", "masline", "maslin", "maslinovo", "maslinovega", "maslinovim", "ribez", "ribeza", "ribezov", "ribezovo", "jajcevec", "jajcevca", "jajcevci"]);

export function isDietId(value: string): value is DietId {
  return (DIETARY_OPTIONS as readonly string[]).includes(value);
}

/** Folded word tokens the product is described with (never the brand: a brand name is not an ingredient). */
function wordsOf(p: Product, k: ProductKnowledge | null): string[] {
  const text = fold([p.name, p.descriptor ?? "", p.line ?? "", ...p.aliases].join(" "));
  return [...new Set([...wordTokens(text), ...(k?.ingredientTokens ?? []), ...(k?.headTokens ?? [])])];
}

function isEdible(p: Product, k: ProductKnowledge | null): boolean {
  if (p.categories.some((c) => EDIBLE_CATEGORIES.has(c))) return true;
  const dep = k ? valueOf(k.department) : null;
  // No knowledge row or no department: cannot tell it is non-food, so treat it as food (fail closed).
  return dep === null || EDIBLE_DEPARTMENTS.has(dep);
}

function bannedWord(word: string, diet: DietId, rule: Rule): boolean {
  if (ROOT_EXCEPTIONS.has(word)) return false;
  if (BANNED_WORDS[diet].has(word)) return true;
  const kind = kindOf(word);
  if (kind && (rule.bannedWordGroups.includes(kind.group) || rule.bannedWordLemmas.has(kind.lemma))) return true;
  return rule.bannedRoots.some((r) => word.startsWith(r));
}

/** True when `p` may be shown to someone who stated `diet`. Unknown diet ids never exclude (the schema rejects them). */
export function compatibleWithDiet(p: Product, diet: string): boolean {
  if (!isDietId(diet)) return true;
  const rule = RULES[diet];
  const k = getKnowledge(p.id);
  if (!isEdible(p, k)) return true;
  if (k && (rule.printed.flags.some((f) => hasDiet(k, f)) || rule.printed.variants.some((v) => hasVariant(k, v)))) return true;
  if (p.categories.some((c) => rule.excludedCategories.includes(c))) return false;
  const subType = k ? valueOf(k.subType) : null;
  const kind = subType ? kindOf(subType) : undefined;
  if (!subType || !kind || kind.lemma !== subType) return false;
  if (rule.deniedLemmas.has(subType)) return false;
  if (!rule.allowedGroups.includes(kind.group) && !rule.allowedLemmas.has(subType)) return false;
  return !wordsOf(p, k).some((w) => bannedWord(w, diet, rule));
}

/** True when `p` satisfies every stated diet. */
export function compatibleWithDiets(p: Product, diets: readonly string[]): boolean {
  return diets.every((d) => compatibleWithDiet(p, d));
}
