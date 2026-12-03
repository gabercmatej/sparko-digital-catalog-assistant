// Deterministic offline retrieval probes for the search_products tool.
// Probes are written from the catalog data in realistic Slovenian shopper wording (not copied from any eval set).
// "relevant" encodes the human-shopper meaning: the product IS the thing, not one that merely contains it.
import type { Product } from "@/lib/types";

export type ProbeKind = "category" | "lexical" | "exact" | "constraint" | "broad";

/** Note: the runner additionally ANDs input.max_price_cents and input.banner (catalog retailer) into relevance. */
/** Extra facts about the offer that is current on the probe's asOf. */
export type OfferFacts = { priceCents: number; catalogId: string; retailer: string };

export type Probe = {
  id: string;
  query: string;
  asOf: string;
  kind: ProbeKind;
  input?: { diet?: string[]; max_price_cents?: number; banner?: string };
  relevant: (p: Product, o: OfferFacts) => boolean;
  /** Exact-variant probes: the rank-1 result must be one of these. */
  exactIds?: string[];
  /** Rank-1 must NOT satisfy this (a different variant, e.g. plain cola for "cola zero"). */
  forbiddenTop?: (p: Product) => boolean;
};

const A = "2026-10-29"; // spar-4426, despar-koper-1626, online + mega current
const B = "2026-10-23"; // spar-4326, interspar-1526 + despar-koper-1626 current

export const fold = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[čć]/g, "c")
    .replace(/š/g, "s")
    .replace(/ž/g, "z")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");

const name = (p: Product) => fold(p.name);
const nameIs = (re: RegExp) => (p: Product) => re.test(name(p));
const cat = (...c: string[]) => (p: Product) => p.categories.some((x) => c.includes(x));
const idIn = (...ids: string[]) => (p: Product) => ids.includes(p.id);
const all = (...fs: Array<(p: Product) => boolean>) => (p: Product) => fs.every((f) => f(p));

const isMilk = nameIs(/^(sveze mleko|trajno pomursko mleko|alpsko mleko)/);
const isYoghurt = all(cat("jogurti"), (p) => !/kislo mleko/.test(name(p)));
const isBeer = all(cat("pivo"), (p) => !/radler/.test(name(p)));
const isChocolateBar = nameIs(/^(cokolada|(mlecna|temna|bela|temna ali mlecna) cokolada)\b/);
const isCheese = nameIs(/^sir /);
const isCola = all(cat("sokovi"), nameIs(/cola/));
const isChickenRaw = all(cat("perutnina"), (p) => !p.categories.includes("mesni-izdelki"), (p) => !/raca|salata/.test(name(p)));
const isChickenBreast = nameIs(/^(piscancji prsni file|piscancji mini file|piscancja prsa pecena|piscancji file eu)/);
const isOil = all(nameIs(/\bolje\b/), (p) => !p.categories.includes("kuhinja"));
const isCoffee = cat("kava");
const isToiletPaper = nameIs(/^toaletni papir/);
const isLaundry = nameIs(/^(dash za pranje|ariel za pranje|perwoll detergent)/);
const isPasta = nameIs(/testenine/);
const isGlutenFree = (p: Product) => /brez glutena/.test(fold(`${p.name} ${p.descriptor ?? ""}`));
const isEgg = nameIs(/^jajca/);
const isEnergy = nameIs(/energijski napitek/);

const q = (id: string, query: string, asOf: string, kind: ProbeKind, relevant: Probe["relevant"], extra: Partial<Probe> = {}): Probe => ({ id, query, asOf, kind, relevant, ...extra });
const ex = (id: string, query: string, asOf: string, exactIds: string[], forbidden?: Probe["forbiddenTop"]): Probe => ({
  id,
  query,
  asOf,
  kind: "exact",
  exactIds,
  forbiddenTop: forbidden,
  relevant: (p) => exactIds.includes(p.id),
});

export const PROBES: Probe[] = [
  // ---- category / head noun ----
  q("cat-mleko", "mleko", A, "category", isMilk),
  q("cat-jogurti", "jogurti", A, "category", isYoghurt),
  q("cat-pivo", "pivo", A, "category", isBeer),
  q("cat-kava-zrnje", "kava v zrnju", A, "category", nameIs(/^kava v zrn/)),
  q("cat-toaletni-papir", "toaletni papir", A, "category", isToiletPaper),
  q("cat-pralni-prasek", "pralni prašek", A, "category", isLaundry),
  q("cat-piscanec", "piščanec", A, "category", isChickenRaw),
  q("cat-sir", "sir", A, "category", isCheese),
  q("cat-skuta", "skuta", A, "category", nameIs(/skuta/), {}),
  q("cat-maslo", "maslo", A, "category", nameIs(/^(slovensko cajno maslo|maslo )/)),
  q("cat-jajca", "jajca", A, "category", isEgg),
  q("cat-cokolada", "čokolada", B, "category", isChocolateBar),
  q("cat-olje", "olje", A, "category", isOil),
  q("cat-vino", "vino", A, "category", cat("vino")),
  q("cat-mineralna", "mineralna voda", B, "category", cat("voda")),
  q("cat-zobna-pasta", "zobna pasta", A, "category", nameIs(/^zobna pasta/)),
  q("cat-sampon", "šampon", A, "category", nameIs(/sampon/)),
  q("cat-testenine", "testenine", B, "category", isPasta),
  q("cat-cola", "cola", B, "category", isCola),
  q("cat-losos", "losos", A, "category", nameIs(/^(atlantski losos|dimljen losos|file divjega lososa)/)),
  q("cat-tuna", "tuna", A, "category", nameIs(/^tun/)),
  q("cat-hrenovke", "hrenovke", A, "category", nameIs(/hrenovk/), {}),
  q("cat-salama", "salama", A, "category", all(cat("mesni-izdelki"), nameIs(/salama/))),
  q("cat-kruh", "kruh", B, "category", nameIs(/^(kruh|brezkvasni koruzni kruh)/)),

  // ---- lexical: declensions, diacritics, typos, slang, compounds ----
  q("lex-mleka", "mleka", A, "lexical", isMilk),
  q("lex-prsi", "piščančje prsi", A, "lexical", isChickenBreast),
  q("lex-prsi-nodiac", "piscancje prsi", A, "lexical", isChickenBreast),
  q("lex-jajc", "jajc", A, "lexical", isEgg),
  q("lex-sira", "sira", A, "lexical", isCheese),
  q("lex-skute", "skute", A, "lexical", nameIs(/skuta/)),
  q("lex-jgurt", "jgurt", A, "lexical", isYoghurt),
  q("lex-cokolda", "čokolda", B, "lexical", isChocolateBar),
  q("lex-cokolade", "čokolade", B, "lexical", isChocolateBar),
  q("lex-kokakola", "kokakola", B, "lexical", isCola),
  q("lex-koka-kola", "koka kola", B, "lexical", isCola),
  q("lex-piva", "piva", A, "lexical", isBeer),
  q("lex-vina", "vina", A, "lexical", cat("vino")),
  q("lex-kave", "kave", A, "lexical", isCoffee),
  q("lex-jabolko", "jabolko", B, "lexical", nameIs(/^slovenska jabolka/)),
  q("lex-lososa", "lososa", A, "lexical", nameIs(/^(atlantski losos|dimljen losos|file divjega lososa)/)),
  q("lex-mocarela", "mocarela", B, "lexical", nameIs(/mozzarella/)),
  q("lex-wc-papir", "wc papir", A, "lexical", isToiletPaper),
  q("lex-oljcno-olje", "oljčno olje", A, "lexical", nameIs(/oljcno olje/)),
  q("lex-brezalk-pivo", "pivo brez alkohola", B, "lexical", all(isBeer, nameIs(/brezalkoholno/))),
  q("lex-energijski", "energijski napitek", B, "lexical", isEnergy),
  q("lex-mleta-kava", "mleta kava", A, "lexical", nameIs(/mleta .*kava/)),

  // ---- exact variant: rank 1 must be the named variant, a sibling variant must not be rank 1 ----
  ex("ex-cola-zero", "cola zero", B, ["s-budget-cola-zero-4326", "coca-cola-1-5l-4326"], idIn("s-budget-cola-classic-4326")),
  ex("ex-coca-cola-zero", "coca cola zero", B, ["s-budget-cola-zero-4326", "coca-cola-1-5l-4326"], idIn("s-budget-cola-classic-4326")),
  ex("ex-s-budget-cola-classic", "s-budget cola classic", B, ["s-budget-cola-classic-4326"], idIn("s-budget-cola-zero-4326")),
  ex("ex-coca-cola-2x15", "coca cola original 2x1,5 l", A, ["coca-cola-original-2x15l-4426"]),
  ex("ex-sveze-mleko", "sveže mleko 3,5 %", A, ["sveze-mleko-spar-3-5-pet-1l-4426"], idIn("trajno-pomursko-mleko-3-5-1l-4426", "kislo-mleko-zelene-doline-3-2-180g-4426")),
  ex("ex-trajno-mleko", "trajno mleko", A, ["trajno-pomursko-mleko-3-5-1l-4426"], idIn("sveze-mleko-spar-3-5-pet-1l-4426")),
  ex("ex-kislo-mleko", "kislo mleko", A, ["kislo-mleko-zelene-doline-3-2-180g-4426"], isMilk),
  ex("ex-navadni-jogurt", "navadni jogurt", A, ["navadni-jogurt-mu-pet-1kg-4426"], idIn("sadni-jogurt-mu-tekoci-pet-1kg-4426", "jogurt-oki-doki-zelene-doline-150g-4426")),
  ex("ex-sadni-jogurt", "sadni jogurt", A, ["sadni-jogurt-mu-tekoci-pet-1kg-4426"], idIn("navadni-jogurt-mu-pet-1kg-4426")),
  ex("ex-jajca-18", "18 jajc", A, ["jajca-izpod-kamniskih-planin-jata-emona-18-4426"]),
  ex("ex-temna-cokolada", "temna čokolada spar", B, ["spar-temna-cokolada-100g-4326"], idIn("spar-bela-cokolada-100g-4326", "spar-mlecna-cokolada-100g-4326")),
  ex("ex-bela-cokolada", "bela čokolada", B, ["spar-bela-cokolada-100g-4326"], idIn("spar-temna-cokolada-100g-4326", "spar-mlecna-cokolada-100g-4326")),
  ex("ex-lindt", "lindt čokolada", B, ["cokolada-lindt-100g-4326"], idIn("cokolada-milka-250-300g-4326", "spar-mlecna-cokolada-100g-4326")),
  ex("ex-heineken-00", "brezalkoholno pivo heineken 0,0", B, ["heineken-brezalkoholno-pivo-0-33l-4326"], idIn("zubr-grand-svetlo-pivo-0-5l-4326", "paulaner-psenicno-pivo-0-5l-4326")),
  ex("ex-heineken-pivo", "pivo heineken", A, ["heineken-svetlo-pivo-05l-4426"], idIn("budweiser-brezalkoholno-pivo-05l-4426", "tuborg-svetlo-pivo-6x05l-4426")),
  ex("ex-paloma-deluxe", "paloma deluxe toaletni papir", B, ["paloma-toaletni-papir-deluxe-10-4326"], idIn("paloma-toaletni-papir-exclusive-plus-10-4326")),
  ex("ex-paloma-exclusive", "paloma exclusive plus", B, ["paloma-toaletni-papir-exclusive-plus-10-4326"], idIn("paloma-toaletni-papir-deluxe-10-4326")),
  ex("ex-segafredo-zrno", "segafredo kava v zrnu 1 kg", A, ["segafredo-kava-v-zrnu-1kg-4426"], idIn("barcaffe-classic-mleta-kava-xxl-4426", "nescafe-classic-instant-kava-200g-4426")),
  ex("ex-nescafe-classic", "instant kava nescafe classic", A, ["nescafe-classic-instant-kava-200g-4426"], idIn("nescafe-kavne-kapsule-dolce-gusto-4426")),
  ex("ex-perwoll", "perwoll gel", A, ["perwoll-detergent-gel-3l-4426"], idIn("duel-mehcalec-2-54l-4426", "silan-mehcalec-jungle-frangipani-maldives-4426")),
  ex("ex-duel-mehcalec", "mehčalec duel", A, ["duel-mehcalec-2-54l-4426"], idIn("silan-mehcalec-jungle-frangipani-maldives-4426", "perwoll-detergent-gel-3l-4426")),
  ex("ex-colgate", "zobna pasta colgate", A, ["colgate-zobna-pasta-75ml-4426"], idIn("langelica-zobna-pasta-75ml-4426")),
  ex("ex-spageti-gf", "špageti brez glutena", B, ["free-from-spageti-brez-glutena-500g-4326"], idIn("free-from-fusilli-brez-glutena-500g-4326", "free-from-listi-za-lazanjo-brez-glutena-250g-4326", "barilla-svedri-brez-glutena-400g-4326")),
  ex("ex-fusilli-gf", "fusilli brez glutena", B, ["free-from-fusilli-brez-glutena-500g-4326", "vital-bio-testenine-cicerika-fusilli-250g-4326"], idIn("free-from-spageti-brez-glutena-500g-4326", "vital-bio-testenine-grah-penne-250g-4326")),
  ex("ex-penne-grah", "penne iz graha", B, ["vital-bio-testenine-grah-penne-250g-4326"], idIn("vital-bio-testenine-cicerika-fusilli-250g-4326")),
  ex("ex-brut", "peneče vino brut", A, ["jeruzalem-ormoz-penece-vino-brut-075l-4426"], idIn("jeruzalem-ormoz-penece-vino-glamour-075l-4426", "jeruzalem-ormoz-muskatno-penece-vino-075l-4426")),
  ex("ex-bio-skuta", "bio skuta nepasirana", A, ["bio-skuta-kocjancic-500g-4426"], idIn("prekmurska-domaca-skuta-1kg-4426")),
  ex("ex-prekmurska-skuta", "prekmurska domača skuta", A, ["prekmurska-domaca-skuta-1kg-4426"], idIn("bio-skuta-kocjancic-500g-4426")),
  ex("ex-sladka-smetana", "sladka smetana", A, ["sladka-smetana-ljubljanske-mlekarne-250ml-4426"], idIn("smetana-za-kuhanje-mu-cuisine-500ml-4426")),
  ex("ex-smetana-kuhanje", "smetana za kuhanje", A, ["smetana-za-kuhanje-mu-cuisine-500ml-4426"], idIn("sladka-smetana-ljubljanske-mlekarne-250ml-4426")),
  ex("ex-kisla-smetana", "kisla smetana", B, ["kisla-smetana-mu-cuisine-180g-4326"], idIn("s-budget-cips-kisla-smetana-4326")),
  ex("ex-soncnicno-olje", "sončnično olje", B, ["soncnicno-olje-zvezda-gea-4326"], idIn("arasidovo-olje-despar-4326", "stajersko-prekmursko-bucno-olje-gea-4326")),

  // ---- constraints: relevance must also respect budget / diet / pack / banner ----
  q("con-jogurt-do2", "jogurt do 2 €", A, "constraint", isYoghurt, { input: { max_price_cents: 200 } }),
  q("con-pivo-do1", "pivo do 1 €", A, "constraint", isBeer, { input: { max_price_cents: 100 } }),
  q("con-cokolada-do1", "čokolada do 1 €", B, "constraint", isChocolateBar, { input: { max_price_cents: 100 } }),
  q("con-olje-do2", "olje do 2 €", A, "constraint", isOil, { input: { max_price_cents: 200 } }),
  q("con-kava-do10", "kava do 10 €", A, "constraint", isCoffee, { input: { max_price_cents: 1000 } }),
  q("con-vino-do5", "vino do 5 €", A, "constraint", cat("vino"), { input: { max_price_cents: 500 } }),
  q("con-piscanec-do4", "piščančje meso do 4 €", A, "constraint", isChickenRaw, { input: { max_price_cents: 400 } }),
  q("con-sampon-do3", "šampon do 3 €", B, "constraint", nameIs(/sampon/), { input: { max_price_cents: 300 } }),
  q("con-mleko-35", "mleko 3,5 %", A, "constraint", all(isMilk, (p) => /3,5/.test(p.name))),
  q("con-pivo-6x05", "pivo 6 x 0,5 l", A, "constraint", all(isBeer, (p) => /^6 ×/.test(p.packSize))),
  q("con-cola-15", "cola 1,5 l", B, "constraint", all(isCola, (p) => /^1,5 l/.test(p.packSize))),
  q("con-desert-lakt", "mlečni desert brez laktoze", B, "constraint", idIn("mlecni-desert-pustotnik-4326"), { input: { diet: ["lactose_free"] } }),
  q("con-testenine-gf", "testenine", B, "constraint", all(isPasta, isGlutenFree), { input: { diet: ["gluten_free"] } }),
  q("con-tofu-vegan", "tofu", B, "constraint", nameIs(/tofu/), { input: { diet: ["vegan"] } }),
  q("con-kava-despar", "kava", A, "constraint", isCoffee, { input: { banner: "despar" } }),
  q("con-testenine-interspar", "testenine", B, "constraint", cat("testenine"), { input: { banner: "interspar" } }),
  q("con-pralni-stroj", "pralni stroj", A, "constraint", nameIs(/^pralni stroj/), { input: { banner: "spar" } }),

  // ---- broad intent: also report sub-type diversity in the top 10 ----
  q("br-sadje", "sadje", B, "broad", cat("sadje")),
  q("br-zajtrk", "nekaj za zajtrk", A, "broad", cat("zajtrk")),
  q("br-piknik", "za piknik", A, "broad", cat("malica", "prigrizki", "grickalke")),
  q("br-sladko", "nekaj sladkega", A, "broad", cat("sladko", "sladkarije", "slascice")),
  q("br-pijaca", "kaj za piti", A, "broad", cat("pijace")),
  q("br-kosilo", "ideje za kosilo", A, "broad", cat("kosilo")),
  q("br-meso", "meso", A, "broad", cat("meso", "perutnina")),
  q("br-ribe", "ribe", A, "broad", cat("ribe")),
  q("br-cistila", "čiščenje doma", A, "broad", cat("cistila")),
  q("br-alkohol", "alkohol", A, "broad", cat("alkoholne-pijace")),
  q("br-prigrizek", "prigrizek", A, "broad", cat("prigrizki", "grickalke")),
  q("br-halloween", "halloween", B, "broad", (p) => /halloween/.test(fold(`${p.name} ${p.descriptor ?? ""}`))),
];

