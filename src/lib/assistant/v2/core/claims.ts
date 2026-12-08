/**
 * S7 FINAL (lead 5): typed product claims the catalog tools never back. A clause (folded words, product names
 * already blanked) may state something about a product that no tool returns: where it comes from, that it is good
 * or better, that a store has it, that it is in stock. Each detector returns a typed claim; `backedByName` drops a
 * claim the product's own printed name carries ("Slovenska jajca", "Premium kava"). The validator turns every
 * remaining claim into a violation, so the answer is re-rendered from the receipts / facts instead.
 *
 * The offer claims (phase, promo attribution, relative dates) are checked in the validator against the ledger;
 * this module only reads what the clause says about them (`offerWord`, `promoClaim`, `tenseClaim`, `relativeDates`).
 *
 * Word lists are classes of meaning (every Slovene country adjective, every quality adjective stem), not phrases
 * seen in a test set. No regular expressions (C8).
 */

export type ProductClaimClass = "origin" | "quality" | "stock" | "store_availability" | "store_layout" | "purchase_habit";
export type ProductClaim = { cls: ProductClaimClass; word: string };

// ---------------------------------------------------------------------------------------------------------------
// Origin

/** Country / region adjectives (stem) and country nouns after "iz" (stem). Five letters identify the place. */
const ORIGIN_ADJECTIVES = [
  "slovensk", "hrvask", "italijansk", "avstrijsk", "nemsk", "madzarsk", "spansk", "francosk", "grsk", "nizozemsk", "belgijsk",
  "poljsk", "svicarsk", "srbsk", "bosansk", "tursk", "kitajsk", "americk", "angles", "britansk", "irsk", "dansk", "norvesk",
  "portugalsk", "ceski", "cesk", "slovask", "romunsk", "bolgarsk", "makedonsk", "crnogorsk", "brazilsk", "argentinsk", "cilsk",
  "mehisk", "indijsk", "japonsk", "tajsk", "vietnamsk", "afrisk", "evropsk", "sredozemsk", "mediteransk", "balkansk",
  "prekmursk", "krask", "stajersk", "gorenjsk", "dolenjsk", "primorsk", "istrsk", "notranjsk", "koroske", "korosk", "posavsk", "goriski", "gorisk", "bovsk", "tolminsk", "kocevsk",
];
const ORIGIN_NOUNS = [
  "slovenij", "hrvask", "italij", "avstrij", "nemcij", "madzarsk", "spanij", "francij", "grcij", "nizozemsk", "belgij", "poljsk",
  "svic", "srbij", "bosn", "turcij", "kitajsk", "amerik", "anglij", "britanij", "irsk", "dansk", "norvesk", "portugalsk", "cesk",
  "slovask", "romunij", "bolgarij", "makedonij", "brazilij", "argentin", "cil", "mehik", "indij", "japonsk", "tajsk", "vietnam",
  "afrik", "evrop", "tujin", "prekmurj", "kras", "stajersk", "gorenjsk", "dolenjsk", "primorsk", "istr", "koroske", "korosk",
];
/** Words that state provenance without naming a place ("domače", "lokalno", "uvoženo", "poreklo", "pridelano pri nas"). */
const PROVENANCE_STEMS = ["domac", "lokaln", "uvoz", "porekl", "izvor", "pridel", "proizved", "izdelan", "vzgojen", "ulovljen"];

function originWord(ws: readonly string[]): string | null {
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i];
    if (ws[i - 1] === "spar" || ws[i - 1] === "interspar") continue; // "SPAR Slovenija" is the retailer, not an origin
    if (ORIGIN_ADJECTIVES.some((s) => w.startsWith(s))) return w;
    if (PROVENANCE_STEMS.some((s) => w.startsWith(s))) return w;
    const prev = ws[i - 1];
    if ((prev === "iz" || prev === "v") && ORIGIN_NOUNS.some((s) => w.startsWith(s) && (s.length >= 4 || w.length <= s.length + 2))) return w;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Quality / superiority

/** Taste, quality, health, popularity and superlative stems: no catalog field says any of it. */
const QUALITY_STEMS = [
  "najbolj", "boljs", "kakovost", "kvalitet", "vrhunsk", "odlicn", "izvrstn", "okusn", "okusen", "najokusn", "slastn", "slasten",
  "zdrav", "hranljiv", "svez", "premium", "priljubljen", "prodajan", "uspesnic", "poznan", "preizkusen", "zanesljiv",
  "najkakovost", "naravn", "pristn", "tradicional",
];
/** A comparison or superlative about price / value is a price claim (checked against the price facts), not quality. */
const VALUE_STEMS = ["cen", "ugodn", "poceni", "prihran", "popust", "akcij", "ponudb", "draz", "evr", "eur", "denar", "proracun", "kupn"];

function qualityWord(ws: readonly string[]): string | null {
  if (ws.some((w) => VALUE_STEMS.some((s) => w.startsWith(s)))) return null;
  return ws.find((w) => QUALITY_STEMS.some((s) => w.startsWith(s))) ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// Stock and store availability

/** Stock words ("zaloga", "razprodano", "na policah", "v skladišču", "dobavljivo", "je pošlo"). */
const STOCK_STEMS = ["zalog", "razprodan", "polic", "skladisc", "dobavljiv", "dobav"];
const STOCK_WORDS = new Set(["poslo", "zmanjkalo", "zmanjka", "zmanjkuje"]);

function stockWord(ws: readonly string[]): string | null {
  // "zmanjka 0,76 €" / "denarja ti zmanjka": a money shortfall (budget arithmetic, checked as a price), not stock.
  const money = ws.some((w) => VALUE_STEMS.some((s) => w.startsWith(s)) || (w.length > 0 && [...w].every((c) => c >= "0" && c <= "9")));
  return ws.find((w) => STOCK_STEMS.some((s) => w.startsWith(s)) || (!money && STOCK_WORDS.has(w))) ?? null;
}

const STORE_STEMS = ["trgovin", "poslovaln", "prodajaln", "supermarket", "hipermarket", "market"];
/** What a store is said to do with a product: have it, sell it, offer it, keep it. */
const AVAILABILITY_WORDS = new Set([
  "voljo", "imajo", "imamo", "ima", "imate", "dobis", "dobite", "dobil", "dobila", "dobiti", "dobimo", "kupis", "kupite", "kupiti", "kupil", "kupila",
  "najdes", "najdete", "najti", "najdemo", "prodajajo", "prodaja", "prodajamo", "caka", "cakajo", "nudijo", "nudi", "imel", "imela",
]);
/** Store scope no data knows: every store, your store, the nearest one. */
const STORE_SCOPE = new Set(["vseh", "vsaki", "vsakem", "vsako", "povsod", "tvoji", "tvojem", "tvojo", "vasi", "vasem", "vaso", "svoji", "svojem", "najblizji", "najblizjem", "najblizja", "blizini", "lokalni", "lokalnem"]);

function storeAvailabilityWord(ws: readonly string[]): string | null {
  const store = ws.find((w) => STORE_STEMS.some((s) => w.startsWith(s)));
  if (ws.includes("povsod")) return "povsod";
  if (!store) return null;
  const isStore = (w: string | undefined) => !!w && STORE_STEMS.some((s) => w.startsWith(s));
  return ws.find((w, i) => AVAILABILITY_WORDS.has(w) || STORE_SCOPE.has(w) || (w === "vse" && isStore(ws[i + 1]))) ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// In-store layout (S7 final, Lead 4 request): no verified SPAR floor plan exists (src/lib/stores/layout.ts returns
// none), so an aisle / shelf number or a position relative to the entrance or the checkouts is never backed. A
// department name alone ("v oddelku Pekarna") is general guidance and is not a layout claim.

const LAYOUT_STEMS = ["prehod", "polic", "regal", "gondol", "hladilni", "vitrin"];
const ORDINAL_STEMS = ["prv", "drug", "tretj", "cetrt", "pet", "sest", "sedm", "osm", "devet", "deset", "zadnj"];
const LANDMARK_STEMS = ["vhod", "blagajn", "izhod", "sten", "kot"];
const SIDE_WORDS = new Set(["levo", "desno", "nasproti", "zraven", "poleg", "ob", "pri", "za"]);

function isCount(w: string | undefined): boolean {
  if (!w) return false;
  if (w.length > 0 && [...w].every((c) => c >= "0" && c <= "9")) return true;
  return ORDINAL_STEMS.some((s) => w.startsWith(s));
}

function layoutWord(ws: readonly string[]): string | null {
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i];
    if (LAYOUT_STEMS.some((s) => w.startsWith(s)) && (isCount(ws[i - 1]) || isCount(ws[i + 1]))) return w;
    if (LANDMARK_STEMS.some((s) => w.startsWith(s)) && w.length <= 9 && SIDE_WORDS.has(ws[i - 1] ?? "") && ws.some((x) => x === "levo" || x === "desno" || x === "nasproti"))
      return w;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Purchase habits (S7 final, C4): the app knows no purchases. Saved products and preferences are not purchases, so
// "ti vedno kupuješ", "običajno jemlješ", "si že kupoval" is never backed, with or without personalization.

const HABIT_WORDS = new Set(["vedno", "obicajno", "navadno", "ponavadi", "pogosto", "redno", "stalno", "vecinoma", "rad", "rada"]);
/** Second-person present forms: a statement about this user's buying, not about shoppers in general. */
const BUY_YOU = new Set(["kupujes", "kupujete", "kupis", "kupite", "jemljes", "jemljete"]);
const BUY_PAST = ["kupova", "kupil", "jemal"];

function habitWord(ws: readonly string[]): string | null {
  // a condition ("če pogosto kupuješ …") or an "ali" question states nothing about the user
  if (ws.includes("ce") || ws.includes("ali")) return null;
  const now = ws.find((w) => BUY_YOU.has(w));
  if (now && ws.some((w) => HABIT_WORDS.has(w))) return now;
  // "si že kupoval(a) / kupil(a)": a past purchase of this user
  const past = ws.find((w) => BUY_PAST.some((s) => w.startsWith(s)));
  return past && (ws.includes("si") || ws.includes("ste")) ? past : null;
}

// ---------------------------------------------------------------------------------------------------------------

/**
 * The product claims of one clause. `nameWords`: words of the names of the products the sentence talks about; a claim
 * whose word (first five letters) one of those names carries is backed by the name.
 */
export function productClaims(ws: readonly string[], nameWords: readonly string[]): ProductClaim[] {
  const backed = (w: string) => {
    const key = w.slice(0, Math.min(5, w.length));
    return nameWords.some((n) => n.startsWith(key));
  };
  const out: ProductClaim[] = [];
  const add = (cls: ProductClaimClass, w: string | null) => {
    if (w && !backed(w)) out.push({ cls, word: w });
  };
  add("origin", originWord(ws));
  add("quality", qualityWord(ws));
  add("stock", stockWord(ws));
  const store = storeAvailabilityWord(ws);
  if (store) out.push({ cls: "store_availability", word: store });
  const layout = layoutWord(ws);
  if (layout) out.push({ cls: "store_layout", word: layout });
  const habit = habitWord(ws);
  if (habit) out.push({ cls: "purchase_habit", word: habit });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Offer wording (checked against the ledger by the validator)

/** A clause about an offer: promotion, price, validity or availability words. */
const OFFER_STEMS = ["akcij", "popust", "znizan", "ponudb", "ugodn", "cen", "velja", "voljo", "katalog"];
export function offerWord(ws: readonly string[]): boolean {
  return ws.some((w) => OFFER_STEMS.some((s) => w.startsWith(s)));
}

const PROMO_STEMS = ["akcij", "popust", "znizan", "pocenjen"];
/** "X je v akciji / znižan / s popustom": the clause states a promotion (not negated, not a question start). */
export function promoClaim(ws: readonly string[], negated: boolean): boolean {
  return !negated && ws.some((w) => PROMO_STEMS.some((s) => w.startsWith(s)));
}

const FUTURE = new Set(["bo", "bodo", "bosta"]);
const ENDED_STEMS = ["koncal", "potekl", "iztekl", "minil", "veljal"];
const STARTS_STEMS = ["zacne", "zacnejo", "zacel"];

/** "pred akcijo", "brez popusta", "redna cena": the promo word names the other price, not this offer's tense. */
const NOT_THIS_OFFER = new Set(["pred", "brez", "redna", "redno", "redni", "sicer", "obicajno", "obicajna"]);

export type TenseClaim = { ended: boolean; upcoming: "starts" | "next_week" | null };

/**
 * What a clause says about the offer's tense: "se je končala / je potekla / je veljala / je bila v akciji" (ended),
 * "se začne / bo v akciji od" (starts later) or "prihodnji teden v akciji" (runs next week). Negated clauses ("ni
 * potekla") claim neither.
 */
export function tenseClaim(ws: readonly string[], negated: boolean): TenseClaim {
  if (negated) return { ended: false, upcoming: null };
  const future = ws.some((w) => FUTURE.has(w));
  const otherPrice = ws.some((w) => NOT_THIS_OFFER.has(w));
  const promo = !otherPrice && ws.some((w) => PROMO_STEMS.some((s) => w.startsWith(s)));
  const offer = promo || ws.some((w) => w.startsWith("ponudb") || w.startsWith("velja"));
  const starts = ws.some((w) => w === "zacne" || w === "zacnejo") || (offer && future && ws.includes("od") && !ws.includes("do"));
  const nextWeek = offer && ws.some((w, i) => (w.startsWith("prihodnj") || w.startsWith("naslednj")) && (ws[i + 1] ?? "").startsWith("ted"));
  const upcoming = starts ? "starts" : nextWeek ? "next_week" : null;
  const ended =
    !future &&
    !upcoming &&
    (ws.some((w) => ENDED_STEMS.some((s) => w.startsWith(s))) || (promo && ws.some((w) => w === "bil" || w === "bila" || w === "bilo" || w === "bili")));
  return { ended, upcoming };
}

// ---------------------------------------------------------------------------------------------------------------
// Relative offer dates: "do nedelje", "od četrtka", "jutri se izteče", "še tri dni"

const WEEKDAYS: Record<string, number> = {
  nedelja: 0, nedelje: 0, nedeljo: 0, nedelji: 0,
  ponedeljek: 1, ponedeljka: 1, ponedeljku: 1,
  torek: 2, torka: 2, torku: 2,
  sreda: 3, srede: 3, sredo: 3,
  cetrtek: 4, cetrtka: 4, cetrtku: 4,
  petek: 5, petka: 5, petku: 5,
  sobota: 6, sobote: 6, soboto: 6, soboti: 6,
};
const END_STEMS = ["konca", "konc", "izte", "pote", "zaklju"];

export type RelativeDate = { iso: string[]; role: "from" | "to" | "either"; raw: string };

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Relative dates of a clause, resolved against `asOf`: weekday names (the next one on or after today), "jutri",
 * "pojutrišnjem", "še N dni" (the last day is today + N or today + N − 1). The role is the window end after "do" or
 * with an end verb, the window start after "od" or with a start verb, else either. `count` reads "tri" / "3".
 */
export function relativeDates(ws: readonly string[], asOf: string, count: (w: string) => number | null): RelativeDate[] {
  const out: RelativeDate[] = [];
  const endVerb = ws.some((w) => END_STEMS.some((s) => w.startsWith(s)));
  const startVerb = ws.some((w) => STARTS_STEMS.some((s) => w.startsWith(s)));
  const roleAt = (i: number): RelativeDate["role"] => {
    const prev = ws[i - 1];
    if (prev === "do") return "to";
    if (prev === "od") return "from";
    if (endVerb && !startVerb) return "to";
    if (startVerb && !endVerb) return "from";
    return "either";
  };
  const today = new Date(`${asOf}T00:00:00Z`).getUTCDay();
  ws.forEach((w, i) => {
    if (w in WEEKDAYS) {
      const ahead = (WEEKDAYS[w] - today + 7) % 7;
      out.push({ iso: ahead === 0 ? [asOf, addDays(asOf, 7)] : [addDays(asOf, ahead)], role: roleAt(i), raw: w });
    } else if (w === "jutri") out.push({ iso: [addDays(asOf, 1)], role: roleAt(i), raw: w });
    else if (w === "pojutrisnjem") out.push({ iso: [addDays(asOf, 2)], role: roleAt(i), raw: w });
    else if (w.startsWith("dn") || w === "dan") {
      // "še N dni" / "še en dan": the window end
      const n = count(ws[i - 1] ?? "");
      if (n !== null && n > 0 && n < 60 && ws[i - 2] === "se") out.push({ iso: [addDays(asOf, n), addDays(asOf, n - 1)], role: "to", raw: `${ws[i - 1]} ${w}` });
    }
  });
  return out;
}
