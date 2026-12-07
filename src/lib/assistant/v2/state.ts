/**
 * C3 — conversation state. Pure helpers over the contract's SessionState:
 *  - recordShown: the products the user just saw get ordinals 1..n ("Tisti prvi" → #1);
 *  - interpretFollowUp: deterministic reading of the common Slovenian follow-ups (ordinal, "pokaži še druge",
 *    "enako, ampak ceneje", budget, diet, exclusions, "večje pakiranje"). It only produces a patch + a hint for the
 *    model; the model still decides what to answer and can refine the state with the update_session tool;
 *  - renderStateForPrompt: compact Slovenian summary for the per-turn context.
 */
import { formatDate, formatPrice, getOffer, getProduct } from "@/lib/catalog";
import { allKnowledge, valueOf } from "@/lib/catalog/knowledge";
import { packPrice, unitPrice } from "@/lib/pricing";
import { offerWindow } from "@/lib/promoCalendar";
import type { Referent, SessionState } from "./contracts";

export type Constraints = SessionState["constraints"];
export type Diet = NonNullable<Constraints["diet"]>[number];

export const MAX_SHOWN = 12;
/** Products remembered as already seen on the topic (the "pokaži še" exclusion). */
export const MAX_SEEN = 60;
export const PAGE_SIZE = 5;

export function emptyState(): SessionState {
  return { v: 0, goal: null, constraints: {}, referents: { shown: [] }, basket: null, summary: "" };
}

/** Defensive normalisation of a stored state (older / partial shapes never crash a turn). */
export function normalizeState(s: SessionState | null | undefined): SessionState {
  if (!s || typeof s !== "object") return emptyState();
  const e = emptyState();
  return {
    v: Number.isInteger(s.v) && s.v >= 0 ? s.v : 0,
    goal: s.goal ?? null,
    constraints: { ...(s.constraints ?? {}) },
    referents: {
      ...e.referents,
      ...(s.referents ?? {}),
      shown: Array.isArray(s.referents?.shown) ? [...s.referents.shown] : [],
      ...(Array.isArray(s.referents?.seen) ? { seen: s.referents.seen.filter((x): x is string => typeof x === "string").slice(-MAX_SEEN) } : {}),
    },
    basket: s.basket ?? null,
    summary: typeof s.summary === "string" ? s.summary : "",
    ...(s.retentionNoticeShown === true ? { retentionNoticeShown: true } : {}),
  };
}

/**
 * Replace the shown list with the products of the latest answer (ordinals follow display order). The topic's `seen`
 * list keeps every product shown so far (a new topic clears it in applyFollowUp).
 */
export function recordShown(state: SessionState, items: { productId: string; offerId: string }[], turn: number): SessionState {
  const ids = new Set<string>();
  const shown: Referent[] = [];
  for (const it of items) {
    if (ids.has(it.productId)) continue;
    ids.add(it.productId);
    shown.push({ ordinal: shown.length + 1, productId: it.productId, offerId: it.offerId, turn });
    if (shown.length >= MAX_SHOWN) break;
  }
  if (!shown.length) return state;
  const seen = [...(state.referents.seen ?? []).filter((id) => !ids.has(id)), ...shown.map((r) => r.productId)].slice(-MAX_SEEN);
  return { ...state, referents: { ...state.referents, shown, seen, focusProductId: shown.length === 1 ? shown[0].productId : state.referents.focusProductId } };
}

/** Every product the user has seen on the topic: the latest list and the earlier ones. */
export function seenProductIds(state: SessionState): string[] {
  return [...new Set([...(state.referents.seen ?? []), ...state.referents.shown.map((r) => r.productId)])];
}

/** Ordinal 1..n, or -1 for "zadnji". */
export function resolveOrdinal(state: SessionState, ordinal: number): Referent | undefined {
  const shown = state.referents.shown;
  if (ordinal === -1) return shown[shown.length - 1];
  return shown.find((r) => r.ordinal === ordinal);
}

// ---------------------------------------------------------------- follow-up interpretation

export type FollowUpKind = "ordinal" | "more" | "cheaper" | "budget" | "diet" | "exclude" | "larger_pack" | "smaller_pack" | "basket";

/** One named product of a quantity question; `kg` = a weight the user asked for ("2 kg mletega mesa"). */
export type BasketItemQuery = { query: string; packs: number; kg?: number };

export type BasketFollowUp = {
  /** An earlier product x packs ("koliko stanejo 4 takšni?"). */
  referent?: { productId: string; offerId: string; packs: number };
  /** A product named in the message x packs ("in 1 zobno pasto") — the engine resolves it with search_products. */
  addQuery?: BasketItemQuery;
  /** Several products named in one message ("2x sveže mleko in 3x navadni jogurt"): each is searched and priced. */
  items?: BasketItemQuery[];
  /** How the engine picks a hit for a named kind: the tool's ranking (a fresh question) or the cheapest (adding to a list). */
  pick?: "rank" | "cheapest";
  /** Price the open list lines too ("koliko je skupaj?"). */
  includeBasket: boolean;
  /** List line (n) the message refines ("mleko" on the list → "vzamem sveže mleko"): left out, the new choice replaces it. */
  replaceLine?: number;
  /** A change to one line of the open list: remove it, or set (not add) its pack count. Applied to the state by applyFollowUp. */
  edit?: BasketEdit;
};

export type BasketEdit = { kind: "remove"; n: number } | { kind: "set"; n: number; packs: number };

export type FollowUp = {
  kinds: FollowUpKind[];
  /** Constraint changes implied by the message (merged into state before the model runs). */
  constraints: Partial<Constraints>;
  /** Product the message refers to (ordinal or "enako" → focus). */
  focus?: Referent;
  /** Next page of the previous query ("pokaži še druge"): offset = first result index not yet consumed. */
  more?: { query: string; offset: number };
  /** "Cenejše" against a known product: its current pack price is a hard ceiling (results must be strictly below). */
  cheaper?: { anchor: Referent; ceilingCents: number | null };
  /**
   * "Cenejše od <brand product>" with no shown product to anchor on: the reference the user named (brand words + the
   * other words of the phrase). The engine keeps it out of the cards; it may still be named to explain the comparison.
   */
  cheaperThan?: NamedReference;
  /** Quantity / total question: price these lines with price_basket and quote only its totals. */
  basket?: BasketFollowUp;
  /** Short Slovenian notes for the model's per-turn context. */
  hints: string[];
  /** Client action the message asks for on the focus product ("shrani tisti prvi"). */
  action?: "save" | "remove" | "open_leaflet";
  /** The message only refers to earlier products / changes constraints — it names no product words of its own. */
  noNewQuery: boolean;
  /** The message points at an earlier product ("tisti prvi") that is not in the shown list. */
  unresolvedReferent: boolean;
  /**
   * The message is about other products than the conversation so far ("vino do 5 €" → "kaj pa kava?"): the
   * topic's price cap, pack preference, excluded products and focus are dropped (diet, exclusions, banner stay).
   */
  newTopic?: boolean;
  /** The user lifts the topic's price cap ("cena ni pomembna", "lahko je dražje"): budgetCents is cleared. */
  liftBudget?: boolean;
};

/** Constraints that belong to one topic; diet, excluded ingredients and the store describe the user and persist. */
const TOPIC_CONSTRAINTS = ["budgetCents", "servings", "preferLargerPack", "excludeProductIds"] as const;
/** Question words that do not name products ("do kdaj velja akcija?" is not a new topic). */
const NOT_A_TOPIC = /^(kdaj|velj|akcij|ponudb|popust|trgovin|danes|jutri|teden|tedn|vikend|odprt|kje|zakaj|kako|lahko|imate|imas|imajo|ima|kaj)/;

/** Greetings / thanks / meta questions (tested on folded text): nothing to look up. */
export const SMALL_TALK = /^\s*(zivi?j+o+|zdravo+|hej+|hell?o+|hi+|ojla+|dober\s+(dan|vecer|jutro)|lep\s+pozdrav|hvala\w*|najlepsa\s+hvala|super|ok(ej)?|v\s+redu|adijo|nasvidenje|lp|kaj\s+(vse\s+)?znas|kdo\s+si|kaj\s+si|kako\s+si)\b[\s!?.,:;)(-]*(\w+[\s!?.,:;)(-]*){0,3}$/;

/** True when the message is a greeting, thanks or a question about the assistant itself. */
export function isSmallTalk(text: string): boolean {
  return SMALL_TALK.test(fold(text).trim());
}

/** Lowercase + strip Slovenian diacritics (users often type "pokazi se druge"). */
export function fold(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
}

const ORDINALS: [RegExp, number][] = [
  [/\bprv(i|a|o|ega|em|emu|ih|e)\b/, 1],
  [/\bdrug(i|a|o|ega|em|emu)\b/, 2],
  [/\btretj(i|a|e|ega|em|emu)\b/, 3],
  [/\bcetrt(i|a|o|ega|em|emu)\b/, 4],
  [/\bpet(i|a|o|ega|em|emu)\b/, 5],
  [/\bsest(i|a|o|ega|em|emu)\b/, 6],
  [/\bzadnj(i|a|e|ega|em|emu)\b/, -1],
];

const MORE = /\b(pokazi|prikazi|daj|nasteji|predlagaj)\b.*\b(se|vec|ostale|druge|naslednje)\b|\bse\s+(druge|drugih|kaj|vec|ostale|kak)|\b(druge|drugih|ostale|naslednje)\s+(izdelk|moznost|zadet|ponudb)|\bnaslednj\w*\s+stran|\bse\s+kaj\b/;
/** "Kaj podobnega še imate?", "še kej podobnega" — more of the same kind; "podobno kot X" names its own anchor (alternatives). */
const MORE_SIMILAR = /\b(?:kaj|kej|nekaj|se)\s+(?:kaj\s+|kej\s+)?podobn\w*\b(?!\s+(?:kot|od)\b)/;
const CHEAPER = /\b(ceneje|cenejs\w*|cenejsi\w*|pocenej\w*|bolj\s+poceni|manj\s+drag\w*)\b/;
const SAME = /\b(enak\w*|isto|podobn\w*|tak\w*\s+kot)\b/;
const LARGER = /\b(vecj\w*|vec)\s+(pakiranj\w*|embalaz\w*|kolicin\w*)|\bvecj\w*\b/;
const SMALLER = /\bmanjs\w*\s+(pakiranj\w*|embalaz\w*|kolicin\w*)/;
/** Euro amounts in words ("do dveh evrov"), folded; the inflected forms a budget phrase takes. */
const EURO_WORDS: Record<string, number> = {
  en: 1, ena: 1, eno: 1, enega: 1, enem: 1,
  dva: 2, dve: 2, dveh: 2, dvema: 2,
  tri: 3, trije: 3, treh: 3, tremi: 3,
  stiri: 4, stirih: 4, stirje: 4,
  pet: 5, petih: 5, sest: 6, sestih: 6, sedem: 7, sedmih: 7, osem: 8, osmih: 8, devet: 9, devetih: 9,
  deset: 10, desetih: 10, petnajst: 15, petnajstih: 15, dvajset: 20, dvajsetih: 20, trideset: 30, tridesetih: 30,
  petdeset: 50, petdesetih: 50, sto: 100, stotih: 100,
};
const EURO_WORD_RE = Object.keys(EURO_WORDS).sort((a, b) => b.length - a.length).join("|");
// Unit: €, eur*, evr*, and the slang "jurj" ("do 2 jurja" = 2 €). Leads: a limit ("do", "pod", "največ"), what the user
// has ("imam (samo) 5 evrov", "z 5 evri") and a whole-euro "za" ("zajtrk za 5 jurjev"); "za 1,19 €" names a price.
const EURO_UNIT = String.raw`\s*(?:€|eur\w*|evr\w*|jur(?:j\w*)?\b)`;
const BUDGET = new RegExp(
  String.raw`(?:(?:\bdo\b|\bnajvec\b|\bmax\w*\b|\bproracun\w*\b|\bbudget\b|\bpod\b|\bimam\b(?:\s+(?:samo|le|se|kvecjemu))?|\b[zs]\b)\s*(?:je\s+|od\s+)?(\d{1,4}(?:[.,]\d{1,2})?|(?:${EURO_WORD_RE})\b)|\bza\s+(\d{1,3}|(?:${EURO_WORD_RE})\b)(?![.,]\d))${EURO_UNIT}`,
);
/** The user lifts the price cap of the topic (R5-2): "cena ni pomembna", "ne glede na ceno", "lahko je dražje". */
const LIFT_BUDGET =
  /\b(?:cena|proracun\w*|denar)\s+(?:mi\s+)?ni\s+(?:pomemb\w*|vazn\w*|problem)|\bne\s+glede\s+na\s+(?:ceno|proracun)|\bbrez\s+(?:cenovne\s+|denarne\s+)?omejit\w*|\bbrez\s+proracun\w*|\bni\s+(?:vazno|pomembno)\s*,?\s*koliko\s+stane|\blahko\s+(?:je\s+|so\s+)?(?:tudi\s+)?drazj\w*|\blahko\s+(?:tudi\s+)?stane(?:jo)?\s+(?:tudi\s+)?vec\b|\bpozabi\s+(?:na\s+)?(?:proracun|omejit\w*|ceno)|\b(?:odstrani|preklici|umakni)\s+(?:cenovno\s+)?omejit\w*/;
const DIETS: [RegExp, Diet][] = [
  [/\bbre[sz]\s+laktoz\w*|\blaktoz\w*\s+free|\bbre[sz]laktoz/, "lactose_free"],
  [/\bbre[sz]\s+gluten\w*|\bbre[sz]gluten/, "gluten_free"],
  [/\bvegan\w*/, "vegan"],
  [/\bvegetarijan\w*|\bbrez\s+mes\w*/, "vegetarian"],
  [/\bbio\b|\beko\b|\bekolos\w*|\bbiolos\w*/, "organic"],
];
/**
 * The user lets a diet go: "z laktozo", "ni treba brez laktoze", "potem pa navadno", "navadno mleko". "Navadno" alone
 * drops the "brez X" diets (lactose / gluten free) only; vegan, vegetarian and bio need their own words.
 */
const NOT_NEEDED = String.raw`(?:ni\s+(?:treba|nujno|potrebno|pomembno)|ne\s+rabi\w*|ne\s+potrebuje\w*|ne\s+(?:rabim|potrebujem))\s+(?:da\s+je\s+|da\s+so\s+|biti\s+|bit\s+)?`;
const PLAIN = /\b(?:potem\s+pa|pa\s+kar|kar|raje|vseeno|lahko\s+tudi|tudi|samo|pa)\s+navadn\w*|\bnavadn\w*\s+(?:mlek|jogurt|sir|skut|smetan|kruh|testenin|mok|kefir|maslo|pecivo)\w*|^\s*navadn\w*\s*[.!]?\s*$/;
/** "(potem pa) navadno" that names no product ("… navadno." / "navadno, do 2 €"): not a product word for contentWords. */
const PLAIN_BARE = /(?:^|\b(?:potem\s+pa|pa\s+kar|kar|raje|vseeno|lahko\s+tudi|tudi|samo|pa)\s+)navadn\w*(?=\s*(?:[.,;!?]|$))/g;
const DIET_DROPS: [RegExp, Diet][] = [
  [new RegExp(String.raw`\bz\s+laktoz\w*|${NOT_NEEDED}brez\s+laktoz|${PLAIN.source}`), "lactose_free"],
  [new RegExp(String.raw`\bz\s+gluten\w*|${NOT_NEEDED}brez\s+gluten|${PLAIN.source}`), "gluten_free"],
  [new RegExp(String.raw`\bz\s+mes\w*|${NOT_NEEDED}(?:vegetarijan|brez\s+mes)`), "vegetarian"],
  [new RegExp(String.raw`${NOT_NEEDED}vegan`), "vegan"],
  [new RegExp(String.raw`${NOT_NEEDED}(?:bio|eko)`), "organic"],
];
/** "brez X" where X is not a diet word or a card/condition word → exclusion term. */
const EXCLUDE = /\b(?:brez|ne\s+maram|nocem|ne\s+zelim|izkljuci)\s+([a-z]{3,})/g;
const NOT_EXCLUDABLE = /^(laktoz|gluten|mes|kartic|spar|pogoj|kupon|popust)/;

function parseEuroCents(raw: string): number {
  if (Object.hasOwn(EURO_WORDS, raw)) return EURO_WORDS[raw] * 100;
  const [eur, dec = ""] = raw.replace(",", ".").split(".");
  return Number(eur) * 100 + Number((dec + "00").slice(0, 2));
}

// "Dej ga v moj katalog" / "daj ga v Moj katalog": a colloquial save, only when it names the catalog list.
const SAVE = /\b(shrani\w*|zapomni\w*|dodaj\w*)\b|\b(?:daj|dej|dajte|dejte|vrzi|spravi)\b(?=.*\bkatalog)/;
const REMOVE = /\b(odstrani\w*|izbrisi\w*|zbrisi\w*)\b/;
const LEAFLET = /\bletak\w*/;
const REFERENT = /\b(tist\w*|tega|ta|to|ga|jo|ju|jih|onega|slednj\w*)\b|#\d/;
/** Words that carry no product meaning (verbs of the chat, pronouns, ordinals, constraint vocabulary). */
const FILLER = new Set(
  (
    "shrani shranis zapomni dodaj dodajte odstrani izbrisi zbrisi odpri pokazi prikazi daj najdi poisci isci iscem rad rada bi zelim hocem " +
    "mi me ga jo ju jih ta to tisti tista tisto tistega tisto tega ono onega tole tale ki kar ker kaj kateri katera katero je so bo naj se sem si " +
    "prosim hvala ok okej no pa in ali ampak raje vendar tudi samo le se vec manj bolj zelo kak kaksen kaksno nekaj neko " +
    "v na za do od pod nad z s iz k h po pri med brez cez " +
    "prvi prva prvo prvega drugi druga drugo drugega tretji tretja tretje tretjega cetrti peti sesti zadnji zadnja zadnje zadnjega stevilka st " +
    "moj moja moje mojo moj katalog katalogu seznam seznamu shranjene shranjenih letak letaku izdelek izdelka izdelke " +
    "eur evro evra evri evrov euro eura cena ceni ceneje cenejse cenejsi poceni budget proracun najvec max maksimalno " +
    "enako enak enaka isto podobno podobnega druge drugih ostale ostalih naslednje naslednjo stran zadetke moznosti vecje manjse pakiranje " +
    "koliko stane stanejo stal stala stalo stali skupaj skupno skupni znese znesek placam taksen taksna taksno taksni taksne taksnih takih " +
    "teh tej bom bos bomo dodaj dodam kupi kupim vzemi vzamem rabim potrebujem ena eno dva dve tri stiri pet sest sedem osem devet deset " +
    "kos kosa kosov komad komada kom moznost izbira izbiro alternativa alternativo alternative kaksna kaksne kaksnega kaksni kaksnih " +
    "zdaj sedaj zdej cem pocem kej imate imas imajo imamo " +
    // R7-5e: colloquial »(i)mate / maš / mam / rabim / kolko« and »al / oz.« are chat words, never product words.
    "mate mas mam mamo maste rabis rabimo rabite kolko al oz " +
    // "Which" (incl. colloquial kero/ktero) and "pays off most / best value": a ranking of what is shown, not a product.
    "katere katerega kero kera keri kere kerega ktero ktera kteri ktere kterega najbolj najbol splaca splaci splacajo izplaca " +
    "najugodnejse najugodnejsi najugodnejsa najugodnejso najcenejse najcenejsi najcenejsa najcenejso " +
    // Letting a diet go ("v redu, potem pa navadno", "ni treba brez laktoze", "lahko tudi z laktozo").
    // ("navadno" itself is stripped by contentWords only when it names no product: "navadni jogurt" is a product.)
    "redu potem nato treba nujno potrebno pomembno laktozo laktoza glutenom " +
    // Colloquial chat words ("dej ga v moj katalog", "Super, to bom kupil.", "kaj pa drug detergent?"): no product named.
    "dej dejte dajte vrzi spravi super odlicno fajn kupil kupila kupili vzel vzela drug drugacen drugacna drugacno drugacnega " +
    // List framing ("Delam seznam. Pokaži kave v akciji."): the product is what follows.
    "delam delamo pripravljam"
  ).split(/\s+/),
);

/** Product words of a message once constraints, referents and chat verbs are taken out ("vino do 5 €" → ["vino"]). */
export function contentWords(text: string): string[] {
  let f = fold(text).replace(BUDGET, " ").replace(new RegExp(CHEAPER.source, "g"), " ").replace(new RegExp(SAME.source, "g"), " ");
  for (const [re] of DIETS) f = f.replace(new RegExp(re.source, "g"), " ");
  f = f.replace(new RegExp(EXCLUDE.source, "g"), " ").replace(PLAIN_BARE, " ");
  return f
    .split(/[^a-z]+/)
    .filter((w) => w.length >= 3 && !FILLER.has(w));
}

/** A diet, an intolerance or an allergy stated in the message ("brez glutena", "ima celiakijo", "alergičen na oreščke"). */
const INTOLERANCE = /\bceliaki\w*|\bceliak\w*|\bintoleran\w*|\balergi\w*|\balergic\w*|\bne\s+prenes\w*/;
export function statesDiet(text: string): boolean {
  const f = fold(text);
  return INTOLERANCE.test(f) || DIETS.some(([re]) => re.test(f));
}

/**
 * A query without the words of the given diets ("mleko brez laktoze" → "mleko"), for a search that drops a carried
 * diet: the diet words left in the text would still match only diet products. Unchanged when nothing else is left.
 */
export function stripDietWords(query: string, diets: readonly Diet[]): string {
  let f = fold(query);
  for (const [re, d] of DIETS) if (diets.includes(d)) f = f.replace(new RegExp(re.source, "g"), " ");
  f = f.replace(/\s+/g, " ").trim();
  return f || query;
}

/** Does a product name contain one of the message's content words (Slovene inflection: compare stems)? */
export function nameMatches(name: string, words: string[]): boolean {
  const nameWords = fold(name).split(/[^a-z]+/).filter((w) => w.length >= 3);
  const stem = (w: string) => w.slice(0, Math.max(3, w.length - 2));
  return words.some((w) => nameWords.some((n) => w.startsWith(stem(n)) || n.startsWith(stem(w))));
}

/** A product the user names by brand ("od Tuborga", "od nivea gela za prhanje"): brand words + the other words. */
export type NamedReference = { brand: string[]; other: string[] };

// Words of multi-word brand names that are not brands on their own ("Pekarna Pečjak", "SPAR Vital").
const GENERIC_BRAND_WORDS = new Set(
  "pekarna kmetija vinska klet tovarna olja skupina slascice natur vital premium veggie home spar despar interspar".split(" "),
);
let brandWordCache: Set<string> | null = null;
function brandWords(): Set<string> {
  if (brandWordCache) return brandWordCache;
  const out = new Set<string>();
  for (const k of Object.values(allKnowledge())) {
    const b = valueOf(k.brand);
    if (!b) continue;
    for (const w of fold(b).split(/[^a-z]+/)) if (w.length >= 4 && !GENERIC_BRAND_WORDS.has(w)) out.add(w);
  }
  return (brandWordCache = out);
}

/**
 * "Cenejše od X": X when it names a brand. Only a brand makes X one product line; "cenejše od gela za prhanje" names a
 * kind, and hiding every shower gel would hide the answer.
 */
export function cheaperReference(text: string): NamedReference | null {
  const f = fold(text);
  const m = new RegExp(`${CHEAPER.source}[^,.;!?]*?\\bod\\s+([^,.;!?]+)`).exec(f);
  if (!m) return null;
  const words = contentWords(m[m.length - 1]);
  const brands = brandWords();
  // The user's word is the brand or an inflection of it ("tuborga", "nivee"); a brand that merely starts like a common
  // word ("pivo" / Pivovarna) is not.
  const isBrand = (w: string) =>
    [...brands].some((b) => w.startsWith(b) || (b.length >= 5 && w.startsWith(b.slice(0, -1)) && w.length <= b.length + 2));
  const brand = words.filter(isBrand);
  if (!brand.length) return null;
  return { brand, other: words.filter((w) => !brand.includes(w)) };
}

/** "sveže ali trajno mleko", "X al Y", "X proti Y": at least two named sides (product words on each). */
export function eitherOrComparison(text: string): boolean {
  const sides = fold(text).split(/\s+(?:ali|al|vs\.?|proti)\s+/);
  return sides.length >= 2 && sides.every((s) => contentWords(s).length > 0);
}

/** Is this product the named reference? Every brand word matches, and at least half of the other words do. */
export function matchesNamedReference(name: string, ref: NamedReference): boolean {
  if (!ref.brand.length || !ref.brand.every((w) => nameMatches(name, [w]))) return false;
  const hits = ref.other.filter((w) => nameMatches(name, [w])).length;
  return hits >= Math.ceil(ref.other.length / 2);
}

/** Current pack price of an offer (weight-priced offers: of the stated pack), null when unknown. */
export function currentPackCents(offerId: string): number | null {
  const o = getOffer(offerId);
  if (!o) return null;
  const p = getProduct(o.productId);
  return (p ? packPrice(o, p)?.cents : undefined) ?? null;
}

const TOTAL_Q = /\b(koliko|kolk\w*)\b.*\b(stane\w*|stal\w*|je|bo|bi|znese\w*|placa\w*|da)\b|\bskupaj\b|\bskupn\w*\s+(cen|znes|vsot)/;
const ADD_Q = /\b(dodaj\w*|kupi\w*|vzemi|vzamem|rabim|potrebujem)\b/;
const BASKET_REFERENT = /\b(taksn\w*|tist\w*|teh|tega|tej|ta|te|jih|ga|jo|ju)\b/;
const NUMBER_WORDS: Record<string, number> = { en: 1, ena: 1, eno: 1, enega: 1, dva: 2, dve: 2, tri: 3, stiri: 4, pet: 5, sest: 6, sedem: 7, osem: 8, devet: 9, deset: 10 };

/** Pack count the message names ("4 takšni", "dve mleki"); numbers with a unit (€, kg, %) are not counts. */
export function packCount(text: string): number | null {
  // "za štiri osebe", "za 4 ljudi" count people (servings), not packs: "rabim nekaj za večerjo za 4 osebe" is a meal
  // question, not "4 × something" in the basket.
  const f = text.replace(/\b(\d{1,2}|[a-z]+)\s+(oseb\w*|ljudi|clan\w*)\b/g, " ");
  for (const m of f.matchAll(/(?<![\d.,#])(\d{1,2})(?![\d.,])(?!\s*(?:€|%|(?:eur\w*|evr\w*|jur\w*|kg|dag|g|ml|cl|dl|l|x)\b))/g)) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 50) return n;
  }
  for (const w of f.split(/[^a-z]+/)) if (NUMBER_WORDS[w]) return NUMBER_WORDS[w];
  return null;
}

/** Count of one item segment: "2x", "2 x", "x2", "2 kg" (weight), else a plain pack count. */
function itemCount(seg: string): { packs: number; kg?: number } | null {
  const x = /(?<![\d.,])(\d{1,2})\s*x\b|\bx\s*(\d{1,2})(?![\d.,])/.exec(seg);
  if (x) {
    const n = Number(x[1] ?? x[2]);
    return n >= 1 && n <= 50 ? { packs: n } : null;
  }
  const n = packCount(seg);
  if (n !== null) return { packs: n };
  const kg = /(?<![\d.,])(\d{1,2})(?:[.,](\d))?\s*kg\b/.exec(seg);
  if (kg) {
    const v = Number(kg[1]) + (kg[2] ? Number(kg[2]) / 10 : 0);
    if (v > 0 && v <= 50) return { packs: Math.max(1, Math.ceil(v)), kg: v };
  }
  return null;
}

/** Item segments of a quantity question ("2x mleko in 3x jogurt", "5 x jajca, kolk to stane?"); counted = has a count. */
function basketItems(text: string): (BasketItemQuery & { counted: boolean })[] {
  const out: (BasketItemQuery & { counted: boolean })[] = [];
  for (const seg of fold(text).split(/\s*[,;]\s*|\s+(?:in|pa|ter)\s+/)) {
    const words = contentWords(seg).filter((w) => !/^kolk\w*$/.test(w));
    if (!words.length) continue;
    const c = itemCount(seg);
    out.push({ query: words.join(" "), packs: c?.packs ?? 1, ...(c?.kg ? { kg: c.kg } : {}), counted: c !== null });
  }
  return out;
}

/**
 * The products the user names when composing a list ("Napiši mi seznam: mleko in jajca", "dej mi seznam, mleko pa
 * jajca"): one query per item after the word "seznam"; null when the message composes no list of at least two items.
 */
export function listRequestItems(text: string): string[] | null {
  const f = fold(text);
  const m = /\bseznam\w*/.exec(f);
  if (!m) return null;
  const items = basketItems(f.slice(m.index + m[0].length)).map((i) => i.query);
  return items.length >= 2 ? items : null;
}

/**
 * The list the user composed, as basket lines: each named item → the first shown product whose name fits every word
 * of it. Null unless every item has its own product (a partial list would make a later "skupaj" wrong).
 */
export function listBasketLines(items: string[], shown: readonly { productId: string }[]): NonNullable<SessionState["basket"]>["lines"] | null {
  const lines: NonNullable<SessionState["basket"]>["lines"] = [];
  for (const item of items) {
    const words = contentWords(item);
    const hit = shown.find((r) => !lines.some((l) => l.productId === r.productId) && words.every((w) => nameMatches(getProduct(r.productId)?.name ?? "", [w])));
    if (!hit) return null;
    lines.push({ n: lines.length + 1, productId: hit.productId, packs: 1, status: "to_buy", item });
  }
  return lines.length ? lines : null;
}

type BasketLines = NonNullable<SessionState["basket"]>["lines"];

// Generic grammar of changing the open list: remove verbs, and "ne 2, ampak 3" / "raje 3" / "naj bodo 3" / "samo 1".
const BASKET_REMOVE = /\b(odstrani\w*|izbrisi\w*|zbrisi\w*|brez|crtaj\w*|pozabi\w*|vrzi\s+ven|ne\s+rabim|ne\s+potrebujem|ne\s+zelim|ne\s+hocem|ne\s+bom\s+(?:kupil\w*|vzel\w*)|nocem)\b/;
const BASKET_SET = /\b(ampak|raje|naj\s+bod\w*|samo|popravi\w*|spremeni\w*|namesto)\b/;
const SAVED_LIST = /\b(moj\w*\s+katalog\w*|shranjen\w*)\b/;
const EDIT_FILLER = /^(ne|ampak|raje|naj|bodo|bo|samo|popravi\w*|spremeni\w*|namesto|nocem|ne\w*|vrzi|ven|pozabi\w*|crtaj\w*|na)$/;

/** The list line a message points at: a named product / item word, an ordinal, else the line changed last. */
function editTarget(text: string, f: string, lines: BasketLines, state: SessionState): BasketLines[number] | undefined {
  const words = contentWords(text).filter((w) => !EDIT_FILLER.test(w) && !/^\d+$/.test(w));
  if (words.length) {
    const hits = lines.filter((l) => {
      const name = getProduct(l.productId)?.name ?? "";
      return words.every((w) => nameMatches(name, [w]) || (!!l.item && nameMatches(l.item, [w])));
    });
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return hits.find((l) => l.n === state.basket?.lastN || l.productId === state.referents.focusProductId);
    return undefined;
  }
  for (const [re, n] of ORDINALS) {
    if (!re.test(f)) continue;
    return n === -1 ? lines[lines.length - 1] : lines[n - 1];
  }
  const last = lines.find((l) => l.n === state.basket?.lastN) ?? lines.find((l) => l.productId === state.referents.focusProductId);
  return last ?? (lines.length === 1 ? lines[0] : undefined);
}

/**
 * "Odstrani mleko", "brez kruha", "tega ne rabim", "zbriši drugo" / "ne 2, ampak 3", "raje 3", "samo 1": a change to a
 * line of the open list. Disambiguated structurally: it is a list edit only when a list exists and the message
 * points at one of its lines (not when it speaks of the saved-products catalog); the line is set, never added to.
 */
function readBasketEdit(text: string, f: string, state: SessionState): BasketFollowUp | undefined {
  const lines = (state.basket?.lines ?? []).filter((l) => l.status === "to_buy");
  if (!lines.length || SAVED_LIST.test(f)) return undefined;
  if (BASKET_REMOVE.test(f)) {
    const target = editTarget(text, f, lines, state);
    return target ? { includeBasket: true, edit: { kind: "remove", n: target.n } } : undefined;
  }
  if (!BASKET_SET.test(f) || ADD_Q.test(f) || TOTAL_Q.test(f)) return undefined;
  const after = /\bampak\b(.*)$/.exec(f);
  const n = packCount(after ? after[1] : f);
  if (n === null) return undefined;
  const target = editTarget(text, f, lines, state);
  return target ? { includeBasket: true, edit: { kind: "set", n: target.n, packs: n } } : undefined;
}

function readBasketFollowUp(text: string, f: string, state: SessionState, focus: Referent | undefined): BasketFollowUp | undefined {
  const total = TOTAL_Q.test(f);
  const n = packCount(f);
  const items = basketItems(text);
  const counted = items.filter((i) => i.counted).length;
  if (!total && !(ADD_Q.test(f) && (n !== null || counted > 0))) return undefined;
  const words = contentWords(text).filter((w) => !/^kolk\w*$/.test(w));
  const toBuy = (state.basket?.lines ?? []).filter((l) => l.status === "to_buy");
  const includeBasket = toBuy.length > 0 && (/\bskupaj\b|\bskupn/.test(f) || /^\s*(in|pa)\b/.test(f) || /\bse\b/.test(f));
  const shown = state.referents.shown;
  const out: BasketFollowUp = { includeBasket };
  const clean = (i: BasketItemQuery): BasketItemQuery => ({ query: i.query, packs: i.packs, ...(i.kg ? { kg: i.kg } : {}) });
  const pick = includeBasket || !total ? "cheapest" : "rank";
  // "Dodaj še eno mleko" with milk already on the list: more packs of that line ("še" adds, a bare count sets the
  // count), not another (cheapest) milk. Every named word must fit the line's product name, so "še eno kislo mleko"
  // beside sveže mleko is still a new product.
  const line = ADD_Q.test(f) && items.length <= 1 && words.length ? toBuy.filter((l) => words.every((w) => nameMatches(getProduct(l.productId)?.name ?? "", [w]))) : [];
  if (line.length === 1) {
    const offerId = shown.find((r) => r.productId === line[0].productId)?.offerId ?? "";
    const packs = /\bse\b/.test(f) ? line[0].packs + (n ?? 1) : (n ?? line[0].packs);
    out.referent = { productId: line[0].productId, offerId, packs };
    out.includeBasket = true;
    return out;
  }
  // "mleko" on the user's list, then "vzamem eno sveže mleko": the user picks which milk; that choice replaces the
  // line (a shown product that fits every word, else a search), and the rest of the list stays in the total.
  const refined = ADD_Q.test(f) && items.length <= 1 && words.length && !/\bse\b/.test(f)
    ? toBuy.filter((l) => l.item && contentWords(l.item).every((iw) => words.some((w) => nameMatches(w, [iw]))))
    : [];
  if (refined.length === 1) {
    out.includeBasket = true;
    out.replaceLine = refined[0].n;
    const packs = n ?? refined[0].packs;
    const pickShown = shown.find((r) => words.every((w) => nameMatches(getProduct(r.productId)?.name ?? "", [w])));
    if (pickShown) out.referent = { productId: pickShown.productId, offerId: pickShown.offerId, packs };
    else {
      out.addQuery = { query: words.join(" "), packs };
      out.pick = "rank";
    }
    return out;
  }
  if (items.length >= 2 && counted >= 1) {
    out.items = items.slice(0, 10).map(clean);
    out.pick = pick;
  } else if (words.length && (n !== null || counted > 0 || includeBasket)) {
    const one = items.length === 1 ? clean(items[0]) : { query: words.join(" "), packs: n ?? 1 };
    out.addQuery = { ...one, query: words.join(" ") };
    out.pick = pick;
  } else if (!words.length && n !== null) {
    const ref = focus ?? (state.referents.focusProductId ? shown.find((r) => r.productId === state.referents.focusProductId) : undefined) ?? shown[0];
    if (ref && (total || BASKET_REFERENT.test(f))) out.referent = { productId: ref.productId, offerId: ref.offerId, packs: n };
  }
  if (!out.addQuery && !out.items && !out.referent && !out.includeBasket) return undefined;
  return out;
}

/**
 * The open list after a pricing: the priced lines (to_buy) keep their number, the user's word (`item`) and product /
 * pack identity from the previous list; lines the user removed or has at home stay with their status. Lines new or
 * changed vs. the previous list set `lastN`.
 */
export function mergeBasket(prev: SessionState["basket"], priced: readonly { productId: string; packs: number }[], totalCents?: number, budgetCents?: number): NonNullable<SessionState["basket"]> {
  const old = prev?.lines ?? [];
  let next = old.reduce((m, l) => Math.max(m, l.n), 0);
  let lastN = prev?.lastN;
  const lines: BasketLines = [];
  for (const p of priced) {
    const o = old.find((l) => l.productId === p.productId);
    if (o) {
      lines.push({ ...o, packs: p.packs, status: "to_buy" });
      if (o.packs !== p.packs || o.status !== "to_buy") lastN = o.n;
    } else {
      lines.push({ n: ++next, productId: p.productId, packs: p.packs, status: "to_buy" });
      lastN = next;
    }
  }
  for (const o of old) if (o.status !== "to_buy" && !lines.some((l) => l.productId === o.productId)) lines.push({ ...o });
  lines.sort((a, b) => a.n - b.n);
  const budget = budgetCents ?? prev?.budgetCents;
  return { lines, ...(lastN !== undefined && lines.some((l) => l.n === lastN) ? { lastN } : {}), ...(budget ? { budgetCents: budget } : {}), ...(totalCents !== undefined ? { totalCents } : {}) };
}

/** Deterministic reading of a follow-up message against the current state. */
export function interpretFollowUp(text: string, state: SessionState): FollowUp {
  const f = fold(text);
  const out: FollowUp = { kinds: [], constraints: {}, hints: [], noNewQuery: contentWords(text).length === 0, unresolvedReferent: false };
  const shown = state.referents.shown;
  // Product words that relate to nothing in the conversation (not the last query, not a shown product's name).
  const topicWords = contentWords(text).filter((w) => !NOT_A_TOPIC.test(w));
  const lastQuery = state.referents.lastQuery;
  const offTopic =
    topicWords.length > 0 &&
    (!!lastQuery || shown.length > 0) &&
    !(lastQuery && nameMatches(lastQuery, topicWords)) &&
    !shown.some((r) => nameMatches(getProduct(r.productId)?.name ?? "", topicWords));

  // Ordinal referent ("tisti prvi", "drugega", "zadnji"); "še druge" / "druge izdelke" mean "others", not "second".
  if (shown.length) {
    const num = f.match(/(?:#|\bst\.?\s*|\bstevilk\w*\s*)(\d{1,2})\b/);
    let ordinal: number | undefined = num ? Number(num[1]) : undefined;
    if (ordinal === undefined) {
      for (const [re, n] of ORDINALS) {
        const m = f.match(re);
        if (!m) continue;
        const before = f.slice(0, m.index ?? 0);
        if (n === 2 && (/\bse\s*$/.test(before) || /\b(drugi|druge)\s+(izdelk|moznost|zadet|ponudb)/.test(f))) continue;
        ordinal = n;
        break;
      }
    }
    const ref = ordinal !== undefined ? resolveOrdinal(state, ordinal) : undefined;
    if (ref) {
      out.kinds.push("ordinal");
      out.focus = ref;
      const name = getProduct(ref.productId)?.name ?? ref.productId;
      out.hints.push(`Uporabnik se sklicuje na izdelek #${ref.ordinal} iz prejšnjega odgovora: ${name} (productId ${ref.productId}, offerId ${ref.offerId}).`);
    }
  }

  // "Pokaži še druge" → next page of the last query.
  if ((MORE.test(f) || MORE_SIMILAR.test(f)) && !CHEAPER.test(f) && state.referents.lastQuery) {
    const offset = state.referents.lastOffset ?? 0;
    out.kinds.push("more");
    out.more = { query: state.referents.lastQuery, offset };
    out.hints.push(`Uporabnik želi še druge zadetke za "${state.referents.lastQuery}" (naslednja stran od zadetka ${offset}); ne ponavljaj že prikazanih izdelkov.`);
  }

  // "Kaj je cenejše, sveže ali trajno mleko?" compares the products it names: no reference, no ceiling (the either/or
  // question is answered by both prices; a ceiling from an earlier focus rejected the very prices it asks for).
  if (CHEAPER.test(f) && eitherOrComparison(text)) {
    out.hints.push("Uporabnik primerja izdelke, ki jih imenuje v sporočilu (eden ali drugi): poišči vse in povej, kateri je cenejši, s cenami iz rezultata.");
  } else if (CHEAPER.test(f)) {
    // "Enako, ampak ceneje" / "kaj cenejšega od skute?" → cheaper alternative to a known product; its price is a ceiling.
    out.kinds.push("cheaper");
    const words = contentWords(text);
    const named = words.length ? shown.find((r) => nameMatches(getProduct(r.productId)?.name ?? "", words)) : undefined;
    const focused = state.referents.focusProductId ? shown.find((r) => r.productId === state.referents.focusProductId) : undefined;
    // "Kaj cenejšega od kave?" while wines are shown: the anchor is the named product, not the old focus.
    const anchor = out.focus ?? named ?? (offTopic ? undefined : (focused ?? (words.length === 0 || SAME.test(f) ? shown[0] : undefined)));
    if (anchor) {
      out.focus ??= anchor;
      const ceilingCents = currentPackCents(anchor.offerId);
      out.cheaper = { anchor, ceilingCents };
      const name = getProduct(anchor.productId)?.name ?? anchor.productId;
      out.hints.push(
        `Uporabnik želi cenejšo alternativo izdelku ${name} (productId ${anchor.productId}${ceilingCents !== null ? `, cena ${formatPrice(ceilingCents)}` : ""}). ` +
          "Pokaži samo izdelke s ceno NIŽJO od te; če cenejšega ni, to iskreno povej. Ne govori o prihodnjih akcijah.",
      );
    } else if (offTopic || (shown.length === 0 && words.length > 0)) {
      const ref = cheaperReference(text);
      if (ref) out.cheaperThan = ref;
      out.hints.push(
        "Uporabnik želi cenejšo možnost izdelka, ki ga imenuje v sporočilu (ne prej prikazanih); poišči ga s search_products in find_alternatives." +
          (ref
            ? " Cenejše pomeni nižjo ceno pakiranja od imenovanega izdelka; izdelka z višjo ceno pakiranja ne predlagaj kot cenejšega, tudi če je cenejši na kg ali l (to lahko omeniš le kot dodatno informacijo)."
            : ""),
      );
    } else {
      out.hints.push("Uporabnik želi cenejšo možnost od prej prikazanih; uporabi find_alternatives ali search_products.");
    }
  }

  // Budget ("naj bo do 10 evrov").
  const b = f.match(BUDGET);
  if (b) {
    const cents = parseEuroCents(b[1] ?? b[2]);
    if (cents > 0) {
      out.kinds.push("budget");
      out.constraints.budgetCents = cents;
      out.hints.push(`Proračun uporabnika: ${formatPrice(cents)}.`);
    }
  } else if (LIFT_BUDGET.test(f)) {
    out.liftBudget = true;
    out.hints.push("Uporabnik je odpravil cenovno omejitev: pokaži izdelke ne glede na ceno.");
  }

  // Diet.
  const diets = DIETS.filter(([re]) => re.test(f)).map(([, d]) => d);
  if (diets.length) {
    out.kinds.push("diet");
    out.constraints.diet = [...new Set([...(state.constraints.diet ?? []), ...diets])];
    out.hints.push(`Prehranske omejitve: ${out.constraints.diet.join(", ")} (preveri na izdelku; če podatka ni, to povej).`);
  }
  // The user lets a diet go ("potem pa navadno", "lahko tudi z laktozo"): the next search is without it.
  const held = out.constraints.diet ?? state.constraints.diet ?? [];
  const dropped = DIET_DROPS.filter(([re, d]) => held.includes(d) && re.test(f)).map(([, d]) => d);
  if (dropped.length) {
    out.kinds.push("diet");
    out.constraints.diet = held.filter((d) => !dropped.includes(d));
    out.hints.push(`Uporabnik ne želi več omejitve »${dropped.map((d) => DIET_LABEL[d]).join(", ")}«: išči brez nje.`);
  }

  // Exclusions ("brez arašidov", "ne maram čebule").
  const excl: string[] = [];
  for (const m of f.matchAll(EXCLUDE)) {
    const term = m[1];
    if (!NOT_EXCLUDABLE.test(term)) excl.push(term);
  }
  if (excl.length) {
    out.kinds.push("exclude");
    out.constraints.excludeTerms = [...new Set([...(state.constraints.excludeTerms ?? []), ...excl])];
    out.hints.push(`Izključi izdelke z: ${out.constraints.excludeTerms.join(", ")}.`);
  }

  // Pack size correction ("ne, mislil sem večje pakiranje").
  if (SMALLER.test(f)) {
    out.kinds.push("smaller_pack");
    out.constraints.preferLargerPack = false;
    out.hints.push("Uporabnik želi manjše pakiranje.");
  } else if (LARGER.test(f) && !/\bvec\s+(izdelk|moznost|zadet)/.test(f)) {
    out.kinds.push("larger_pack");
    out.constraints.preferLargerPack = true;
    const anchor = out.focus ?? shown.find((r) => r.productId === state.referents.focusProductId) ?? shown[0];
    if (anchor) out.focus ??= anchor;
    out.hints.push(`Uporabnik želi večje pakiranje${anchor ? ` izdelka ${getProduct(anchor.productId)?.name ?? anchor.productId} (productId ${anchor.productId})` : ""}; poišči isti ali podoben izdelek v večjem pakiranju (find_alternatives / search_products).`);
  }

  // Quantity / total ("koliko stanejo 4 takšni?", "in 1 zobno pasto, koliko je skupaj?", "dodaj 2 toaletna papirja").
  const edit = readBasketEdit(text, f, state);
  const basket = edit ?? readBasketFollowUp(text, f, state, out.focus);
  if (edit) delete out.constraints.excludeTerms; // "brez kruha" on a list line removes the line, it is no dietary exclusion
  if (basket) {
    out.kinds.push("basket");
    out.basket = basket;
    if (basket.referent && !out.focus) out.focus = shown.find((r) => r.productId === basket.referent!.productId);
    out.hints.push("Uporabnik sprašuje po ceni več kosov ali skupnem znesku: zneske povej SAMO iz rezultata price_basket (total_cents, regular_total_cents, savings_cents); ne računaj sam. Vse izdelke iz košarice pokaži z ⟦products:…⟧.");
  }

  // Client action on the referred product ("shrani tisti prvi", "odstrani ga", "pokaži ga v letaku").
  if (!out.focus && out.noNewQuery && (SAVE.test(f) || REMOVE.test(f)) && REFERENT.test(f)) {
    // "Shrani ga" — the product in focus, or the only one shown.
    const anchor = (state.referents.focusProductId ? shown.find((r) => r.productId === state.referents.focusProductId) : undefined) ?? (shown.length === 1 ? shown[0] : undefined);
    if (anchor) {
      out.kinds.push("ordinal");
      out.focus = anchor;
      out.hints.push(`Uporabnik se sklicuje na izdelek ${getProduct(anchor.productId)?.name ?? anchor.productId} (productId ${anchor.productId}, offerId ${anchor.offerId}).`);
    }
  }
  if (out.focus && !out.basket) {
    const action = REMOVE.test(f) ? "remove" : SAVE.test(f) ? "save" : LEAFLET.test(f) ? "open_leaflet" : undefined;
    if (action) out.action = action;
  } else if (!out.focus && out.noNewQuery && (REFERENT.test(f) || ORDINALS.some(([re]) => re.test(f))) && !out.more && !out.kinds.length) {
    out.unresolvedReferent = true;
  }

  // »Cena ni pomembna.« lifts the cap on the same topic: its own words name no new product.
  const onlyLift = !!out.liftBudget && contentWords(f.replace(new RegExp(LIFT_BUDGET.source, "g"), " ")).filter((w) => !NOT_A_TOPIC.test(w)).length === 0;
  if (offTopic && !onlyLift && !out.focus && !out.more && !out.basket && !REFERENT.test(f)) out.newTopic = true;
  // "bio" is a wish for one kind of product ("bio jajca"), not a diet of the user: a new topic drops it unless repeated.
  const diet = out.constraints.diet ?? state.constraints.diet;
  if (out.newTopic && diet?.includes("organic") && !diets.includes("organic")) out.constraints.diet = diet.filter((d) => d !== "organic");
  return out;
}

/** Apply the deterministic follow-up to the state (version unchanged; the engine bumps v on commit). */
export function applyFollowUp(state: SessionState, fu: FollowUp): SessionState {
  const kept = { ...state.constraints };
  const referents = { ...state.referents };
  if (fu.newTopic) {
    for (const k of TOPIC_CONSTRAINTS) delete kept[k];
    delete referents.focusProductId;
    delete referents.seen;
  }
  if (fu.liftBudget) delete kept.budgetCents;
  // A list follow-up keeps the session budget even when the topic words moved on (it lives on the list too).
  else if (fu.basket && kept.budgetCents === undefined && fu.constraints.budgetCents === undefined && state.basket?.budgetCents) kept.budgetCents = state.basket.budgetCents;
  const next: SessionState = { ...state, constraints: { ...kept, ...fu.constraints }, referents };
  if (state.basket) {
    next.basket = { ...state.basket, lines: state.basket.lines.map((l) => ({ ...l })) };
    if (fu.liftBudget) delete next.basket.budgetCents;
    const edit = fu.basket?.edit;
    const line = edit ? next.basket.lines.find((l) => l.n === edit.n) : undefined;
    if (edit && line) {
      if (edit.kind === "remove") line.status = "removed";
      else line.packs = edit.packs;
      next.basket.lastN = line.n;
      delete next.basket.totalCents; // stale until the list is priced again
    }
  }
  if (fu.focus) next.referents.focusProductId = fu.focus.productId;
  if (fu.more) next.referents.lastOffset = fu.more.offset;
  return next;
}

/** The previous question asked where a product is printed ("Na kateri strani je …", "Kje v katalogu najdem …"). */
const PAGE_Q = /\bna\s+k\w*\s+strani\b|\bkje\s+(?:v|na)\s+(?:katalog|letak)\w*|\bkje\b.*\b(?:katalog|letak)\w*|\bstran\w*\s+(?:katalog|letak)\w*/;
/** An elliptical follow-up that names only a new product: "Pa trajno mleko?", "In jogurt?", "Kaj pa maslo?", "Maslo pa?". */
const ELLIPTIC = /^\s*(?:pa|in|kaj\s+pa|pa\s+se|in\s+pa|kaj\s+pa\s+je\s+(?:s|z))\s+\S|\s(?:pa|pa\s+se)\s*\??\s*$/;
/** A follow-up that asks its own question keeps it ("Pa koliko stane maslo?"). */
const OWN_QUESTION = /\b(koliko|kolk\w*|stane|cena|cen[aeiou]|kdaj|velja|do\s+kdaj|popust|akcij\w*|cenej\w*|primerjaj|recept\w*)\b/;

/**
 * The aspect an elliptical follow-up carries over from the previous user question. Today only "page": after
 * "Na kateri strani je sveže mleko?", "Pa trajno mleko?" asks for the page of the UHT milk, not its price.
 */
export function carriedAspect(previousUser: string | undefined, text: string): "page" | null {
  if (!previousUser) return null;
  const f = fold(text);
  if (!ELLIPTIC.test(f) || OWN_QUESTION.test(f) || MORE.test(f) || contentWords(text).length > 4) return null;
  return PAGE_Q.test(fold(previousUser)) ? "page" : null;
}

/** The user's word is a catalog brand or an inflection of it ("milka", "tuborga"); see cheaperReference. */
function isBrandWord(w: string): boolean {
  return [...brandWords()].some((b) => w.startsWith(b) || (b.length >= 5 && w.startsWith(b.slice(0, -1)) && w.length <= b.length + 2));
}

/** A follow-up that names only another brand, with the product kind it carries over ("čokolado" + "Milka"). */
export type BrandFollowUp = { brand: string[]; kind: string[]; kindLabel: string; brandLabel: string };

/** The original spelling of folded words in a text ("cokolado" → "čokolado"), in the text's order. */
function originalWords(text: string, words: string[]): string {
  const tokens = text.split(/[^\p{L}\d]+/u).filter(Boolean);
  return tokens.filter((t) => words.includes(fold(t))).join(" ") || words.join(" ");
}

/**
 * "Imate čokolado Lindt?" → "Pa Milka?": an elliptical follow-up whose product words are all brand words keeps the kind
 * of product the conversation is about (Milka chocolate, not Milka biscuits). The kind is the non-brand product words of
 * the previous question (kept to those a shown product or the last query also names, when any do), else of the last
 * query, else of the focus product's name. Null when the message names a kind itself or no kind is known.
 */
export function brandFollowUp(previousUser: string | undefined, text: string, state: SessionState): BrandFollowUp | null {
  const f = fold(text);
  if (!ELLIPTIC.test(f) || MORE.test(f)) return null;
  const words = contentWords(text).filter((w) => !NOT_A_TOPIC.test(w));
  if (!words.length || !words.every(isBrandWord)) return null;
  const shownNames = state.referents.shown.map((r) => getProduct(r.productId)?.name ?? "");
  const lastQuery = state.referents.lastQuery ?? "";
  const known = (w: string) => shownNames.some((n) => nameMatches(n, [w])) || (!!lastQuery && nameMatches(lastQuery, [w]));
  const kindOf = (source: string): string[] => {
    const all = contentWords(source).filter((w) => !NOT_A_TOPIC.test(w) && !isBrandWord(w));
    const confirmed = all.filter(known);
    return confirmed.length ? confirmed : all;
  };
  const focusName = state.referents.focusProductId ? (getProduct(state.referents.focusProductId)?.name ?? "") : "";
  const sources = [previousUser ?? "", lastQuery, focusName];
  for (const source of sources) {
    const kind = kindOf(source);
    if (kind.length) return { brand: words, kind, kindLabel: originalWords(source, kind), brandLabel: originalWords(text, words) };
  }
  return null;
}

/** Remember the query of a fresh product search (offset 0) so "pokaži še druge" can page through it. */
export function rememberQuery(state: SessionState, query: string, offset = 0): SessionState {
  return { ...state, referents: { ...state.referents, lastQuery: chatQuery(query), lastOffset: offset } };
}

/** R7-5e: chat verbs that are never product words: (i)mate, (i)maš, mam, rabim, kolko (koliko). */
const CHAT_VERBS = new Set(
  "imate imas imamo imajo imata mate mas mam mamo maste rabim rabis rabimo rabite kolko koliko".split(" "),
);
/** R7-5d: »A ali/al/oz. B« links two products; »bolj / manj / ceneje / cenejši / poceni« there asks which is cheaper. */
const OR_WORDS = new Set(["ali", "al", "oz"]);
const COMPARATIVES = /^(?:bolj|manj|ceneje|cenej(?:si|se|sa|so|sega|sem|sih)|poceni|dražj\w*|drazj\w*|draze|dražje)$/;

/**
 * A product query without colloquial chat verbs (»lindt čokolada mate« → »lindt čokolada«, »a je …«), and, when it
 * links two products with »ali / al / oz.«, without the link and the comparative words (»cenejši Paloma al Violeta« →
 * »Paloma Violeta«). Comparatives of a cheaper-than / budget phrase (»cenejše od X«, »manj kot 3 €«) stay: the search
 * reads them. Unchanged when nothing would be left.
 */
export function chatQuery(query: string): string {
  const tokens = query.split(/\s+/).filter(Boolean);
  const bare = (t: string) => fold(t).replace(/[^a-z0-9]/g, "");
  const words = tokens.map(bare);
  const linked = words.some((w, i) => OR_WORDS.has(w) && i > 0 && i < words.length - 1);
  const kept = tokens.filter((_, i) => {
    const w = words[i];
    if (CHAT_VERBS.has(w)) return false;
    // »a je …« / »a mate …«: the question particle at the start.
    if (i === 0 && w === "a" && tokens.length > 1) return false;
    if (w === "je" && i <= 1 && words[0] === "a") return false;
    if (w === "al" || w === "oz") return false;
    if (linked && w === "ali") return false;
    if (linked && COMPARATIVES.test(w) && !["od", "kot"].includes(words[i + 1] ?? "")) return false;
    return true;
  });
  const out = kept.join(" ").replace(/^[,.;:!?\s]+|[,;:\s]+$/g, "").trim();
  return out || query.trim();
}

// ---------------------------------------------------------------- prompt rendering

const DIET_LABEL: Record<Diet, string> = { vegetarian: "vegetarijansko", vegan: "vegansko", lactose_free: "brez laktoze", gluten_free: "brez glutena", organic: "bio" };

/** The diet's own word in an answer (folded). */
const DIET_WORD: Record<Diet, string> = { vegetarian: String.raw`vegetarijan\w*`, vegan: String.raw`vegan\w*`, lactose_free: String.raw`laktoz\w*`, gluten_free: String.raw`gluten\w*`, organic: String.raw`(?:bio|eko)\w*` };
const NEGATION = String.raw`(?:\bni\b|\bniso\b|\bnima\w*|\bne\b|\bnisem\b|\bnobe\w*|\bnavadn\w*)`;

/**
 * A search that dropped a diet carried over from an earlier turn (nothing met it): the answer must say plainly that the
 * products shown do NOT meet it. True when the folded answer has the diet's word next to a negation in one sentence.
 */
export function saysNotDiet(answer: string, diets: readonly Diet[]): boolean {
  const f = fold(answer);
  return diets.every((d) => {
    const w = DIET_WORD[d];
    return new RegExp(String.raw`${NEGATION}[^.!?\n]{0,80}\b${w}|\b${w}[^.!?\n]{0,60}${NEGATION}`).test(f);
  });
}

/** The engine's note when the answer did not say it (see saysNotDiet). */
export function dietRelaxedNote(diets: readonly Diet[]): string {
  const labels = diets.map((d) => `»${DIET_LABEL[d]}«`).join(" in ");
  return `Izdelkov z oznako ${labels} med ponudbami ni, zato so prikazani izdelki brez te omejitve – te oznake nimajo.`;
}

/** Hint for the model when the prefetch dropped a carried-over diet. */
export function dietRelaxedHint(diets: readonly Diet[]): string {
  const labels = diets.map((d) => DIET_LABEL[d]).join(", ");
  return `Izdelkov z omejitvijo »${labels}« med ponudbami ni, zato je predhodno iskanje izvedeno BREZ te omejitve. Prikazani izdelki NISO ${labels}: to v odgovoru jasno povej in jih nikoli ne opiši kot ${labels}.`;
}

/**
 * R7-3: hint when the turn ADDS a diet ("Pa brez laktoze?") and the prefetch search with it found nothing. The search
 * was already run, so the answer says so for the whole catalog, names the closest products in one line (prices
 * already shown are not repeated) and never offers to run that search.
 */
export function dietNoneHint(diets: readonly Diet[]): string {
  const labels = diets.map((d) => DIET_LABEL[d]).join(", ");
  return `Iskanje z omejitvijo »${labels}« je že izvedeno po vseh ponudbah v katalogu in ni našlo ničesar. Povej to za cel katalog (npr. »V katalogu ni <izdelka> z oznako ${labels}.«), ne le za prej prikazane izdelke, in ne preverjaj jih posamično. Nato v eni vrstici navedi najbližje možnosti (po imenu; cen, ki so že bile povedane, ne ponavljaj) z opombo, da niso ${labels}. Ne ponujaj iskanja, ki je že izvedeno.`;
}

/**
 * S5 Change 4 — one shown product's facts for the per-turn context: pack, price (as the offer prints it), regular price,
 * discount, unit price and status. `known` is what the turn ledger seeded for it (TurnLedger.addKnownOffer: the same
 * offer, today's replacement, or null when it expired with nothing in its place), so every number rendered here is a
 * ledger fact and may be quoted again without a new tool call ("katero se najbolj splača?").
 */
export function describeKnownOffer(
  shown: { productId: string; offerId: string },
  known: { productId: string; offerId: string } | null,
  opts: { archive?: boolean; onList?: boolean } = {},
): string {
  const p = getProduct(shown.productId);
  const parts: string[] = [];
  const pack = p?.packSize || (p?.quantity ? `${p.quantity.amount} ${p.quantity.unit}` : "");
  if (pack) parts.push(pack);
  const o = known ? getOffer(known.offerId) : undefined;
  const kp = known ? getProduct(known.productId) : undefined;
  if (!known || !o || !kp) {
    parts.push("ponudba je potekla, cena ni znana");
  } else {
    const per = o.priceUnit === "kg" ? "/kg" : o.priceUnit === "100g" ? "/100 g" : "";
    let price = `cena ${formatPrice(o.priceCents)}${per}`;
    if (o.regularPriceCents !== null) price += `, redno ${formatPrice(o.regularPriceCents)}${per}`;
    if (o.discountPercent !== null) price += `, -${o.discountPercent} %`;
    parts.push(price);
    const u = unitPrice(o, kp);
    if (u && !(o.priceUnit === "kg" && u.per === "kg" && u.cents === o.priceCents)) parts.push(`${formatPrice(u.cents)}/${u.per}`);
    if (o.conditions.spPlusRequired) parts.push("s kartico SPAR plus");
    const w = offerWindow(o);
    parts.push(opts.archive ? `arhivska ponudba${w ? ` (do ${formatDate(w.to)})` : ""}` : `velja${w ? ` do ${formatDate(w.to)}` : ""}`);
    if (known.offerId !== shown.offerId) parts.push(`zdaj offerId ${known.offerId}${known.productId !== shown.productId ? `, productId ${known.productId}` : ""}`);
  }
  if (opts.onList) parts.push("na seznamu");
  return parts.join(" · ");
}

/**
 * Compact Slovenian rendering for the per-turn context (not cached). Empty string when there is nothing to say.
 * `shownDetails` (productId → describeKnownOffer line) adds each shown product's ledger facts.
 */
export function renderStateForPrompt(state: SessionState, shownDetails?: Record<string, string>): string {
  const lines: string[] = [];
  const c = state.constraints;
  if (state.goal) lines.push(`Cilj pogovora: ${state.goal.kind} — ${state.goal.summary}`);
  if (state.referents.shown.length) {
    const items = state.referents.shown.map((r) => {
      const d = shownDetails?.[r.productId];
      return `#${r.ordinal} ${getProduct(r.productId)?.name ?? r.productId} (productId ${r.productId}, offerId ${r.offerId})${d ? ` — ${d}` : ""}`;
    });
    lines.push(shownDetails ? `Prej prikazani izdelki (cene so dejstva; za primerjavo jih uporabi brez novega iskanja):\n${items.map((i) => `- ${i}`).join("\n")}` : `Prej prikazani izdelki: ${items.join("; ")}`);
  }
  if (state.referents.focusProductId) lines.push(`Izdelek v fokusu: ${getProduct(state.referents.focusProductId)?.name ?? state.referents.focusProductId} (productId ${state.referents.focusProductId})`);
  if (state.referents.lastQuery) lines.push(`Zadnje iskanje: "${state.referents.lastQuery}" (offset ${state.referents.lastOffset ?? 0})`);
  const cons: string[] = [];
  if (c.budgetCents !== undefined) cons.push(`proračun ${formatPrice(c.budgetCents)}`);
  if (c.servings !== undefined) cons.push(`porcij: ${c.servings}`);
  if (c.diet?.length) cons.push(c.diet.map((d) => DIET_LABEL[d]).join(", "));
  if (c.excludeTerms?.length) cons.push(`brez: ${c.excludeTerms.join(", ")}`);
  if (c.excludeProductIds?.length) cons.push(`izključeni izdelki: ${c.excludeProductIds.join(", ")}`);
  if (c.preferLargerPack !== undefined) cons.push(c.preferLargerPack ? "raje večje pakiranje" : "raje manjše pakiranje");
  if (c.banner) cons.push(`trgovina: ${c.banner}`);
  if (cons.length) lines.push(`Omejitve: ${cons.join("; ")}`);
  if (state.basket?.lines.length) {
    lines.push(`Seznam: ${state.basket.lines.map((l) => `${l.n}) ${getProduct(l.productId)?.name ?? l.productId} ×${l.packs} [${l.status}]`).join("; ")}`);
    const b = state.basket;
    const budget = c.budgetCents ?? b.budgetCents;
    if (b.totalCents !== undefined) {
      const diff = budget ? (b.totalCents <= budget ? `, ostane ${formatPrice(budget - b.totalCents)} od proračuna ${formatPrice(budget)}` : `, ${formatPrice(b.totalCents - budget)} nad proračunom ${formatPrice(budget)}`) : "";
      lines.push(`Skupaj za seznam (zadnji izračun price_basket za postavke [to_buy]): ${formatPrice(b.totalCents)}${diff}. Po vsaki spremembi seznama znova pokliči price_basket; zneskov ne računaj sam.`);
    }
  }
  if (state.summary) lines.push(`Povzetek: ${state.summary}`);
  return lines.join("\n");
}
