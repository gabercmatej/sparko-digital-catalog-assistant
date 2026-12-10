/**
 * Search V2 text normalization: diacritic folding, tokenization, light Slovenian stemming, edit distance,
 * stopwords and the small synonym / category lexicons. Pure and deterministic.
 */

/** Lowercase + strip diacritics (č→c, š→s, ž→z, ć→c, đ→d), hyphens and slashes become spaces. */
export function fold(text: string): string {
  return text
    .toLowerCase()
    .replace(/đ/g, "d")
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/[-–—/_]+/g, " ");
}

/** Alphanumeric tokens of already folded text. */
export function wordTokens(folded: string): string[] {
  return folded.split(/[^a-z0-9]+/).filter(Boolean);
}

// Longest first; the stem keeps at least 3 characters.
const SUFFIXES = ["ega", "emu", "ima", "ami", "ih", "im", "om", "em", "ov", "ev", "ja", "je", "ji", "jo", "a", "e", "i", "o", "u"];

/** Lemma-like stem of one folded word (numbers are returned unchanged). */
export function stem(word: string): string {
  if (/^\d/.test(word)) return word;
  for (const s of SUFFIXES) {
    if (word.length - s.length >= 3 && word.endsWith(s)) return word.slice(0, -s.length);
  }
  return word;
}

/** Bounded edit distance (optimal string alignment: an adjacent swap counts as one edit). Returns max + 1 as soon as it exceeds max. */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length];
}

/** Filler words of shopping questions (folded). Never product words. */
export const STOPWORDS = new Set([
  "a", "ali", "bo", "bi", "bodo", "da", "do", "ce", "h", "k", "s", "z", "v", "o", "na", "po", "pri", "iz", "od", "za", "in", "ter",
  "pa", "se", "ne", "ni", "je", "so", "sem", "si", "smo", "ste", "kaj", "kje", "kdaj", "koliko", "kako", "kateri", "katera",
  "katero", "katere", "kateremu", "imate", "imas", "ima", "imajo", "mi", "me", "ti", "te", "ta", "to", "tega", "teh", "tisto",
  "kot", "tudi", "samo", "le", "malo", "nekaj", "kaksen", "kaksna", "kaksno", "kaksne", "rad", "rada", "radi", "zelim",
  "hocem", "iscem", "rabim", "potrebujem", "prosim", "lahko", "mogoce", "nek", "neka", "neko", "nekaj", "kak", "kaka",
  "kupiti", "kupim", "kupil", "kupila", "cena", "cene", "ceno", "stane", "stanejo", "akcija", "akciji", "akcije", "akcijo",
  "popust", "popusta", "ponudba", "ponudbi", "ponudbe", "katalog", "katalogu", "kataloga", "danes", "zdaj", "sedaj",
  "trenutno", "ta", "teden", "tedna", "tednu", "vse", "vsi", "vsa", "dober", "dobra", "dobro", "kaj", "neki", "nekaj",
  "obstaja", "obstajajo", "dobim", "dobi", "najdem", "najdi", "pokazi", "povej", "daj", "mal", "zame", "nam", "meni",
  "the", "and", "of", "with", "kos", "kosov",
  // request framing ("ideje za kosilo", "predlogi za večerjo", "kaj priporočaš")
  "ideja", "ideje", "idejo", "idej", "predlog", "predlogi", "predloge", "predlagaj", "nasvet", "priporoci", "priporocis",
  "priporocate", "priporocilo", "nekaj", "kaksnega", "kaksno", "neki", "nekej",
  // colloquial / dialect fillers ("kej za cuka", "tud čips", "mau pivca", "en sokec")
  "kej", "kva", "tud", "tut", "mau", "en", "ena", "eno", "enga", "eden", "enkrat", "se", "spet",
  // list framing ("Delam seznam. Pokaži kave v akciji."): no product word
  "delam", "delamo", "pripravljam", "seznam", "seznama", "seznamu",
]);

/**
 * English product nouns (tourists, expats) → the Slovenian kind word the catalog prints. Looked up by the exact typed
 * word only, never by stem ("milka" stems to "milk" but is a brand), and only in a query whose words are all English
 * nouns of this map: a literal catalog word next to it ("fish fingers", "barcaffe coffee") keeps the literal reading.
 */
export const ENGLISH_NOUNS: Record<string, string[]> = {
  wine: ["vino"], wines: ["vino"], beer: ["pivo"], beers: ["pivo"], milk: ["mleko"], cheese: ["sir"], cheeses: ["sir"],
  bread: ["kruh"], butter: ["maslo"], egg: ["jajce"], eggs: ["jajce"], meat: ["meso"], chicken: ["piscanec"],
  fish: ["riba"], rice: ["riz"], sugar: ["sladkor"], salt: ["sol"], flour: ["moka"], oil: ["olje"], honey: ["med"],
  water: ["voda"], juice: ["sok"], coffee: ["kava"], tea: ["caj"], chocolate: ["cokolada"], chips: ["cips"], crisps: ["cips"],
  yogurt: ["jogurt"], yoghurt: ["jogurt"], apple: ["jabolko"], apples: ["jabolko"], potato: ["krompir"], potatoes: ["krompir"],
  tomato: ["paradiznik"], tomatoes: ["paradiznik"], onion: ["cebula"], garlic: ["cesen"], soap: ["milo"], sausage: ["klobasa"],
  sausages: ["klobasa"], ham: ["sunka"], cookies: ["keks"], biscuits: ["keks"], vegetables: ["zelenjava"], fruit: ["sadje"],
};

/** Folded word → equivalent folded words (both directions listed explicitly). */
export const SYNONYMS: Record<string, string[]> = {
  kola: ["cola"],
  cola: ["kola"],
  coke: ["cola"],
  jogurti: ["jogurt"],
  pir: ["pivo"],
  piscanec: ["piscancji"],
  piscancji: ["piscanec"],
  krompir: ["krompirjev"],
  cokolada: ["cokoladni", "cokoladna"],
  ketchup: ["kecap"],
  kecap: ["ketchup"],
  wc: ["toaletni"],
  // spoken / phonetic spellings of brand words (the brand lexicon still matches the printed spelling)
  kokakola: ["coca", "cola"],
  cocacola: ["coca", "cola"],
  koka: ["coca"],
  pepsikola: ["pepsi", "cola"],
  // derivational pairs a suffix stemmer cannot join: "pralni prašek" is a product for "pranje perila"
  pralni: ["pranje"],
  pralna: ["pranje"],
  pralno: ["pranje"],
  detergent: ["pranje"],
  // product-type words with spelling variants (dictionary words: never typo-matched to something else)
  svece: ["sveca", "svecka", "svecke", "nagrobna", "nagrobne"],
  sveca: ["svece", "svecka", "svecke"],
  cvetje: ["cvetlice", "krizantema", "sopek"],
  // colloquial / dialect words for product kinds (keys are folded words or stems; diminutives are handled by
  // diminutiveBases, so "kužek" / "kužka" reach "kuz" and "pivce" reaches "piv" without a list entry)
  cuk: ["pes", "pse", "psi", "pasja", "pasje"],
  kuz: ["pes", "pse", "psi", "pasja", "pasje"],
  kuza: ["pes", "pse", "psi", "pasja", "pasje"],
  pesjan: ["pes", "pse", "psi", "pasja", "pasje"],
  pesek: ["pes", "pse", "psi", "pasja", "pasje"],
  psicek: ["pes", "pse", "psi", "pasja", "pasje"],
  muc: ["macka", "macke", "macja", "macje"],
  mucka: ["macka", "macke", "macja", "macje"],
  mackon: ["macka", "macke", "macja", "macje"],
  macek: ["macka", "macke", "macja", "macje"],
  kofe: ["kava"],
  kafe: ["kava"],
  kafa: ["kava"],
  kafi: ["kava"],
  // "pašta" (folded "pasta") is the colloquial word for pasta; "zobna pasta" still matches literally
  pasta: ["testenine"],
  pasto: ["testenine"],
  paradajz: ["paradiznik"],
  paradajzi: ["paradiznik"],
  cunje: ["krpa", "krpe"],
  cunja: ["krpa", "krpe"],
  cunjo: ["krpa", "krpe"],
  krpe: ["krpa"],
  krpo: ["krpa"],
  zmehcalec: ["mehcalec"],
  zmehcalca: ["mehcalec"],
  toaletc: ["toaletni"],
  sekret: ["toaletni"],
  toalet: ["toaletni"],
  // "jogi" is the spoken short form of "jogurt" (also the Rubin "Jogi" bedding line: the parser marks it ambiguous)
  jogi: ["jogurt"],
  jogij: ["jogurt"],
  jogic: ["jogurt"],
  // "šlag" (whipped cream) is bought as sladka smetana
  slag: ["smetana"],
  // phonetic spellings of foreign product words
  mocarela: ["mozzarella"],
  mocarele: ["mozzarella"],
  mocarelo: ["mozzarella"],
  pica: ["pizza"],
  pice: ["pizza"],
  pico: ["pizza"],
  // "keksi" is the everyday word for "piškoti"; the Italian "vegetariana" is printed for vegetarian pizza
  piskot: ["keks"],
  keks: ["piskot"],
  vegetarijansk: ["vegetarian"],
  // "kokice" is the everyday word for popcorn, sold as "pokovka"
  kokice: ["pokovka"],
  kokic: ["pokovka"],
};

/**
 * Diminutive / hypocoristic bases of a stem ("kuzek" → "kuz", "sokec" → "sok", "pivc" → "piv", "jajck" → "jajc",
 * "sunkic" → "sunk", "krompircek" → "krompir"). Bases are at least 3 letters. Candidates only: a base that names no
 * product simply matches nothing.
 */
export function diminutiveBases(s: string): string[] {
  const out: string[] = [];
  for (const suf of ["cek", "ek", "ec", "ic", "ck", "k", "c"]) {
    if (s.length - suf.length >= 3 && s.endsWith(suf)) out.push(s.slice(0, -suf.length));
  }
  return [...new Set(out)].filter((b) => b !== s);
}

/**
 * A stem and the base under its masculine diminutive -(e)k ("rogljick" / "rogljicek" → "rogljic"): forms that share
 * one of these name the same kind ("rogljič" ~ "rogljički" ~ "rogljiček"). Only -k / -ek: "-ica" / "-ec" also form
 * other words from the same base ("pečenica" is no "pečenka"). Bases under 4 letters (under 5 for a bare -k) are
 * not used ("vodk" is no diminutive of "vod", "sladk" not of "slad").
 */
export function diminutiveForms(s: string): string[] {
  const out = [s];
  if (s.endsWith("ek") && s.length - 2 >= 4) out.push(s.slice(0, -2));
  else if (s.endsWith("k") && s.length - 1 >= 5) out.push(s.slice(0, -1));
  return out;
}

/** Whether two stems are the same word or diminutive forms of one ({@link diminutiveForms}). */
export function sameDiminutive(a: string, b: string): boolean {
  if (a === b) return true;
  const fa = diminutiveForms(a);
  return diminutiveForms(b).some((f) => fa.includes(f));
}

/**
 * Folded word forms that are adjectives modifying the next word: possessive / relational -ov/-ev/-in, -nski/-jski/-čki,
 * -čni/-sni, and -ji/-ja after a consonant other than l/n/c ("ribja", "kozji"; never "olje", "višnje").
 */
export const ADJECTIVE_FORM = /(?:ov|ev)[aoie]?$|(?:[nj]sk|ck|cn|sn|ln)[aoie]$|[bdfgkmprstvz]j[aeio]$/;

/**
 * A genitive adjective after "brez" that leaves the negation open for the next word ("brez dodanega sladkorja",
 * "brez umetnih barvil", "brez dodane soli"): the whole noun phrase after "brez" is what the product lacks.
 */
export const NEGATED_ADJECTIVE = /(?:ega|ih|ne)$/;

/** Idioms (folded, whole-word) rewritten before tokenising: "kaj za pod zob" asks for snacks, not toothpaste. */
export const IDIOMS: [RegExp, string][] = [
  [/\bza pod zob\b/g, " prigrizki "],
  [/\bpod zob\b/g, " prigrizki "],
  // "sir / salama / šunka za na kruh" = sliced, for sandwiches; a bare "za na kruh" asks for spreads, not bread
  [/\b(sir\w*|salam\w*|sunk\w*|prsut\w*|pastet\w*)\s+za\s+na\s+kruh\b/g, " $1 rezine "],
  [/\bza\s+na\s+kruh\b/g, " namaz "],
  // pack words: "six pack", "šestpak", "6-pack" are a pack count
  [/\b(?:six\s*pack|sest\s*pak\w*|sest\s*pack)\b/g, " 6 x "],
  [/\b(\d+)\s*pack\b/g, " $1 x "],
  // English appliance name: "air fryer" is sold as "zračni cvrtnik"
  [/\bair\s*fryer\w*\b/g, " zracni cvrtnik "],
  // "mineralka" is the everyday word for mineral water, sold as "mineralna voda"
  [/\bmineralk[aeiou]?\b/g, " mineralna voda "],
  // A free-from adjective is "brez" + its noun: "brezglutenska" = brez glutena, "brezlaktozni" = brez + laktoza.
  // "brezalkoholno" stays one word: it is a variant of its own (alcohol-free beer is printed that way).
  [/\bbrez(?!alkohol)([a-z]{3,}?)(?:sk|n)[aeiou]?\b/g, " brez $1 "],
  // "žgane pijače" (spirits) are printed as "alkoholna pijača"; a bare "pijače" would match every drink
  [/\bzgan\w*\s+pijac\w*\b/g, " alkoholna pijaca "],
];

/**
 * Occasion / meal words → the product words they stand for. Keyed by folded word or its stem; the original word
 * still matches literally too. "grob" is the All Saints' grave visit: candles, grave arrangements, flowers.
 */
export const OCCASIONS: Record<string, string[]> = {
  grob: ["nagrobni", "nagrobna", "nagrobne", "svece", "sveca", "svecka", "cvetje", "krizantema", "krizanteme", "aranzma", "venec", "vencek"],
  grobov: ["nagrobni", "nagrobna", "nagrobne", "svece", "sveca", "svecka", "cvetje", "krizantema", "krizanteme", "aranzma", "venec", "vencek"],
  piknik: ["zar", "cevapcici", "pleskavice", "nabodala", "pecenice", "oglje", "raznjici", "klobase"],
  zar: ["cevapcici", "pleskavice", "nabodala", "pecenice", "oglje", "raznjici"],
  zajtrk: ["kosmici", "musli", "marmelada", "granola"],
};

/**
 * Variant words: when a query asks for one and a product lacks it, the product is a different variant (Cola vs
 * Cola Zero), so it ranks below every product that has the variant, whatever the brand. Stems of folded words.
 */
export const VARIANT_STEMS = new Set(["zero", "zer", "light", "lajt", "bio", "eko", "laktoz", "vegan", "vegansk", "decaf", "brezalkoholn", "integraln", "polnozrnat"]);

/** Stem of a folded category word → category slug of the data. */
export const CATEGORY_WORDS: Record<string, string> = {
  sir: "sir",
  piv: "pivo",
  sad: "sadje",
  sadj: "sadje",
  zelenjav: "zelenjava",
  mes: "meso",
  perutnin: "perutnina",
  rib: "ribe",
  kruh: "kruh",
  pecivo: "pekovsko",
  vin: "vino",
  kav: "kava",
  caj: "caj",
  sok: "sokovi",
  sokov: "sokovi",
  vod: "voda",
  pijac: "pijace",
  jogurt: "jogurti",
  sladkarij: "sladkarije",
  slascic: "slascice",
  grickalk: "grickalke",
  prigrizk: "prigrizki",
  testenin: "testenine",
  zacimb: "zacimbe",
  omak: "omake",
  namaz: "namazi",
  cistil: "cistila",
  higien: "higiena",
  kozmetik: "nega",
  zamrznjen: "zamrznjeno",
  mlecn: "mlecni-izdelki",
  zit: "zita",
  alkohol: "alkoholne-pijace",
  zajtrk: "zajtrk",
  // broad meal / taste buckets of the catalog taxonomy
  sladk: "sladko",
  kosil: "kosilo",
  vecerj: "vecerja",
  malic: "malica",
  piti: "pijace",
  pitje: "pijace",
  sladkari: "sladkarije",
  slan: "grickalke",
  otrok: "otroci",
  otroc: "otroci",
  otrosk: "otroci",
};

/**
 * Broad intent words (taste / audience / snack buckets) → every category slug they stand for. A term with these
 * matches all of them as a category word, and its literal name matches are capped (INTENT_LITERAL_CAP in the
 * ranker), so "sladkega" lists sweets, not "sladka smetana" or "sladkor".
 */
export const INTENT_CATEGORIES: Record<string, string[]> = {
  sladk: ["sladko", "sladkarije", "slascice"],
  sladkari: ["sladkarije", "sladko", "slascice"],
  sladkarij: ["sladkarije", "sladko", "slascice"],
  slascic: ["slascice", "sladko", "sladkarije"],
  slan: ["grickalke", "prigrizki"],
  grickalk: ["grickalke", "prigrizki"],
  prigrizk: ["prigrizki", "grickalke"],
  otrok: ["otroci", "otroska-hrana"],
  otroc: ["otroci", "otroska-hrana"],
  otrosk: ["otroci", "otroska-hrana"],
  pijac: ["pijace"],
  cistil: ["cistila"],
  ciscen: ["cistila"],
};

/**
 * Fresh produce words: a query for "banane" asks for the fruit, never a banana cake or a strawberry yogurt. Stem →
 * the category a product must have to match the word at all (the word still matches literally inside that category).
 */
const PRODUCE: [string, string][] = [
  ...["banana", "banane", "jabolka", "jabolko", "hruske", "hruska", "pomarance", "pomaranca", "mandarine", "mandarina", "limone", "limona",
    "grozdje", "jagode", "jagoda", "maline", "borovnice", "ananas", "kivi", "slive", "breskve", "marelice", "lubenica", "lubenice", "avokado"]
    .map((w): [string, string] => [w, "sadje"]),
  ...["paradiznik", "paradiznika", "kumare", "kumara", "paprika", "paprike", "korenje", "cebula", "cesen", "brokoli", "cvetaca", "bucke"]
    .map((w): [string, string] => [w, "zelenjava"]),
];
export const PRODUCE_STEMS: Record<string, string> = Object.fromEntries(PRODUCE.map(([w, c]) => [stem(w), c]));
/** Produce stem → the first (plural) word listed for it: the spelling a typo correction suggests. */
export const PRODUCE_WORDS: Record<string, string> = Object.fromEntries([...PRODUCE].reverse().map(([w]) => [stem(w), w]));

/**
 * Head nouns that name one specific kind of product. Such a word is matched exactly (stem or synonym), never by
 * prefix or typo ("viski" is not "vitki", "papir" is not "papirnate"), and a multi-word query keeps only products that
 * carry it: "toaletni papir" never answers with toilet cleaner, "puranji zrezek" never with a pork steak.
 */
export const STRICT_NOUN_STEMS = new Set(
  ["puran", "papir", "stroj", "korenje", "med", "vodka", "viski", "whisky", "tofu", "humus", "zarnica"].map(stem),
);
/**
 * Strict nouns that are also a product kind: a product of a known different kind (a soap "Mleko & Med", Haribo
 * "zlati medo", dishwasher tablets "za pomivalni stroj") or one that only lists the word as an ingredient does not
 * answer it.
 */
export const KIND_NOUN_STEMS = new Set(["stroj", "korenje", "med", "vodka", "viski", "whisky", "tofu", "humus", "zarnica"].map(stem));
