// S7 recovery lead R3 (product search): developer probe set for the search_products tool. Developer-written; NOT the
// blind / holdout set. Expectations are what a careful shopper would accept on the catalogs of 2026-12-07, NOT what
// the code currently returns: a failing probe is a residual defect, never a reason to weaken the expectation.
//   full     - match_quality "full" and a confident row whose folded brand + name matches `relevant` is in the top 5.
//   none     - no rows or no confident row; `exists` must match NO chat-facing product name (verified by the test), so the
//              probe stays honest when a catalog later adds the item.
//   partial  - match_quality "partial", no confident row, and unsatisfied_terms is non-empty.
//   not_full - match_quality is anything but "full" (partial, fuzzy and none are all acceptable).
// Queries already used in search-absent-probes.cases.ts / search-probe.cases.ts are not repeated.

export type Cat = "exact" | "inflection" | "brand_variant" | "absent" | "wrong_kind" | "brez" | "fuzzy_short" | "dietary";

export type R3Probe = {
  query: string;
  cat: Cat;
  expect: "full" | "partial" | "none" | "not_full";
  relevant?: RegExp;
  exists?: RegExp;
  note?: string;
};

const full = (cat: Cat, query: string, relevant: RegExp, note?: string): R3Probe => ({ query, cat, expect: "full", relevant, note });
const none = (cat: Cat, query: string, exists: RegExp, note?: string): R3Probe => ({ query, cat, expect: "none", exists, note });
const partial = (cat: Cat, query: string, note?: string): R3Probe => ({ query, cat, expect: "partial", note });
const notFull = (cat: Cat, query: string, note?: string): R3Probe => ({ query, cat, expect: "not_full", note });

export const R3_PROBES: R3Probe[] = [
  // exact: a plain present item, written the way the catalog writes it
  full("exact", "borovnice", /borovnic/),
  full("exact", "ementalec", /ementalec/),
  full("exact", "kombuča", /kombuc/),
  full("exact", "ravioli", /ravioli/),
  full("exact", "pinsa", /\bpinsa\b/),
  full("exact", "speck", /\bspeck\b/),
  full("exact", "rozine", /rozin/),
  full("exact", "indijski oreščki", /indijski oresck/),
  full("exact", "grana padano", /grana padano/),
  full("exact", "kaviar", /kaviar/),
  full("exact", "mandlji", /mandlj/),
  full("exact", "bresaola", /bresaola/),

  // inflection: case forms, plural / singular, colloquial spelling, no diacritics of present items
  full("inflection", "borovnicami", /borovnic/),
  full("inflection", "hruško", /hrusk/),
  full("inflection", "bucke", /\bbucke\b/, "no diacritics"),
  full("inflection", "kozic", /kozic/, "genitive plural"),
  full("inflection", "rozin", /rozin/, "genitive plural"),
  full("inflection", "kombučo", /kombuc/),
  full("inflection", "suhih sliv", /suhe slive/),
  full("inflection", "mandeljni", /mandlj/, "colloquial spelling of mandlji"),
  full("inflection", "ementalca", /ementalec/, "genitive of ementalec (fleeting e)"),
  full("inflection", "klapavico", /klapavic/),
  full("inflection", "hobotnico", /hobotnic/),
  full("inflection", "oreščki", /oresck/),

  // brand_variant: a brand that exists, with a variant that does or does not exist
  full("brand_variant", "red bull", /energijski napitek/, "brand Red Bull on the generic Energijski napitek row"),
  full("brand_variant", "gorenje opekač kruha", /opekac kruha/),
  full("brand_variant", "colgate zobna ščetka", /zobna scetka/),
  full("brand_variant", "head & shoulders šampon", /sampon/),
  full("brand_variant", "nescafe gold", /nescafe gold/),
  full("brand_variant", "lenor mehčalec", /lenor/),
  full("brand_variant", "lego ninjago", /ninjago/),
  full("brand_variant", "felix hrana za mačke", /felix/),
  full("brand_variant", "milka piškoti", /keksi milka|milka[a-z ]*(piskot|keks)/, "piškoti = keksi"),
  // Corrected by the R3 lead: the descriptor prints "kapsule 34/1", so capsules are carried.
  full("brand_variant", "persil kapsule", /persil/, "descriptor prints kapsule 34/1"),
  partial("brand_variant", "nescafe 3v1", "only Gold / Dolce Gusto"),
  partial("brand_variant", "coca cola limeta", "no lime variant"),
  notFull("brand_variant", "lego star wars", "no Star Wars set; X-wing is not a Star Wars label"),
  notFull("brand_variant", "purina hrana za pse", "Purina is only carried for cats"),
  none("brand_variant", "gorenje pomivalni stroj", /pomivaln[a-z]* stroj|pomivalka/, "Gorenje appliances are not dishwashers"),

  // absent: grocery items no catalog carries
  none("absent", "lubenica", /lubenic/),
  none("absent", "jagode", /^(bio |slovenske )?jagod(e|a)\b/),
  none("absent", "maline", /\bmalin(e|a)\b/),
  none("absent", "breskve", /^(bio |slovenske )?breskv/),
  none("absent", "marelice", /^(bio |slovenske )?marelic/),
  none("absent", "čičerika", /cicerik/),
  none("absent", "kvinoja", /kvinoj/),
  none("absent", "kus kus", /kus ?kus/),
  none("absent", "bulgur", /bulgur/),
  none("absent", "tempeh", /tempeh/),
  none("absent", "arašidovo maslo", /arasid[a-z]* maslo/),
  none("absent", "kondenzirano mleko", /kondenzir/),
  none("absent", "kisla smetana", /kisl[a-z]* smetan/),
  none("absent", "sardine", /\bsardin(e|a|i)\b/),
  none("absent", "sojino mleko", /soj[a-z]* (mlek|napit)/),

  // wrong_kind: the word exists only as a flavour / ingredient / modifier / appliance of another kind
  none("wrong_kind", "breskev", /^(bio |slovenska )?breskev\b/, "only in ledeni čaj / smoothie"),
  none("wrong_kind", "pistacije", /^(bio |slane |pecene )?pistacij(e|a)?\b/, "only a panettone flavour"),
  none("wrong_kind", "vanilija", /^(bio )?vanilij/, "only a krof / puding flavour"),
  none("wrong_kind", "kakav", /^(bio )?kakav\b/, "only keksi / preliv"),
  none("wrong_kind", "ajda", /^(bio )?(ajda|ajdova kasa|ajdova moka)\b/, "only njoki / pecivo"),
  none("wrong_kind", "bučna semena", /^(bio )?(bucna|bucn[a-z]*) semen/, "only inside a nut mix"),
  none("wrong_kind", "češnje", /^(bio |slovenske )?cesnj(e|a)\b/, "only a Mon Cheri flavour"),
  none("wrong_kind", "arašidi", /^(bio |pecen[a-z]* |slan[a-z]* )?arasid(i|e)?\b/, "only inside a mix"),
  none("wrong_kind", "tartufi", /^(bio |crni |beli )?tartuf(i|e)?\b/, "only sir / pokovka / pršut with truffles"),
  none("wrong_kind", "orehi", /^(bio |lupljeni |celi )?orehi\b/, "only rženi kruh z orehi"),
  notFull("wrong_kind", "sladkorna pena", "only the Aparat za sladkorno peno appliance"),
  notFull("wrong_kind", "čokolada brez sladkorja", "no sugar-free chocolate; Coca Cola must not stand in"),

  // brez: "brez X" and "X brez Y"
  full("brez", "moka brez glutena", /moka[a-z ]*brez glutena/),
  full("brez", "maslo brez laktoze", /maslo brez laktoze/),
  full("brez", "smetana brez laktoze", /smetana brez laktoze/),
  full("brez", "brezkvasni kruh", /brezkvasni kruh|kruh[a-z ]*brez kvasa/),
  full("brez", "krekerji brez soli", /krekerji/),
  full("brez", "olive brez koščic", /olive[a-z ]*brez koscic/),
  full("brez", "pivo brez alkohola", /brezalkohol[a-z]* pivo|pivo[a-z ]*0,0/, "brezalkoholno pivo"),
  full("brez", "telečje stegno brez kosti", /telecje stegno/),
  full("brez", "grozdje brez pečk", /grozdje brez pecik|grozdje brez pecik|grozdje brez peck/),
  full("brez", "okun brez glave", /okun brez glave/),
  notFull("brez", "jogurt brez laktoze", "no lactose-free yoghurt"),
  notFull("brez", "sir brez laktoze", "no lactose-free cheese"),
  notFull("brez", "čips brez glutena", "no gluten-free chips"),
  notFull("brez", "testenine brez glutena", "no gluten-free pasta"),

  // fuzzy_short: short words must not fuzzy-match junk; typos may suggest but never answer confidently
  none("fuzzy_short", "kos", /\bkos\b/),
  none("fuzzy_short", "tu", /\btu\b/),
  none("fuzzy_short", "pop", /\bpop\b/),
  none("fuzzy_short", "xyz", /xyz/),
  none("fuzzy_short", "jam", /\bjam\b/),
  notFull("fuzzy_short", "sol", "short word; solata / sol-containing rows are not salt"),
  notFull("fuzzy_short", "ris", "short typo of riž / rižota"),
  notFull("fuzzy_short", "krompr", "typo: did_you_mean is fine, not confident"),
  notFull("fuzzy_short", "čokolda", "typo"),
  notFull("fuzzy_short", "jogutr", "typo"),
  notFull("fuzzy_short", "banna", "typo"),
  notFull("fuzzy_short", "mlko", "typo"),
  notFull("fuzzy_short", "limnone", "typo"),
  notFull("fuzzy_short", "marmlada", "typo"),
  notFull("fuzzy_short", "pršt", "typo of pršut"),

  // dietary: bio / veganski / brez glutena / brez laktoze + a kind
  full("dietary", "bio maslo", /bio maslo/),
  full("dietary", "bio banane", /bio banane/),
  full("dietary", "bio sojina omaka", /bio sojina omaka/),
  full("dietary", "veganska čokolada", /veganska cokolada/),
  full("dietary", "bio limone", /bio limone/),
  full("dietary", "bio klementine", /bio klementine/),
  full("dietary", "bio pomaranče", /bio pomaranc/),
  full("dietary", "bio losos", /bio dimljen losos/),
  full("dietary", "brez glutena kruh", /kruh brez glutena/),
  full("dietary", "brezglutenska moka", /moka[a-z ]*brez glutena/, "adjective form of brez glutena"),
  full("dietary", "vegetarijanska pizza", /pizza vegetariana/),
  none("dietary", "bio jajca", /bio[a-z ]*jajc|jajc[a-z ]*bio/),
  none("dietary", "bio mleko", /\bbio\b[a-z ]*mlek|mleko[a-z ]*\bbio\b/),
  none("dietary", "veganski jogurt", /vegansk[a-z]* jogurt|jogurt[a-z ]*vegansk/),
  none("dietary", "bio ovseni kosmiči", /ovsen[a-z]* kosmic|ovseni kosmici/),
  none("dietary", "bio paradižnik", /^bio paradiznik\b/, "only Bio paradižnikova kaša"),
];
