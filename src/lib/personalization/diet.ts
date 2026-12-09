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
import { dietNegation } from "./negation";
import { DIETARY_OPTIONS } from "./schema";

export type DietId = (typeof DIETARY_OPTIONS)[number];

/** Categories of things people eat or drink (pet food included). Everything else is non-food. */
const EDIBLE_CATEGORIES = new Set([
  "sadje", "prigrizki", "pekovsko", "kruh", "meso", "kava", "zelenjava", "prilogi", "sladko", "perutnina", "mesni-izdelki",
  "ribe", "zamrznjeno", "osnovna-zivila", "namazi", "omake", "slascice", "kosilo", "sokovi", "pijace", "sir", "mlecni-izdelki",
  "sladkarije", "jogurti", "zacimbe", "zajtrk", "malica", "zita", "testenine", "vecerja", "otroska-hrana", "grickalke", "voda",
  "pivo", "alkoholne-pijace", "vino", "caj", "hisni-ljubljencki",
]);
/** Categories that are certainly not food or drink (no knowledge row needed). "drugo" / "otroci" are ambiguous and stay out. */
export const NON_FOOD_CATEGORIES: ReadonlySet<string> = new Set(["cistila", "dom", "gospodinjstvo", "higiena", "kuhinja", "nega", "vrt", "kozmetika"]);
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
/** Wine, beer and wine-based drinks: fining agents (isinglass, gelatine, casein, egg white) are invisible in the catalog. */
const FINED_DRINKS = ["vino", "penina", "sampanjec", "pivo", "radler"];
const PLAIN_DRINKS_NO_FINING = PLAIN_DRINKS.filter((l) => !FINED_DRINKS.includes(l));
/** Words that make coffee / tea a milk-based mix (white coffee, cappuccino, 3in1 …). */
const COFFEE_MILK_WORDS = new Set(["bela", "beli", "belo", "cappuccino", "capuccino", "kapucino", "latte", "macchiato", "mocha", "mix", "3v1", "2v1", "3in1", "2in1", "frappe"]);
const COFFEE_MIX_WORDS = new Set([...COFFEE_MILK_WORDS, "instant", "instantna", "instantni", "instantno"]);
const COFFEE_LEMMAS = new Set(["kava", "caj"]);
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
    deniedLemmas: lemmasOf(["pica", "pizza", "burek", "juha", "juhe", "kocka", "omaka", "pasteta", "mesanica", "konzerva", "zacimba"], ["guma", "bonbon", "bombon", "desert", "torta"], FINED_DRINKS),
    bannedWordGroups: ["meat"],
    bannedWordLemmas: new Set(),
    bannedRoots: MEAT_FISH_ROOTS,
  },
  vegansko: {
    printed: { flags: ["vegan"], variants: ["vegan"] },
    excludedCategories: [...FLESH_CATEGORIES, ...DAIRY_CATEGORIES],
    allowedGroups: PRODUCE_NUTS_HERBS,
    allowedLemmas: lemmasOf(
      // Bread / pasta / crisps / wine / beer are NOT here: they can hide milk, eggs, whey or fining agents (S8 R2).
      PLAIN_DRINKS_NO_FINING, SPIRITS, ["pijaca"],
      ["rizevci"], ["marmelada", "dzem"],
      ["moka", "sladkor", "sol", "olje", "kis", "kecap", "gorcica", "riz", "kus", "polenta", "ajvar", "humus", "tofu", "fizol", "koruza", "ovseni", "pasata"],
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

type Edibility = "edible" | "non_food" | "unclear";

function edibility(p: Product, k: ProductKnowledge | null): Edibility {
  if (p.categories.some((c) => EDIBLE_CATEGORIES.has(c))) return "edible";
  const dep = k ? valueOf(k.department) : null;
  if (dep !== null) return EDIBLE_DEPARTMENTS.has(dep) ? "edible" : "non_food";
  // No department: non-food only when every category is explicitly non-food; otherwise unknown (fail closed).
  return p.categories.length > 0 && p.categories.every((c) => NON_FOOD_CATEGORIES.has(c)) ? "non_food" : "unclear";
}

function bannedWord(word: string, diet: DietId, rule: Rule): boolean {
  if (ROOT_EXCEPTIONS.has(word)) return false;
  if (BANNED_WORDS[diet].has(word)) return true;
  const kind = kindOf(word);
  if (kind && (rule.bannedWordGroups.includes(kind.group) || rule.bannedWordLemmas.has(kind.lemma))) return true;
  return rule.bannedRoots.some((r) => word.startsWith(r));
}

export type DietStatus = "compatible" | "incompatible" | "unknown" | "not_applicable";
export type DietBasis = "printed" | "classified" | "category" | "non_food" | "none";
export type DietVerdict = { status: DietStatus; basis: DietBasis; why: string };

const verdict = (status: DietStatus, basis: DietBasis, why: string): DietVerdict => ({ status, basis, why });

/** Which diet a borrowed printed flag / variant stands for (vegan counts as proof for lactose-free and vegetarian). */
const FLAG_DIET: Partial<Record<DietFlag, DietId>> = {
  vegan: "vegansko", vegetarian: "vegetarijansko", gluten_free: "brez-glutena", lactose_free: "brez-laktoze",
};
const VARIANT_DIET: Record<string, DietId> = { vegan: "vegansko", brez_glutena: "brez-glutena", brez_laktoze: "brez-laktoze" };

/** The product's own printed wording, one clause per field so a negation never crosses fields. */
function printedText(p: Product): string {
  return [p.name, p.descriptor ?? "", p.line ?? "", ...p.aliases].filter(Boolean).join(" . ");
}

/** Words of a coffee / tea name that make it a milk (or otherwise mixed) product. */
function coffeeMixWord(words: string[], diet: DietId): string | undefined {
  const set = diet === "vegansko" ? COFFEE_MIX_WORDS : diet === "brez-laktoze" ? COFFEE_MILK_WORDS : null;
  return set ? words.find((w) => set.has(w)) : undefined;
}

/**
 * Verdict of `p` against one stated diet. "unknown" (cannot be classified from the catalog data) is NEVER compatible.
 * basis "printed" = the diet's wording is on the product (knowledge flag / variant); "classified" = inferred from kind
 * and wording (never to be stated to the user as a claim); "category" = excluded by category; "non_food" = diet N/A.
 */
export function dietVerdict(p: Product, diet: string): DietVerdict {
  if (!isDietId(diet)) return verdict("not_applicable", "none", "unknown_diet_id");
  const rule = RULES[diet];
  const k = getKnowledge(p.id);
  const kindOfProduct = edibility(p, k);
  if (kindOfProduct === "non_food") return verdict("not_applicable", "non_food", "non_food");
  const text = printedText(p);
  const negation = dietNegation(text, diet);
  if (negation) return verdict("incompatible", "printed", `printed_negation:${negation}`);
  if (k) {
    const flag = rule.printed.flags.find((f) => hasDiet(k, f) && !dietNegation(text, FLAG_DIET[f] ?? diet));
    if (flag) return verdict("compatible", "printed", `printed_flag:${flag}`);
    const variant = rule.printed.variants.find((v) => hasVariant(k, v) && !dietNegation(text, VARIANT_DIET[v] ?? diet));
    if (variant) return verdict("compatible", "printed", `printed_variant:${variant}`);
  }
  const cat = p.categories.find((c) => rule.excludedCategories.includes(c));
  if (cat) return verdict("incompatible", "category", `excluded_category:${cat}`);
  const subType = k ? valueOf(k.subType) : null;
  const kind = subType ? kindOf(subType) : undefined;
  if (!subType || !kind || kind.lemma !== subType) return verdict("unknown", "none", kindOfProduct === "unclear" ? "unclassified_product" : "unknown_subtype");
  if (rule.deniedLemmas.has(subType)) return verdict("unknown", "none", `ambiguous_kind:${subType}`);
  if (!rule.allowedGroups.includes(kind.group) && !rule.allowedLemmas.has(subType)) return verdict("unknown", "none", `not_allowlisted:${subType}`);
  const words = wordsOf(p, k);
  const banned = words.find((w) => bannedWord(w, diet, rule));
  if (banned) return verdict("incompatible", "classified", `banned_word:${banned}`);
  if (COFFEE_LEMMAS.has(subType) || p.categories.some((c) => c === "kava" || c === "caj")) {
    const mix = coffeeMixWord(words, diet);
    if (mix) return verdict("incompatible", "classified", `banned_word:${mix}`);
  }
  return verdict("compatible", "classified", "allowlisted");
}

/** True when `p` may be shown to someone who stated `diet`: compatible or not applicable. Unknown never is. */
export function compatibleWithDiet(p: Product, diet: string): boolean {
  const s = dietVerdict(p, diet).status;
  return s === "compatible" || s === "not_applicable";
}

/** True when `p` satisfies every stated diet. */
export function compatibleWithDiets(p: Product, diets: readonly string[]): boolean {
  return diets.every((d) => compatibleWithDiet(p, d));
}

/**
 * True only when the product's OWN printed data states exactly this diet (knowledge flag / variant, or the wording in
 * its name). Never inferred: this is the only basis on which a dietary reason may be shown to the user.
 */
export function printedDietClaim(p: Product, diet: string): boolean {
  if (!isDietId(diet)) return false;
  const raw = printedText(p);
  // Negated or contradicted wording ("ni vegansko", "lahko vsebuje sledi glutena") is never a printed claim.
  if (dietNegation(raw, diet)) return false;
  const k = getKnowledge(p.id);
  const text = fold(raw);
  switch (diet) {
    case "vegansko":
      return !!k && (hasDiet(k, "vegan") || hasVariant(k, "vegan")) || /\bvegan/.test(text);
    case "vegetarijansko":
      return !!k && hasDiet(k, "vegetarian") || /\bvegetar/.test(text);
    case "brez-glutena":
      return !!k && (hasDiet(k, "gluten_free") || hasVariant(k, "brez_glutena")) || /\bbrez\s+glutena/.test(text);
    case "brez-laktoze":
      return !!k && (hasDiet(k, "lactose_free") || hasVariant(k, "brez_laktoze")) || /\bbrez\s+laktoze/.test(text);
  }
}

/** Most specific first: the label shown names the narrowest diet the user stated that the product prints. */
const DIET_SPECIFICITY: DietId[] = ["vegansko", "vegetarijansko", "brez-laktoze", "brez-glutena"];
export function printedDietLabelDiet(p: Product, stated: readonly string[]): DietId | null {
  return DIET_SPECIFICITY.find((d) => stated.includes(d) && printedDietClaim(p, d)) ?? null;
}
