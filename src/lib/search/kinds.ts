/**
 * Kind lexicon: generic Slovenian product nouns ("what a product IS"), grouped by aisle. Shared by
 * scripts/catalog/build-knowledge.ts (subType extraction; KNOWLEDGE_NOUNS, whose flattened order is
 * load-bearing: the first lemma wins on a form collision, and the published product-knowledge.json depends on it)
 * and by search (a query word that is a known kind is a real word, never a typo; a different-aisle kind printed
 * after a product's lead kind is a flavour, not what the product is).
 *
 * SEARCH_EXTRA_NOUNS are search-only: adding them to the knowledge build would change the published dataset,
 * which needs a new dataset version (ingest run → review → audit → publish).
 */
import { fold } from "./normalize";

export type KindGroup =
  | "dairy" | "drinks" | "sweets" | "bakery" | "snacks" | "spreads" | "cereals" | "nuts" | "staples" | "herbs"
  | "meat" | "produce" | "home" | "pets";

/** [group, [lemma, ...extra roots][]] in knowledge-build order. The default root is the lemma without a final a/e/o. */
const KNOWLEDGE_SECTIONS: [KindGroup, string[][]][] = [
  ["dairy", [["mleko"], ["jogurt"], ["sir", "sir"], ["smetana"], ["maslo", "masl"], ["margarina"], ["skuta"], ["kefir"], ["napitek", "napitk"], ["jajce", "jajc", "jajec"], ["sirota"], ["pudding", "puding"], ["puding"], ["desert"], ["sladoled"]]],
  ["dairy", [["kajmak"], ["skyr"], ["mozzarella", "mozzarell"], ["parmezan"], ["edamec", "edamc"], ["gavda"], ["kremsir"], ["namaz"], ["vrhnje", "vrhnj"]]],
  ["drinks", [["sok"], ["voda"], ["pivo"], ["vino"], ["cola"], ["limonada"], ["caj"], ["kava"], ["kakav"], ["radler"], ["energijska", "energijsk"], ["smoothie"], ["shot"], ["sirup"], ["viski"], ["vodka"], ["gin"], ["rum"], ["liker"], ["zganje", "zganj"], ["penina"], ["sampanjec", "sampanjc"], ["brandy"], ["konjak"], ["pijaca", "pijac"], ["nektar"], ["tonik"]]],
  ["sweets", [["cokolada"], ["bonbon"], ["bonboniera"]]],
  ["bakery", [["piskot"], ["keks"], ["napolitanka"], ["torta"], ["krof"], ["kruh", "kruh", "kruha"], ["hlebec", "hlebc"], ["strucka", "strucke", "struck"], ["kifeljcek", "kifeljck"], ["kifelj"], ["pecivo", "peciv"], ["burek"], ["pica"], ["pizza"], ["rogljicek", "rogljick"], ["rogljic"], ["zemlja"]]],
  ["sweets", [["lizika"], ["guma", "gumi"]]],
  ["snacks", [["cips"], ["kokice", "kokic"]]],
  ["bakery", [["grisini", "grisin"], ["tortilja"], ["palacinka"], ["vafelj"], ["mafin"], ["rolada"], ["kolac"], ["potica"]]],
  ["sweets", [["bar"], ["cokoladica", "cokoladic"], ["bombon"]]],
  ["spreads", [["marmelada"], ["med", "med"], ["dzem"], ["nutella"]]],
  ["cereals", [["musli"], ["kosmici", "kosmic"], ["zitarice", "zitaric"]]],
  ["snacks", [["snack"], ["flips"]]],
  ["nuts", [["arasidi", "arasid"], ["orescki", "orescek", "oresck"], ["mandlji", "mandelj", "mandlj"], ["lesniki", "lesnik"], ["pistacije", "pistacij"], ["rozine", "rozin"], ["sezam"]]],
  ["snacks", [["krekerji", "kreker"], ["rizevci", "rizevc"]]],
  ["staples", [["moka"], ["sladkor"], ["sol", "sol"], ["olje", "olj"], ["kis"], ["kecap"], ["majoneza"], ["gorcica"], ["omaka"], ["zacimba"], ["mesanica"], ["juha"], ["kocka"], ["pasteta"], ["testenine", "testenin"], ["rezanci", "rezanc"], ["spageti", "spagetov"], ["makaroni", "makaron"], ["riz", "riz"], ["kus"], ["polenta"], ["ajvar"], ["pesto"], ["humus"], ["tofu"], ["fizol"], ["koruza"], ["ovseni", "ovsen"], ["pasata"], ["konzerva"], ["juhe"]]],
  ["meat", [["meso"], ["file"], ["zrezek", "zrezk"], ["stegno", "stegn"], ["krilce", "krilc"], ["perut", "perut"], ["prsa", "prs"], ["rebro", "reb", "rebr"], ["kare"], ["pecenka", "pecenk"], ["piscanec", "piscanc", "piscan"], ["puran", "puran"], ["racka", "rack"], ["salama"], ["sunka", "sunk"], ["klobasa", "klobas"], ["hrenovka", "hrenovk"], ["prsut"], ["slanina"], ["mortadela"], ["pastrama"], ["kebab"], ["gyros"], ["burger"], ["polpeta", "polpet"], ["cevapcici", "cevapcic"], ["plescavica", "plescavic"], ["riba", "rib"], ["losos"], ["tuna"], ["sardela", "sardel"], ["skusa"], ["kozica", "kozic"], ["lignji", "lignj"], ["hobotnica", "hobotnic"], ["okun"], ["orada"], ["brancin"], ["postrv"], ["bakalar"], ["fingers", "fingers"], ["steak"], ["kosi", "kosov"], ["jetra", "jetr"], ["drobovina", "drobovin"], ["parkelj", "parklj"], ["rebrca", "rebrc"], ["kotlet"], ["gobice"]]],
  ["produce", [["zelenjava"], ["krompir"], ["paradiznik"], ["solata"], ["kumara", "kumar"], ["paprika"], ["cebula"], ["cesen"], ["korenje", "korenj"], ["zelje", "zelj"], ["cvetaca"], ["brokoli"], ["goba", "gob"], ["jabolko", "jabolk"], ["banana"], ["pomaranca", "pomaranc"], ["limona"], ["hruska", "hrusk"], ["grozdje", "grozdj"], ["jagoda"], ["malina"], ["borovnica", "borovnic"], ["marelica", "marelic"], ["breskev", "breskv"], ["kivi"], ["avokado"], ["buca"], ["radic"], ["motovilec", "motovilc"], ["rukola"], ["spinaca", "spinac"], ["bucke", "bucka", "buck"], ["jagode"], ["slive", "sliv"], ["fige", "fig"], ["datlji", "datelj"], ["kostanj"], ["ananas"], ["mango"], ["melona"], ["lubenica", "lubenic"], ["redkvica"], ["por"], ["zelena"], ["bazilika"], ["peteršilj", "petersilj"], ["ingver"], ["kumarice", "kumaric"], ["olive", "oliv"]]],
  ["home", [["sampon"], ["balzam"], ["milo"], ["gel"], ["krema"], ["losjon"], ["dezodorant"], ["pasta"], ["scetka", "scetk"], ["vlozek", "vlozk"], ["plenice", "plenic"], ["robcki", "robcek"], ["brisace", "brisac", "brisalec", "brisalc"], ["papir", "papir"], ["britvica", "britvic"], ["parfum"], ["lak"], ["barva"], ["maska"], ["serum"], ["tonik"], ["vata"], ["tampon"], ["kondom"], ["vodica", "vodic"], ["zobna"]]],
  ["home", [["detergent"], ["mehcalec", "mehcalc"], ["cistilo", "cistil"], ["praski", "prasek", "prask"], ["kapsula", "kapsul"], ["tableta", "tablet"], ["sveca", "svec"], ["vrecka", "vreck"], ["krpa", "krp"], ["gobica"], ["folija"], ["serviete", "serviet"], ["odstranjevalec", "odstranjevalc"], ["osvezilec", "osvezilc"], ["spirala"], ["baterija", "baterij"], ["zarnica", "zarnic"], ["svetilka", "svetilk"], ["zavesa"], ["kozarec", "kozarc", "kozarcki"], ["krožnik", "kroznik"], ["skodelica", "skodelic"], ["lonec", "lonc"], ["ponev", "ponv"], ["pekac"], ["nož", "noz"], ["noz", "noz", "nozi"], ["set"], ["posoda", "posod"], ["vrc", "vrc"], ["vrcek"], ["steklenica", "steklenic"], ["sesalnik"], ["cvrtnik"], ["mesalnik"], ["tehtnica", "tehtnic"], ["grelnik"], ["zar", "zar"], ["robot"], ["kuhalnik"], ["aparat"], ["toaster", "opekac"], ["likalnik"], ["sušilnik", "susilnik"], ["ventilator"], ["radiator"], ["detektor"], ["lestev", "lestv"], ["racunalnik"], ["telefon"], ["televizor"], ["slusalke", "slusalk"], ["polnilec", "polnilc"], ["kabel"], ["balon"], ["krinka", "krink"], ["kostum"], ["igraca", "igrac"], ["copati", "copat"], ["nogavice", "nogavic"], ["pajkice", "pajkic"], ["hlace", "hlac"], ["majica", "majic"], ["rjuha", "rjuh"], ["preproga", "preprog"], ["odeja"], ["vzglavnik"], ["pernica", "pernic"], ["brisaca"], ["ciklama"], ["sopek", "sopk"], ["cvetlica", "cvetlic"], ["roza"], ["cvet", "cvet"], ["zemlja"], ["gnojilo", "gnojil"], ["seme", "sem"], ["orodje", "orodj"], ["vreca", "vrec"], ["skatla", "skatl"], ["koš", "kos"]]],
  ["pets", [["hrana"], ["priboljsek", "priboljsk"], ["pesek", "pesk"], ["ogrlica", "ogrlic"]]],
];

/** Search-only kinds (not in the knowledge build): common grocery nouns the knowledge lexicon lacks. */
// Not here: forms that collide with another common word ("repa" / repi = tails, "muškat" = a grape variety).
const SEARCH_EXTRA_SECTIONS: [KindGroup, string[][]][] = [
  ["bakery", [["panettone", "panettonc"], ["panetone"], ["pandoro"]]],
  ["herbs", [["koper", "kopr"], ["kumina", "kumin"], ["drobnjak"], ["majaron"], ["timijan"], ["origano"], ["rozmarin"], ["cimet"], ["poper", "popr"], ["janez"], ["kurkuma"], ["vanilija", "vanilij"], ["lovor"], ["meta"], ["zajbelj"], ["kari"], ["cili"], ["kardamom"]]],
  ["produce", [["ribez"], ["kosmulja", "kosmulj"], ["robide", "robid"], ["brusnice", "brusnic"], ["grenivka", "grenivk"], ["kaki"], ["papaja", "papaj"], ["kokos"], ["limeta", "limet"], ["nektarina", "nektarin"], ["cesnje", "cesnj"], ["visnje", "visnj"], ["grah"], ["pesa"], ["koleraba"], ["hren"], ["articoka", "articok"], ["sparglji", "spargelj", "spargl"], ["beluse", "belus"], ["jajcevec", "jajcevc"], ["blitva"], ["ohrovt"], ["rabarbara"], ["koromac"], ["salotka", "salotk"]]],
];

/** Flattened knowledge lexicon, exactly the list build-knowledge has always used. */
export const KNOWLEDGE_NOUNS: string[][] = KNOWLEDGE_SECTIONS.flatMap(([, nouns]) => nouns);

export const NOUN_SUFFIXES = ["", "a", "e", "i", "o", "u", "om", "em", "ov", "ev", "ih", "im", "ami", "ima", "ah", "ja", "je", "ju", "ji", "jo", "ovi", "evi", "mi", "ma", "ega", "emu", "jem", "ove", "eve"];

/** form → lemma for `nouns` (first lemma wins on a collision). Exactly the knowledge-build expansion. */
export function buildLemmaTable(nouns: string[][]): Map<string, string> {
  const map = new Map<string, string>();
  for (const [lemmaRaw, ...extra] of nouns) {
    const lemma = fold(lemmaRaw);
    const defaultRoot = /[aeo]$/.test(lemma) && lemma.length > 3 ? lemma.slice(0, -1) : lemma;
    const roots = new Set([defaultRoot, ...extra.map(fold)]);
    for (const root of roots) for (const suf of NOUN_SUFFIXES) if (!map.has(root + suf)) map.set(root + suf, lemma);
  }
  return map;
}

export type KindEntry = { lemma: string; group: KindGroup };

let kindMap: Map<string, KindEntry> | null = null;
/** Search kind table: knowledge lexicon + search-only extras, form → {lemma, group}. */
function kindTable(): Map<string, KindEntry> {
  if (kindMap) return kindMap;
  const map = new Map<string, KindEntry>();
  for (const [group, nouns] of [...KNOWLEDGE_SECTIONS, ...SEARCH_EXTRA_SECTIONS]) {
    for (const [form, lemma] of buildLemmaTable(nouns)) if (!map.has(form)) map.set(form, { lemma, group });
  }
  kindMap = map;
  return map;
}

/** The kind a folded word form names, if it is a known product noun (≥3 letters, so "sol"/"sok" count, "s" does not). */
export function kindOf(foldedWord: string): KindEntry | undefined {
  if (foldedWord.length < 3) return undefined;
  return kindTable().get(foldedWord);
}

export function isKindWord(foldedWord: string): boolean {
  return kindOf(foldedWord) !== undefined;
}
