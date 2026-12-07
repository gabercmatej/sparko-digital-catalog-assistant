/**
 * Builds src/data/product-knowledge.json: deterministic, rule-based product knowledge (with provenance) for every
 * product of catalog.json and historical.json. No LLM, no per-product special cases: only generic lexicons and
 * pattern rules over the printed texts (name, descriptor, packSize, quantity, brand, line, categories, sourceQuote).
 * Editorial `aliases` are never used.
 *
 * Run: npx tsx scripts/catalog/build-knowledge.ts
 */
import fs from "node:fs";
import path from "node:path";
import { fold } from "../../src/lib/search/normalize";
import type {
  Attr,
  Department,
  DietFlag,
  KnowledgeField,
  KnowledgeFile,
  KnowledgeStats,
  Known,
  PackInfo,
  ProductKnowledge,
  Provenance,
} from "../../src/lib/catalog/knowledge";

// ------------------------------------------------------------------ input shapes (minimal)

export type SrcProduct = {
  id: string;
  identityKey: string;
  name: string;
  brand: string | null;
  line: string | null;
  descriptor: string | null;
  packSize: string;
  quantity: { amount: number; unit: string } | null;
  categories: string[];
};
export type SrcData = { products: SrcProduct[]; offers: { id: string; productId: string }[] };
export type SrcSources = { offers: Record<string, { sourceQuote?: string | null }> };

const UNAVAILABLE = "unavailable" as const;

// ------------------------------------------------------------------ field texts

/** The raw text of a knowledge field; every provenance span must be a substring of it. */
export function fieldText(p: SrcProduct, sourceQuote: string | null, field: KnowledgeField): string {
  switch (field) {
    case "name":
      return p.name;
    case "descriptor":
      return p.descriptor ?? "";
    case "packSize":
      return p.packSize;
    case "quantity":
      return p.quantity ? `${p.quantity.amount} ${p.quantity.unit}` : "";
    case "brand":
      return p.brand ?? "";
    case "line":
      return p.line ?? "";
    case "categories":
      return p.categories.join(" ");
    case "sourceQuote":
      return sourceQuote ?? "";
  }
}

const PRINTED_FIELDS: KnowledgeField[] = ["name", "descriptor", "packSize", "sourceQuote"];

const L = "(?<![\\p{L}\\d])";
const R = "(?![\\p{L}\\d])";

/** First match of a pattern in the raw text (verbatim span) or null. */
function spanOf(text: string, re: RegExp): string | null {
  if (!text) return null;
  const m = re.exec(text);
  return m && m[0].trim() ? m[0].trim() : null;
}

/** All provenance entries (one per printed field) in which the pattern matches. */
function printedProvenance(p: SrcProduct, quote: string | null, re: RegExp, rule: string): Provenance[] {
  const out: Provenance[] = [];
  for (const field of PRINTED_FIELDS) {
    const span = spanOf(fieldText(p, quote, field), re);
    if (span) out.push({ field, span, rule });
  }
  return out;
}

const num = (s: string): number => Number(s.replace(",", "."));
const round6 = (x: number): number => Math.round(x * 1e6) / 1e6;

// ------------------------------------------------------------------ department and category

const DEPT_BY_CATEGORY: Record<string, Department> = {
  "mlecni-izdelki": "food", sir: "food", jogurti: "food", meso: "food", perutnina: "food", "mesni-izdelki": "food", ribe: "food",
  sadje: "food", zelenjava: "food", pekovsko: "food", kruh: "food", testenine: "food", zita: "food", "osnovna-zivila": "food",
  prilogi: "food", zacimbe: "food", omake: "food", namazi: "food", sladko: "food", slascice: "food", sladkarije: "food",
  prigrizki: "food", grickalke: "food", zamrznjeno: "food", kosilo: "food", vecerja: "food", malica: "food", zajtrk: "food",
  voda: "drinks", sokovi: "drinks", kava: "drinks", caj: "drinks", pijace: "drinks",
  pivo: "alcohol", vino: "alcohol", "alkoholne-pijace": "alcohol",
  cistila: "household", gospodinjstvo: "household",
  higiena: "personal_care", nega: "personal_care",
  "hisni-ljubljencki": "pets",
  vrt: "home_garden", dom: "home_garden", kuhinja: "home_garden",
  tekstil: "textile",
  "otroska-hrana": "baby", otroci: "baby",
  drugo: "other",
};
/** Weak buckets only decide the department when no other category does. */
const WEAK_DEPT_CATEGORIES = ["dom", "drugo"];
const BROAD_CATEGORIES = new Set(["dom", "drugo", "kosilo", "vecerja", "malica", "zajtrk", "prigrizki", "sladko", "pijace"]);

function extractDepartment(p: SrcProduct): Attr<Department> {
  const mapped = p.categories.filter((c) => DEPT_BY_CATEGORY[c]);
  const strong = mapped.find((c) => !WEAK_DEPT_CATEGORIES.includes(c));
  const pick = strong ?? WEAK_DEPT_CATEGORIES.map((w) => mapped.find((c) => c === w)).find(Boolean);
  if (!pick) return UNAVAILABLE;
  return { value: DEPT_BY_CATEGORY[pick], provenance: [{ field: "categories", span: pick, rule: strong ? "department.category_table" : "department.weak_category" }] };
}

function extractCategory(p: SrcProduct): Attr<string> {
  const pick = p.categories.find((c) => !BROAD_CATEGORIES.has(c));
  return pick ? { value: pick, provenance: [{ field: "categories", span: pick, rule: "category.first_specific" }] } : UNAVAILABLE;
}

// ------------------------------------------------------------------ tokens, head phrase, sub-type

type Tok = { t: string; start: number; end: number; seg: number };

/** Folded alphanumeric tokens with positions in the raw text and the index of their comma/semicolon segment. */
export function tokenize(raw: string): Tok[] {
  const folded = fold(raw);
  const aligned = folded.length === raw.length;
  const out: Tok[] = [];
  let seg = 0;
  const re = /[a-z0-9]+|[,;()]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(folded))) {
    if (!/[a-z0-9]/.test(m[0])) {
      seg++;
      continue;
    }
    out.push({ t: m[0], start: aligned ? m.index : -1, end: aligned ? m.index + m[0].length : -1, seg });
  }
  return out;
}

const HEAD_STOP = new Set(["z", "s", "v", "iz", "na", "za", "brez", "ali", "in", "ter", "od", "po", "pri", "ob", "do", "k", "ze", "ki", "x"]);
const ING_START = new Set(["z", "s", "v", "iz", "na", "ze"]);
const ING_END = new Set(["brez", "za", "pri", "po", "od", "do", "ob", "k"]);
const ING_SKIP = new Set(["ali", "in", "ter", "ter", "ki", "so", "je", "bazi", "vec", "vrst", "okusov", "okusi"]);
const PACKAGING = new Set(["loncku", "vedru", "plastenki", "plocevinki", "steklenici", "vrecki", "skatli", "kozarcu", "embalazi", "kozarcku", "zavitku", "vrecki"]);

export function headTokensOf(name: string): Tok[] {
  const toks = tokenize(name).filter((t) => t.seg === 0);
  const out: Tok[] = [];
  for (const t of toks) {
    if (HEAD_STOP.has(t.t) || /^\d/.test(t.t)) break;
    out.push(t);
  }
  return out;
}

export function ingredientTokensOf(name: string, descriptor: string | null): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const text of [name, descriptor ?? ""]) {
    let ing = false;
    let seg = 0;
    for (const t of tokenize(text)) {
      if (t.seg !== seg) {
        seg = t.seg;
        ing = false;
      }
      if (ING_START.has(t.t)) {
        ing = true;
        continue;
      }
      if (!ing) continue;
      if (ING_END.has(t.t) || /^\d/.test(t.t)) {
        ing = false;
        continue;
      }
      if (ING_SKIP.has(t.t) || PACKAGING.has(t.t) || t.t.length < 3) continue;
      if (!seen.has(t.t)) {
        seen.add(t.t);
        out.push(t.t);
      }
    }
  }
  return out;
}

/** Generic Slovenian product nouns: [lemma, ...roots]; the default root is the lemma without a final vowel. */
const NOUNS: string[][] = [
  // dairy, eggs
  ["mleko"], ["jogurt"], ["sir", "sir"], ["smetana"], ["maslo", "masl"], ["margarina"], ["skuta"], ["kefir"], ["napitek", "napitk"], ["jajce", "jajc", "jajec"], ["sirota"], ["pudding", "puding"], ["puding"], ["desert"], ["sladoled"],
  ["kajmak"], ["skyr"], ["mozzarella", "mozzarell"], ["parmezan"], ["edamec", "edamc"], ["gavda"], ["kremsir"], ["namaz"], ["vrhnje", "vrhnj"],
  // drinks
  ["sok"], ["voda"], ["pivo"], ["vino"], ["cola"], ["limonada"], ["caj"], ["kava"], ["kakav"], ["radler"], ["energijska", "energijsk"], ["smoothie"], ["shot"], ["sirup"], ["viski"], ["vodka"], ["gin"], ["rum"], ["liker"], ["zganje", "zganj"], ["penina"], ["sampanjec", "sampanjc"], ["brandy"], ["konjak"], ["pijaca", "pijac"], ["nektar"], ["tonik"],
  // sweets, snacks, bakery
  ["cokolada"], ["bonbon"], ["bonboniera"], ["piskot"], ["keks"], ["napolitanka"], ["torta"], ["krof"], ["kruh", "kruh", "kruha"], ["hlebec", "hlebc"], ["strucka", "strucke", "struck"], ["kifeljcek", "kifeljck"], ["kifelj"], ["pecivo", "peciv"], ["burek"], ["pica"], ["pizza"], ["rogljicek", "rogljick"], ["rogljic"], ["zemlja"], ["lizika"], ["guma", "gumi"], ["cips"], ["kokice", "kokic"], ["grisini", "grisin"], ["tortilja"], ["palacinka"], ["vafelj"], ["mafin"], ["rolada"], ["kolac"], ["potica"], ["bar"], ["cokoladica", "cokoladic"], ["bombon"], ["marmelada"], ["med", "med"], ["dzem"], ["nutella"], ["musli"], ["kosmici", "kosmic"], ["zitarice", "zitaric"], ["snack"], ["flips"], ["arasidi", "arasid"], ["orescki", "orescek", "oresck"], ["mandlji", "mandelj", "mandlj"], ["lesniki", "lesnik"], ["pistacije", "pistacij"], ["rozine", "rozin"], ["sezam"], ["krekerji", "kreker"], ["rizevci", "rizevc"],
  // staples, sauces
  ["moka"], ["sladkor"], ["sol", "sol"], ["olje", "olj"], ["kis"], ["kecap"], ["majoneza"], ["gorcica"], ["omaka"], ["zacimba"], ["mesanica"], ["juha"], ["kocka"], ["pasteta"], ["testenine", "testenin"], ["rezanci", "rezanc"], ["spageti", "spagetov"], ["makaroni", "makaron"], ["riz", "riz"], ["kus"], ["polenta"], ["ajvar"], ["pesto"], ["humus"], ["tofu"], ["fizol"], ["koruza"], ["ovseni", "ovsen"], ["pasata"], ["konzerva"], ["juhe"],
  // meat, fish
  ["meso"], ["file"], ["zrezek", "zrezk"], ["stegno", "stegn"], ["krilce", "krilc"], ["perut", "perut"], ["prsa", "prs"], ["rebro", "reb", "rebr"], ["kare"], ["pecenka", "pecenk"], ["piscanec", "piscanc", "piscan"], ["puran", "puran"], ["racka", "rack"], ["salama"], ["sunka", "sunk"], ["klobasa", "klobas"], ["hrenovka", "hrenovk"], ["prsut"], ["slanina"], ["mortadela"], ["pastrama"], ["kebab"], ["gyros"], ["burger"], ["polpeta", "polpet"], ["cevapcici", "cevapcic"], ["plescavica", "plescavic"], ["riba", "rib"], ["losos"], ["tuna"], ["sardela", "sardel"], ["skusa"], ["kozica", "kozic"], ["lignji", "lignj"], ["hobotnica", "hobotnic"], ["okun"], ["orada"], ["brancin"], ["postrv"], ["bakalar"], ["fingers", "fingers"], ["steak"], ["kosi", "kosov"], ["jetra", "jetr"], ["drobovina", "drobovin"], ["parkelj", "parklj"], ["rebrca", "rebrc"], ["kotlet"], ["gobice"],
  // produce
  ["zelenjava"], ["krompir"], ["paradiznik"], ["solata"], ["kumara", "kumar"], ["paprika"], ["cebula"], ["cesen"], ["korenje", "korenj"], ["zelje", "zelj"], ["cvetaca"], ["brokoli"], ["goba", "gob"], ["jabolko", "jabolk"], ["banana"], ["pomaranca", "pomaranc"], ["limona"], ["hruska", "hrusk"], ["grozdje", "grozdj"], ["jagoda"], ["malina"], ["borovnica", "borovnic"], ["marelica", "marelic"], ["breskev", "breskv"], ["kivi"], ["avokado"], ["buca"], ["radic"], ["motovilec", "motovilc"], ["rukola"], ["spinaca", "spinac"], ["bucke", "bucka", "buck"], ["jagode"], ["slive", "sliv"], ["fige", "fig"], ["datlji", "datelj"], ["kostanj"], ["ananas"], ["mango"], ["melona"], ["lubenica", "lubenic"], ["redkvica"], ["por"], ["zelena"], ["bazilika"], ["peteršilj", "petersilj"], ["ingver"], ["kumarice", "kumaric"], ["olive", "oliv"],
  // personal care
  ["sampon"], ["balzam"], ["milo"], ["gel"], ["krema"], ["losjon"], ["dezodorant"], ["pasta"], ["scetka", "scetk"], ["vlozek", "vlozk"], ["plenice", "plenic"], ["robcki", "robcek"], ["brisace", "brisac", "brisalec", "brisalc"], ["papir", "papir"], ["britvica", "britvic"], ["parfum"], ["lak"], ["barva"], ["maska"], ["serum"], ["tonik"], ["vata"], ["tampon"], ["kondom"], ["vodica", "vodic"], ["zobna"],
  // household
  ["detergent"], ["mehcalec", "mehcalc"], ["cistilo", "cistil"], ["praski", "prasek", "prask"], ["kapsula", "kapsul"], ["tableta", "tablet"], ["sveca", "svec"], ["vrecka", "vreck"], ["krpa", "krp"], ["gobica"], ["folija"], ["serviete", "serviet"], ["odstranjevalec", "odstranjevalc"], ["osvezilec", "osvezilc"], ["spirala"], ["baterija", "baterij"], ["zarnica", "zarnic"], ["svetilka", "svetilk"], ["zavesa"], ["kozarec", "kozarc", "kozarcki"], ["krožnik", "kroznik"], ["skodelica", "skodelic"], ["lonec", "lonc"], ["ponev", "ponv"], ["pekac"], ["nož", "noz"], ["noz", "noz", "nozi"], ["set"], ["posoda", "posod"], ["vrc", "vrc"], ["vrcek"], ["steklenica", "steklenic"], ["sesalnik"], ["cvrtnik"], ["mesalnik"], ["tehtnica", "tehtnic"], ["grelnik"], ["zar", "zar"], ["robot"], ["kuhalnik"], ["aparat"], ["toaster", "opekac"], ["likalnik"], ["sušilnik", "susilnik"], ["ventilator"], ["radiator"], ["detektor"], ["lestev", "lestv"], ["racunalnik"], ["telefon"], ["televizor"], ["slusalke", "slusalk"], ["polnilec", "polnilc"], ["kabel"], ["balon"], ["krinka", "krink"], ["kostum"], ["igraca", "igrac"], ["copati", "copat"], ["nogavice", "nogavic"], ["pajkice", "pajkic"], ["hlace", "hlac"], ["majica", "majic"], ["rjuha", "rjuh"], ["preproga", "preprog"], ["odeja"], ["vzglavnik"], ["pernica", "pernic"], ["brisaca"], ["ciklama"], ["sopek", "sopk"], ["cvetlica", "cvetlic"], ["roza"], ["cvet", "cvet"], ["zemlja"], ["gnojilo", "gnojil"], ["seme", "sem"], ["orodje", "orodj"], ["vreca", "vrec"], ["skatla", "skatl"], ["koš", "kos"],
  // pets and baby
  ["hrana"], ["priboljsek", "priboljsk"], ["pesek", "pesk"], ["ogrlica", "ogrlic"],
];
const NOUN_SUFFIXES = ["", "a", "e", "i", "o", "u", "om", "em", "ov", "ev", "ih", "im", "ami", "ima", "ah", "ja", "je", "ju", "ji", "jo", "ovi", "evi", "mi", "ma", "ega", "emu", "jem", "ove", "eve"];

let lemmaMap: Map<string, string> | null = null;
function lemmaTable(): Map<string, string> {
  if (lemmaMap) return lemmaMap;
  const map = new Map<string, string>();
  for (const [lemmaRaw, ...extra] of NOUNS) {
    const lemma = fold(lemmaRaw);
    const defaultRoot = /[aeo]$/.test(lemma) && lemma.length > 3 ? lemma.slice(0, -1) : lemma;
    const roots = new Set([defaultRoot, ...extra.map(fold)]);
    for (const root of roots) for (const suf of NOUN_SUFFIXES) if (!map.has(root + suf)) map.set(root + suf, lemma);
  }
  lemmaMap = map;
  return map;
}

const ADJ_SUFFIX = /(ni|na|no|ne|ski|ska|sko|ske|ji|ja|je|ova|ovo|ove|eva|evo|ina|ino|ine|ega|nih|ih|im)$/;
const NOT_NOUN = new Set(["original", "classic", "zero", "light", "bio", "premium", "extra", "ekstra", "mini", "maxi", "mega", "xxl", "xl", "set", "spar", "despar", "interspar", "novo", "ik", "eu"]);

function extractSubType(p: SrcProduct): { subType: Attr<string>; headTokens: string[] } {
  const head = headTokensOf(p.name);
  const headTokens = head.map((h) => h.t);
  if (head.length === 0) return { subType: UNAVAILABLE, headTokens };
  const spanFor = (h: Tok): string => (h.start >= 0 ? p.name.slice(h.start, h.end) : p.name);
  const table = lemmaTable();
  for (const h of head) {
    const lemma = table.get(h.t);
    if (lemma && h.t.length >= 2) return { subType: { value: lemma, provenance: [{ field: "name", span: spanFor(h), rule: "subtype.lexicon" }] }, headTokens };
  }
  const brandTokens = new Set(fold(p.brand ?? "").split(/[^a-z0-9]+/).filter(Boolean));
  const cands = head.filter((h) => !/\d/.test(h.t) && h.t.length >= 3 && !NOT_NOUN.has(h.t) && !ADJ_SUFFIX.test(h.t) && !brandTokens.has(h.t));
  const pick = cands[cands.length - 1];
  if (!pick) return { subType: UNAVAILABLE, headTokens };
  return { subType: { value: pick.t, provenance: [{ field: "name", span: spanFor(pick), rule: "subtype.last_noun" }] }, headTokens };
}

// ------------------------------------------------------------------ variants and diet

const VARIANT_RULES: [string, RegExp][] = [
  ["zero", new RegExp(`${L}zero${R}`, "iu")],
  ["light", new RegExp(`${L}light${R}`, "iu")],
  ["brez_laktoze", new RegExp(`${L}(?:brez\\s+laktoze|lactose[\\s-]free|brezlaktozn\\p{L}*)`, "iu")],
  ["brez_glutena", new RegExp(`${L}(?:brez\\s+glutena|gluten[\\s-]free|brezglutensk\\p{L}*)`, "iu")],
  ["brez_sladkorja", new RegExp(`${L}(?:brez\\s+(?:dodanega\\s+|dodanih\\s+)?sladkorj\\p{L}*|sugar[\\s-]free)`, "iu")],
  ["brez_konzervansov", new RegExp(`${L}brez\\s+konzervans\\p{L}*`, "iu")],
  ["bio", new RegExp(`${L}(?:bio|ekolo[sš]k\\p{L}*)${R}`, "iu")],
  ["vegan", new RegExp(`${L}vegan\\p{L}*`, "iu")],
  ["integralni", new RegExp(`${L}integral\\p{L}*`, "iu")],
  ["polnozrnati", new RegExp(`${L}polnozrn\\p{L}*`, "iu")],
  ["brezalkoholno", new RegExp(`${L}(?:brezalkohol\\p{L}*|0(?:,0)?\\s*%\\s*alk\\p{L}*|alcohol[\\s-]free)`, "iu")],
  ["decaf", new RegExp(`${L}(?:decaf\\p{L}*|brez\\s+kofeina)`, "iu")],
  ["classic", new RegExp(`${L}(?:classic|klasi[cč]n\\p{L}*)${R}`, "iu")],
  ["original", new RegExp(`${L}original\\p{L}*`, "iu")],
];

const DIET_RULES: [DietFlag, string][] = [
  ["vegan", "vegan"],
  ["vegetarian", "vegetarian"],
  ["lactose_free", "brez_laktoze"],
  ["gluten_free", "brez_glutena"],
  ["sugar_free", "brez_sladkorja"],
  ["bio", "bio"],
  ["alcohol_free", "brezalkoholno"],
];
const VEGETARIAN_RE = new RegExp(`${L}vegetarijan\\p{L}*`, "iu");

function extractVariants(p: SrcProduct, quote: string | null): Known<string[]> {
  const value: string[] = [];
  const provenance: Provenance[] = [];
  for (const [id, re] of VARIANT_RULES) {
    const prov = printedProvenance(p, quote, re, `variant.${id}`);
    if (prov.length) {
      value.push(id);
      provenance.push(...prov);
    }
  }
  return { value, provenance };
}

function extractDiet(p: SrcProduct, quote: string | null): Partial<Record<DietFlag, Known<true>>> {
  const out: Partial<Record<DietFlag, Known<true>>> = {};
  for (const [flag, variantId] of DIET_RULES) {
    const re = flag === "vegetarian" ? VEGETARIAN_RE : VARIANT_RULES.find(([id]) => id === variantId)![1];
    const prov = printedProvenance(p, quote, re, `diet.${variantId}`);
    if (prov.length) out[flag] = { value: true, provenance: prov };
  }
  return out;
}

// ------------------------------------------------------------------ fat and alcohol percent

const NUM = "\\d+(?:[.,]\\d+)?";
const FAT_RE = new RegExp(`(?<![\\d,.])(${NUM})\\s*%\\s*(?:m\\.\\s*m\\.|mle[cč]ne\\s+ma[sš][cč]ob\\p{L}*|ma[sš][cč]ob\\p{L}*|masti${R})`, "giu");
const ALC_RES = [
  new RegExp(`(?<![\\d,.])(${NUM})\\s*%\\s*(?:vol|alk\\p{L}*)${R}\\.?`, "giu"),
  new RegExp(`(?<![\\d,.])(${NUM})\\s*vol\\.?\\s*%`, "giu"),
];

/** First printed field with a match decides; several distinct values in that field are ambiguous → unavailable. */
function extractPercent(p: SrcProduct, quote: string | null, res: RegExp[], rule: string, fields: KnowledgeField[], max = 100): Attr<number> {
  for (const field of fields) {
    const text = fieldText(p, quote, field);
    const found: { v: number; span: string }[] = [];
    for (const re of res) {
      re.lastIndex = 0;
      for (const m of text.matchAll(re)) found.push({ v: num(m[1]), span: m[0].trim() });
    }
    if (!found.length) continue;
    const values = new Set(found.map((f) => f.v));
    if (values.size > 1) return UNAVAILABLE;
    const v = found[0].v;
    if (v < 0 || v > max) return UNAVAILABLE;
    return { value: v, provenance: [{ field, span: found[0].span, rule }] };
  }
  return UNAVAILABLE;
}

// ------------------------------------------------------------------ pack parsing

type Dim = "mass" | "vol" | "pcs";
type Measure = { start: number; end: number; dim: Dim; count: number; amount: number; range: boolean; mult: boolean };

const UNIT_BASE: Record<string, { dim: Dim; base: number }> = {
  g: { dim: "mass", base: 1 }, kg: { dim: "mass", base: 1000 },
  ml: { dim: "vol", base: 1 }, cl: { dim: "vol", base: 10 }, dl: { dim: "vol", base: 100 }, l: { dim: "vol", base: 1000 },
};
const PCS_WORDS = "kosov|kosa|kosi|kos|pari|par|setov|set|komplet|porcij[ae]|porcija|šopek";
const UNIT = `(?:kg|ml|cl|dl|g|l|${PCS_WORDS})${R}`;
const PNUM = `(?<![\\d,.])${NUM}`;

function unitInfo(u: string): { dim: Dim; base: number } {
  return UNIT_BASE[u.toLowerCase()] ?? { dim: "pcs", base: 1 };
}

export function parseMeasures(text: string): { measures: Measure[]; ok: boolean } {
  let work = text;
  const measures: Measure[] = [];
  const consume = (m: RegExpExecArray) => {
    work = work.slice(0, m.index) + "#".repeat(m[0].length) + work.slice(m.index + m[0].length);
  };
  const run = (re: RegExp, fn: (m: RegExpExecArray) => void) => {
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(work))) {
      fn(m);
      consume(m);
      re.lastIndex = 0;
    }
  };
  const mk = (start: number, end: number, n: string, u: string, count: number, range: boolean, mult: boolean): Measure => {
    const { dim, base } = unitInfo(u);
    return { start, end, dim, count, amount: round6(num(n) * base), range, mult };
  };
  const pair = (m: RegExpExecArray, n1: string, u1: string | undefined, n2: string, u2: string) => {
    measures.push(mk(m.index, m.index + m[0].length, n1, u1 || u2, 1, true, false));
    measures.push(mk(m.index, m.index + m[0].length, n2, u2, 1, true, false));
  };
  run(new RegExp(`${L}od\\s+(${NUM})\\s*(${UNIT})?\\s*do\\s+(${NUM})\\s*(${UNIT})`, "giu"), (m) => pair(m, m[1], m[2], m[3], m[4]));
  run(new RegExp(`(${PNUM})\\s*(${UNIT})?\\s*[–-]\\s*(${NUM})\\s*(${UNIT})`, "giu"), (m) => pair(m, m[1], m[2], m[3], m[4]));
  run(new RegExp(`(${PNUM})\\s+ali\\s+(${NUM})\\s*(${UNIT})`, "giu"), (m) => pair(m, m[1], undefined, m[2], m[3]));
  run(new RegExp(`(?<![\\d,.])(\\d+)\\s*[×x]\\s*(${NUM})\\s*(${UNIT})`, "giu"), (m) => {
    const me = mk(m.index, m.index + m[0].length, m[2], m[3], Number(m[1]), false, true);
    measures.push(me);
  });
  run(new RegExp(`(${PNUM})\\s*(${UNIT})`, "giu"), (m) => measures.push(mk(m.index, m.index + m[0].length, m[1], m[2], 1, false, false)));
  run(/(?<![\d,.])(\d+)\/1(?![\d/])/g, (m) => measures.push({ start: m.index, end: m.index + m[0].length, dim: "pcs", count: 1, amount: Number(m[1]), range: false, mult: false }));
  measures.sort((a, b) => a.start - b.start);
  // every "ali" alternative part must carry a measure, else the printed text mixes unknown units
  const ali = [...text.matchAll(/\s+ali\s+/gi)].map((m) => ({ s: m.index!, e: m.index! + m[0].length }));
  const bounds = [0, ...ali.flatMap((a) => [a.s, a.e]), text.length];
  let ok = true;
  for (let i = 0; i + 1 < bounds.length; i += 2) {
    const lo = bounds[i];
    const hi = bounds[i + 1];
    if (!measures.some((m) => m.start >= lo && m.start < hi)) ok = false;
  }
  return { measures, ok };
}

function totalOf(m: Measure): number {
  return round6(m.dim === "pcs" ? m.amount * m.count : m.amount * m.count);
}

function pcsAsUnit(m: Measure): { unit: "kos"; unitAmount: number; count: number } {
  // "10/1" → 10 pieces; "10 kosov" → count 10 (amount holds the number for pcs measures)
  return { unit: "kos", unitAmount: 1, count: m.dim === "pcs" ? m.amount * m.count : m.count };
}

export function packFromText(packSize: string): { info: PackInfo; spans: string[]; rule: string } | null {
  const { measures, ok } = parseMeasures(packSize);
  if (!measures.length || !ok) return null;
  const spans = (ms: Measure[]) => ms.map((m) => packSize.slice(m.start, m.end).trim()).filter((s, i, a) => a.indexOf(s) === i);
  const approxWord = /(?<![\p{L}])(?:cca|okoli)(?![\p{L}])/iu.test(packSize);
  const phys = measures.filter((m) => m.dim !== "pcs");
  const pcs = measures.filter((m) => m.dim === "pcs");
  const dims = new Set(phys.map((m) => m.dim));
  if (dims.size > 1) return null;
  const build = (first: Measure, all: Measure[], rule: string, used: Measure[]) => {
    const totals = all.map(totalOf);
    const distinct = [...new Set(totals)];
    const range: [number, number] | null = distinct.length > 1 ? [Math.min(...distinct), Math.max(...distinct)] : null;
    const approx = approxWord || distinct.length > 1;
    return { first, approx, range, rule, used };
  };
  if (phys.length) {
    const first = phys[0];
    const unit: "g" | "ml" = first.dim === "mass" ? "g" : "ml";
    if (phys.length === 1 && !first.mult && pcs.length === 1) {
      // "5 kosov, 215 g" / "372 g, 6/1": mass or volume of the whole pack plus a piece count
      const cnt = pcs[0].amount * pcs[0].count;
      const total = totalOf(first);
      const info: PackInfo = { unitAmount: round6(total / cnt), unit, count: cnt, total, approx: approxWord, range: null };
      return { info, spans: spans([...phys, ...pcs]), rule: "pack.mixed" };
    }
    if (pcs.length > 1) return null;
    const b = build(first, phys, first.mult ? "pack.multiply" : phys.length > 1 ? (first.range ? "pack.range" : "pack.alternatives") : "pack.single", phys);
    const info: PackInfo = { unitAmount: first.amount, unit, count: first.count, total: totalOf(first), approx: b.approx, range: b.range };
    return { info, spans: spans(phys), rule: b.rule };
  }
  const first = pcs[0];
  const u = pcsAsUnit(first);
  const b = build(first, pcs, first.range ? "pack.range" : pcs.length > 1 ? "pack.alternatives" : "pack.pieces", pcs);
  const info: PackInfo = { ...u, total: u.count, approx: b.approx, range: b.range };
  return { info, spans: spans(pcs), rule: b.rule };
}

function packFromQuantity(q: NonNullable<SrcProduct["quantity"]>): PackInfo | null {
  const u = q.unit.toLowerCase();
  if (u === "kos") return { unitAmount: 1, unit: "kos", count: q.amount, total: q.amount, approx: false, range: null };
  const base = UNIT_BASE[u];
  if (!base || base.dim === "pcs") return null;
  const total = round6(q.amount * base.base);
  return { unitAmount: total, unit: base.dim === "mass" ? "g" : "ml", count: 1, total, approx: false, range: null };
}

function extractPack(p: SrcProduct): { pack: Attr<PackInfo>; multipack: Attr<boolean>; basis: Attr<"kg" | "l" | "kos"> } {
  let info: PackInfo | null = null;
  let provenance: Provenance[] = [];
  const parsed = packFromText(p.packSize);
  if (parsed) {
    info = parsed.info;
    provenance = parsed.spans.map((span) => ({ field: "packSize" as const, span, rule: parsed.rule }));
  } else if (p.quantity) {
    info = packFromQuantity(p.quantity);
    if (info) provenance = [{ field: "quantity", span: `${p.quantity.amount} ${p.quantity.unit}`, rule: "pack.quantity" }];
  }
  if (!info) return { pack: UNAVAILABLE, multipack: UNAVAILABLE, basis: UNAVAILABLE };
  const basis = info.unit === "g" ? "kg" : info.unit === "ml" ? "l" : "kos";
  return {
    pack: { value: info, provenance },
    multipack: { value: info.count > 1, provenance: provenance.map((x) => ({ ...x, rule: "multipack.count" })) },
    basis: { value: basis, provenance: provenance.map((x) => ({ ...x, rule: "unitprice.basis" })) },
  };
}

// ------------------------------------------------------------------ one product

const stringAttr = (p: SrcProduct, field: "brand" | "line"): Attr<string> => {
  const v = p[field];
  return v && v.trim() ? { value: v, provenance: [{ field, span: v, rule: `${field}.printed` }] } : UNAVAILABLE;
};

export function extractProduct(p: SrcProduct, sourceQuote: string | null): ProductKnowledge {
  const { subType, headTokens } = extractSubType(p);
  const { pack, multipack, basis } = extractPack(p);
  const textFields: KnowledgeField[] = ["name", "descriptor", "sourceQuote"];
  return {
    productId: p.id,
    identityKey: p.identityKey,
    department: extractDepartment(p),
    category: extractCategory(p),
    subType,
    headTokens,
    ingredientTokens: ingredientTokensOf(p.name, p.descriptor),
    brand: stringAttr(p, "brand"),
    line: stringAttr(p, "line"),
    variants: extractVariants(p, sourceQuote),
    fatPercent: extractPercent(p, sourceQuote, [FAT_RE], "fat.mm", textFields),
    alcoholPercent: extractPercent(p, sourceQuote, ALC_RES, "alcohol.vol", textFields, 100),
    pack,
    multipack,
    unitPriceBasis: basis,
    diet: extractDiet(p, sourceQuote),
  };
}

// ------------------------------------------------------------------ whole file

export function computeStats(products: Record<string, ProductKnowledge>): KnowledgeStats {
  const list = Object.values(products);
  const has = (a: unknown) => a !== UNAVAILABLE;
  const coverage: Record<string, number> = {
    department: list.filter((k) => has(k.department)).length,
    category: list.filter((k) => has(k.category)).length,
    subType: list.filter((k) => has(k.subType)).length,
    headTokens: list.filter((k) => k.headTokens.length > 0).length,
    ingredientTokens: list.filter((k) => k.ingredientTokens.length > 0).length,
    brand: list.filter((k) => has(k.brand)).length,
    line: list.filter((k) => has(k.line)).length,
    variants: list.filter((k) => k.variants.value.length > 0).length,
    fatPercent: list.filter((k) => has(k.fatPercent)).length,
    alcoholPercent: list.filter((k) => has(k.alcoholPercent)).length,
    pack: list.filter((k) => has(k.pack)).length,
    multipack: list.filter((k) => has(k.multipack)).length,
    unitPriceBasis: list.filter((k) => has(k.unitPriceBasis)).length,
    diet: list.filter((k) => Object.keys(k.diet).length > 0).length,
  };
  return { products: list.length, coverage };
}

/**
 * Every product of BOTH datasets gets an entry (S7 gate: knowledge coverage 100 % of live + historical ids).
 * Source quotes come from the dataset's own sources file; `historicalSources` falls back to `sources`.
 */
export function buildKnowledge(catalog: SrcData, historical: SrcData, sources: SrcSources, historicalSources: SrcSources = sources): KnowledgeFile {
  const products: Record<string, ProductKnowledge> = {};
  for (const [data, src] of [[catalog, sources], [historical, historicalSources]] as const) {
    const offerByProduct = new Map<string, string>();
    for (const o of data.offers) if (!offerByProduct.has(o.productId)) offerByProduct.set(o.productId, o.id);
    for (const p of data.products) {
      const offerId = offerByProduct.get(p.id);
      const quote = (offerId && src.offers[offerId]?.sourceQuote) || null;
      products[p.id] = extractProduct(p, quote);
    }
  }
  const sorted: Record<string, ProductKnowledge> = {};
  for (const id of Object.keys(products).sort()) sorted[id] = products[id];
  return {
    version: 1,
    generatedFrom: { catalog: "src/data/catalog.json", historical: "src/data/historical.json" },
    stats: computeStats(sorted),
    products: sorted,
  };
}

export function serializeKnowledge(file: KnowledgeFile): string {
  return JSON.stringify(file, null, 2) + "\n";
}

function main(): void {
  const dir = path.join(process.cwd(), "src", "data");
  const read = (f: string) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
  const hist = fs.existsSync(path.join(dir, "historical-sources.json")) ? read("historical-sources.json") : undefined;
  const file = buildKnowledge(read("catalog.json"), read("historical.json"), read("catalog-sources.json"), hist);
  fs.writeFileSync(path.join(dir, "product-knowledge.json"), serializeKnowledge(file));
  console.log(`products: ${file.stats.products}`);
  for (const [k, v] of Object.entries(file.stats.coverage)) console.log(`  ${k.padEnd(18)} ${v}/${file.stats.products}`);
}

if (process.argv[1] && /build-knowledge\.[tj]s$/.test(process.argv[1].replace(/\\/g, "/"))) main();
