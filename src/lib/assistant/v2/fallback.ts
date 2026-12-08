/**
 * C4 — degraded mode. When the model is not configured, unavailable, over quota, out of time or its answer failed
 * validation twice, the turn is answered deterministically from the prefetch result (a real tool result), with the
 * same "Omejen način" notices as V1. Nothing here is invented: every number comes from a tool result / the clock.
 */
import { formatDate, formatPrice } from "@/lib/catalog";
import type { ChatAction, MessageBlock } from "@/lib/types";
import type { ToolResult } from "./contracts";
import { contentWords } from "./words";

export type FallbackReason = "not_configured" | "unavailable" | "rejected" | "quota" | "timeout";

/** Same wording as the V1 route (src/app/api/chat/route.ts) so both engines read alike. */
export const FALLBACK_NOTICE: Record<FallbackReason, string> = {
  not_configured: "Jezikovni model ni nastavljen, zato odgovarjam v omejenem načinu.",
  unavailable: "Jezikovni model trenutno ni na voljo, zato odgovarjam v omejenem načinu.",
  rejected: "Odgovor jezikovnega modela ni prestal preverjanja, zato odgovarjam v omejenem načinu.",
  quota: "Dosežena je omejitev pogovorov z jezikovnim modelom, zato odgovarjam v omejenem načinu.",
  timeout: "Jezikovni model se ni odzval pravočasno, zato odgovarjam v omejenem načinu.",
};

/** A product the answer is about (referent for "tisti prvi", "2 kosa"), with or without a card. */
export type Shown = { productId: string; offerId: string };
/** A deterministic answer the engine composed from this turn's tool results (meal, basket totals, refusals, expiry). */
export type Composed = { text: string; blocks: MessageBlock[]; shown: Shown[] };

export type FallbackAnswer = {
  text: string;
  blocks: MessageBlock[];
  contextProductIds: string[];
  notice: string;
  actions?: ChatAction[];
  /** Referents of the answer when they differ from the cards (an expired offer: no card, still "ta akcija"). */
  referents?: Shown[];
};

/** What the deterministic follow-up reading (state.ts interpretFollowUp) resolved for this turn. */
export type FallbackFollowUp = {
  /** "Shrani tisti prvi" but no product is shown/in focus: ask which one instead of searching the literal words. */
  unresolvedReferent?: boolean;
  /** Products shown in earlier turns of this conversation (false: do not point the user to a list that is not there). */
  hasShown?: boolean;
  /** A client action on a resolved product ("shrani ga", "odstrani drugega", "pokaži ga v letaku"). */
  action?: { type: ChatAction["type"]; productId: string; offerId: string; name: string };
};

export type FallbackInput = {
  reason: FallbackReason;
  asOf: string;
  /** The deterministic prefetch of this turn (null = nothing was looked up, e.g. a greeting). */
  prefetch: ToolResult<unknown> | null;
  /** True when the prefetch had to include expired offers because nothing is valid on asOf. */
  expiredOnly?: boolean;
  /** Next catalog known to the engine (used when the tool hint carries none). */
  nextCatalog?: { title: string; validFrom: string; validTo: string } | null;
  followUp?: FallbackFollowUp;
  /** Answer composed by the engine from this turn's tool results; used as is. */
  composed?: Composed | null;
  /** Archive mode: no catalog is valid; results come from expired catalogs and are never called current. */
  archive?: boolean;
  /**
   * Read the search match signals (match_quality, match.confident): rows that are not a confident match are worded as
   * the closest hits, never as the requested product. Off by default: the legacy pipeline's wording is frozen.
   */
  matchAware?: boolean;
};

/** Archive mode, a current-only lookup answered unavailable. */
export const ARCHIVE_UNAVAILABLE_TEXT = "Trenutno ni veljavnega kataloga, zato tega ne morem preveriti s trenutnimi cenami. Lahko pa poiščem izdelek v zadnjem arhivskem katalogu – napiši, kaj iščeš.";

/** An unresolved "tisti prvi" / "ga": ask (a question, not a statement); offer the shown list only when there is one. */
export const UNRESOLVED_REFERENT_TEXT = "Napiši ime izdelka ali ga izberi med prikazanimi. Na kateri izdelek misliš?";
/** Nothing shown yet (R7-5f): one opening, ending with the question; no catalog talk, so no archive notice follows. */
export const UNRESOLVED_REFERENT_NONE_SHOWN_TEXT = "Ne vidim še, kateri izdelek imaš v mislih – napiši ime izdelka ali znamke. Na kateri izdelek misliš?";

const ACTION_TEXT: Record<ChatAction["type"], (name: string) => string> = {
  save: (n) => `Izdelek ${n} sem dodal med shranjene izdelke.`,
  remove: (n) => `Izdelek ${n} sem odstranil iz shranjenih izdelkov.`,
  open_leaflet: (n) => `Odpiram letak z izdelkom ${n}.`,
};

/** "Kislo mleko 3,2 % m. m., 180 g (Zelene Doline)": catalog name, pack and brand (no price, no offer data). */
export function actionProductLabel(p: { name: string; brand?: string | null; packSize?: string | null }): string {
  const pack = p.packSize?.trim() && !p.name.includes(p.packSize.trim()) ? `, ${p.packSize.trim()}` : "";
  const brand = p.brand?.trim() && !p.name.toLowerCase().includes(p.brand.trim().toLowerCase()) ? ` (${p.brand.trim()})` : "";
  return `${p.name}${pack}${brand}`;
}

const DONE_TEXT: Record<ChatAction["type"], (label: string) => string> = {
  save: (l) => `${l} sem dodal v Moj katalog.`,
  remove: (l) => `${l} sem odstranil iz Mojega kataloga.`,
  open_leaflet: (l) => `Odpiram letak z izdelkom ${l}.`,
};

/**
 * R6-2: the confirmation of the actions a turn carried out, for a live answer that ended with no text (the model wrote
 * only directives). Built from the executed actions and the catalog product only; null when no action names a
 * catalog product (the caller then answers with the deterministic fallback).
 */
export function actionsDoneText(actions: ChatAction[], product: (id: string) => { name: string; brand?: string | null; packSize?: string | null } | undefined): string | null {
  const lines: string[] = [];
  for (const a of actions) {
    const p = product(a.productId);
    if (!p) continue;
    const line = DONE_TEXT[a.type](actionProductLabel(p));
    if (!lines.includes(line)) lines.push(line);
  }
  return lines.length ? lines.join(" ") : null;
}

const MAX_CARDS = 5;

type Hint = { next_catalog?: { title?: unknown; valid_from?: unknown; valid_to?: unknown } | null };

function nextFrom(input: FallbackInput): { title: string; validFrom: string; validTo: string } | null {
  const p = input.prefetch;
  if (p && !p.ok && p.hint && typeof p.hint === "object") {
    const n = (p.hint as Hint).next_catalog;
    if (n && typeof n.title === "string" && typeof n.valid_from === "string" && typeof n.valid_to === "string") {
      return { title: n.title, validFrom: n.valid_from, validTo: n.valid_to };
    }
  }
  return input.nextCatalog ?? null;
}

const MONTHS_GEN = ["januarja", "februarja", "marca", "aprila", "maja", "junija", "julija", "avgusta", "septembra", "oktobra", "novembra", "decembra"];

/** "2026-11-03" → "3. novembra 2026" (dates without a card are written out, never as a bare numeric date). */
export function longDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return formatDate(iso);
  return `${Number(m[3])}. ${MONTHS_GEN[Number(m[2]) - 1] ?? ""} ${m[1]}`;
}

export function nextCatalogText(next: { title: string; validFrom: string; validTo: string } | null): string {
  return next ? `Naslednji katalog, ${next.title}, velja od ${longDate(next.validFrom)} do ${longDate(next.validTo)}.` : "";
}

type PreviousOffer = { name: string; title: string; validTo: string };

/** The product's last ended offer from the tool hint (validity facts only), if the hint carries one. */
function previousOfferFrom(input: FallbackInput): PreviousOffer | null {
  const p = input.prefetch;
  const h = p && !p.ok && p.hint && typeof p.hint === "object" ? (p.hint as { previous_offer?: { name?: unknown; title?: unknown; valid_to?: unknown } | null }).previous_offer : null;
  return h && typeof h.name === "string" && typeof h.title === "string" && typeof h.valid_to === "string" ? { name: h.name, title: h.title, validTo: h.valid_to } : null;
}

/**
 * "unavailable" with scope "product": other catalogs may be current, only this product has no current offer. Names its
 * last ended offer (catalog + end date) and the next catalog when known. Never "all offers expired".
 */
export function productNoCurrentOfferText(prev: PreviousOffer | null, next: { title: string; validFrom: string; validTo: string } | null): string {
  const plain = prev ? prev.name.replace(/\s+\d.*$/, "").trim() || prev.name : "";
  const head = prev
    ? `${plain} je bil v akciji v katalogu ${prev.title} do ${longDate(prev.validTo)}; trenutno ni v akciji.`
    : "Za ta izdelek trenutno ni veljavne ponudbe v katalogih.";
  return next ? `${head} ${nextCatalogText(next)}` : head;
}

function isProductScope(input: FallbackInput): boolean {
  const p = input.prefetch;
  return !!p && !p.ok && !!p.hint && typeof p.hint === "object" && (p.hint as { scope?: unknown }).scope === "product";
}

function nothingActiveText(asOf: string, next: { title: string; validFrom: string; validTo: string } | null): string {
  const head = `Na današnji dan (${longDate(asOf)}) ne velja nobena ponudba iz katalogov – vse so že potekle.`;
  return next ? `${head} ${nextCatalogText(next)}` : head;
}

/** "Ponudba za X je potekla – veljala je do D." (+ the next catalog, + an offer to look for an alternative). No card. */
export function expiredText(name: string, validTo: string, next: { title: string; validFrom: string; validTo: string } | null): string {
  // Without the pack spec ("3,5 % m. m.", "1 l"): with no card beside it, a bare number reads like a price or a date.
  const plain = name.replace(/\s+\d.*$/, "").trim() || name;
  const parts = [`Ponudba za ${plain} je potekla – veljala je do ${longDate(validTo)}.`];
  if (next) parts.push(nextCatalogText(next));
  parts.push("Če želiš, poiščem podoben izdelek, ki je v akciji zdaj.");
  return parts.join(" ");
}

/** Sale words a search may report as unmatched ("znižane", "v akcij"): they ask for offers, they name no product. */
const DEAL_WORD = /^(znizan|akcij|popust|ponudb|ugodn|pocen|pocem|prihran|cenej|najcen)\w*$/;
/** Amounts and units ("dva litra pa pol", "kila", "paket"): how much, not which product. */
const QTY_WORD = /^(pol|polovic\w*|lit(er|ra|ri|re|rov)|kil[aoe]?|kilogram\w*|gram\w*|deci|dag|paket\w*|pak|kos|kosa|kosi|kosov|\d+\w*)$/;
/** Product words of a phrase: chat verbs, colloquial filler, sale and amount words removed ("dodaj drugo", "pocem" → none). */
function productWords(phrase: string): string[] {
  return contentWords(phrase).filter((w) => !DEAL_WORD.test(w) && !QTY_WORD.test(w));
}

/**
 * Search terms the tool reported as matching nothing (dropped_terms with reason no_match), without the words that name
 * no product: a timed-out "tuborg pocem" found Tuborg; "pocem" is not a product the catalog lacks.
 */
function noMatchTerms(data: unknown): string[] {
  const d = (data as { dropped_terms?: { term?: unknown; reason?: unknown }[] } | null)?.dropped_terms;
  return Array.isArray(d) ? d.filter((x) => x?.reason === "no_match" && typeof x.term === "string" && productWords(x.term).length > 0).map((x) => x.term as string) : [];
}

/** search_products found matches only above the price limit (data.over_budget): the words, the limit and the cheapest price. */
function overBudgetInfo(data: unknown): { terms: string[]; limit: number; cheapest: number } | null {
  const d = data as {
    results?: unknown[];
    over_budget?: { offer?: { price_cents?: unknown } }[];
    applied_filters?: { max_price_cents?: unknown };
    dropped_terms?: { term?: unknown; reason?: unknown }[];
  } | null;
  if (!d || !Array.isArray(d.over_budget) || !d.over_budget.length || (Array.isArray(d.results) && d.results.length)) return null;
  const limit = d.applied_filters?.max_price_cents;
  const prices = d.over_budget.map((r) => r.offer?.price_cents).filter((c): c is number => typeof c === "number");
  if (typeof limit !== "number" || !prices.length) return null;
  const terms = Array.isArray(d.dropped_terms) ? d.dropped_terms.filter((x) => x?.reason === "over_budget" && typeof x.term === "string").map((x) => x.term as string) : [];
  return { terms, limit, cheapest: Math.min(...prices) };
}

/** Cheapest price among the shown offers of a search-like result (for a one-line summary), if the data has it. */
/** True when the first result's offer needs the SPAR plus card (its price is "s SPAR plus kartico"). */
function firstNeedsCard(data: unknown): boolean {
  const results = (data as { results?: { offer?: { conditions?: { spar_plus_required?: unknown } } }[] } | null)?.results;
  return Array.isArray(results) && results[0]?.offer?.conditions?.spar_plus_required === true;
}

function firstPrice(data: unknown): number | null {
  const results = (data as { results?: { offer?: { price_cents?: unknown } }[] } | null)?.results;
  const c = Array.isArray(results) ? results[0]?.offer?.price_cents : undefined;
  return typeof c === "number" ? c : null;
}

type MatchView = { quality: "full" | "partial" | "fuzzy"; confident: { offerId: string; productId: string; price: number | null; needsCard: boolean }[] };

/** The search match signals of a result set; null when the tool result carries none (another tool, an older shape). */
function matchView(data: unknown): MatchView | null {
  const d = data as {
    match_quality?: unknown;
    results?: { product_id?: unknown; match?: { confident?: unknown }; offer?: { offer_id?: unknown; price_cents?: unknown; conditions?: { spar_plus_required?: unknown } } }[];
  } | null;
  const q = d?.match_quality;
  if ((q !== "full" && q !== "partial" && q !== "fuzzy") || !Array.isArray(d?.results)) return null;
  const confident = d.results
    .filter((r) => r?.match?.confident === true && typeof r.offer?.offer_id === "string" && typeof r.product_id === "string")
    .map((r) => ({
      offerId: r.offer!.offer_id as string,
      productId: r.product_id as string,
      price: typeof r.offer!.price_cents === "number" ? r.offer!.price_cents : null,
      needsCard: r.offer!.conditions?.spar_plus_required === true,
    }));
  return { quality: q, confident };
}

export function buildFallback(input: FallbackInput): FallbackAnswer {
  const notice = FALLBACK_NOTICE[input.reason];
  const p = input.prefetch;
  const next = nextFrom(input);
  const fu = input.followUp;

  if (fu?.action) {
    const a = fu.action;
    return {
      text: ACTION_TEXT[a.type](a.name),
      blocks: a.offerId ? [{ type: "products", offerIds: [a.offerId], layout: "card" }] : [],
      contextProductIds: [a.productId],
      notice,
      actions: [{ type: a.type, productId: a.productId }],
    };
  }
  if (fu?.unresolvedReferent) return { text: fu.hasShown === false ? UNRESOLVED_REFERENT_NONE_SHOWN_TEXT : UNRESOLVED_REFERENT_TEXT, blocks: [], contextProductIds: [], notice };
  if (input.composed) {
    const c = input.composed;
    return { text: c.text, blocks: c.blocks, contextProductIds: c.shown.map((x) => x.productId), notice, referents: c.shown };
  }

  if (!p) {
    return {
      text: "Pomagam ti lahko z izdelki, cenami in akcijami iz katalogov SPAR. Napiši, kaj iščeš, na primer »mleko« ali »kava v akciji«.",
      blocks: [],
      contextProductIds: [],
      notice,
    };
  }

  if (!p.ok) {
    if (p.code === "unavailable") {
      // (b) this product has no current offer while other catalogs may be valid; (a) no catalog is valid at all.
      const text = input.archive ? ARCHIVE_UNAVAILABLE_TEXT : isProductScope(input) ? productNoCurrentOfferText(previousOfferFrom(input), next) : nothingActiveText(input.asOf, next);
      return { text, blocks: [], contextProductIds: [], notice };
    }
    if (p.code === "not_found") {
      return { text: "Za to v katalogih nisem našel ustreznega izdelka. Poskusi z drugim izrazom ali bolj splošnim imenom izdelka.", blocks: [], contextProductIds: [], notice };
    }
    return { text: "Tega trenutno ne morem preveriti. Poskusi znova čez trenutek.", blocks: [], contextProductIds: [], notice };
  }

  // Cards only for result rows: a find_alternatives reference is the ceiling being undercut, never an answer card.
  const refOffer = (p.data as { reference?: { offer?: { offer_id?: string } | null } } | null)?.reference?.offer?.offer_id;
  const refProduct = (p.data as { reference?: { product_id?: string } } | null)?.reference?.product_id;
  const offerIds = p.offerIds.filter((o) => o !== refOffer).slice(0, MAX_CARDS);
  const where = input.archive ? "v arhivskih katalogih" : "v trenutnih katalogih";
  if (!offerIds.length) {
    // search_products answers "nothing relevant" with ok + results: [] and the words that matched nothing.
    const terms = noMatchTerms(p.data);
    // Archive mode, a general question ("kaj je v akciji"): no product was named, so say why nothing is current.
    if (input.archive && !terms.length) return { text: ARCHIVE_UNAVAILABLE_TEXT, blocks: [], contextProductIds: [], notice };
    // Name the asked product as a whole: dropped_terms may hold only its variant word, never the noun alone.
    const asked = productWords(String((p.data as { query?: unknown } | null)?.query ?? ""));
    const what = terms.length ? `»${(asked.length ? asked : terms).join(" ")}«` : "Tega izdelka";
    return { text: `${what} ni ${where}, ki jih imam – nisem našel ustrezne ponudbe. Poskusi z drugim izrazom ali bolj splošnim imenom izdelka.`, blocks: [], contextProductIds: [], notice };
  }
  const over = overBudgetInfo(p.data);
  if (over) {
    // The price limit removed every match: the product is there, it only costs more. Never call it missing.
    const what = over.terms.length ? `»${over.terms.join(" ")}«` : "Iskani izdelek";
    const text = input.archive
      ? `${what} je bil v arhivskem katalogu, vendar dražji od ${formatPrice(over.limit)}: najcenejši zadetek je stal ${formatPrice(over.cheapest)}.`
      : `${what} je v ponudbi, vendar dražji od ${formatPrice(over.limit)}: najcenejši zadetek stane ${formatPrice(over.cheapest)}.`;
    return { text, blocks: [{ type: "products", offerIds, layout: offerIds.length === 1 ? "card" : "list" }], contextProductIds: p.productIds.slice(0, MAX_CARDS), notice };
  }
  if (input.expiredOnly) {
    // Expired offers never get a card: say that the offer ended (with its date) and point to the next catalog.
    const row = (p.data as { results?: { product_id?: string; name?: string; offer?: { offer_id?: string; valid_to?: string } }[] } | null)?.results?.[0];
    if (row?.name && row.offer?.valid_to && row.product_id && row.offer.offer_id) {
      const ref = { productId: row.product_id, offerId: row.offer.offer_id };
      return { text: expiredText(row.name, row.offer.valid_to, next), blocks: [], contextProductIds: [ref.productId], notice, referents: [ref] };
    }
    return { text: nothingActiveText(input.asOf, next), blocks: [], contextProductIds: [], notice };
  }
  const parts: string[] = [];
  const mv = input.matchAware ? matchView(p.data) : null;
  let shown = offerIds;
  let shownProducts = p.productIds.filter((id) => id !== refProduct).slice(0, MAX_CARDS);
  const terms = noMatchTerms(p.data).filter((t) => /[a-zčšž]{3}/i.test(t));
  if (terms.length) {
    // Most of what was asked matched nothing: say so and show no unrelated cards; otherwise show the closest hits.
    const asked = productWords(String((p.data as { query?: unknown } | null)?.query ?? "")).length;
    const missed = productWords(terms.join(" ")).length;
    if (missed * 2 >= asked) {
      return { text: `»${terms.join(" ")}« ni ${where}, ki jih imam – nisem našel ponudbe. Poskusi z drugim izrazom ali bolj splošnim imenom izdelka.`, blocks: [], contextProductIds: [], notice };
    }
    parts.push(input.archive ? `Za »${terms.join(" ")}« ${where} nisem našel ponudbe; najbližji zadetki:` : `Za »${terms.join(" ")}« ${where} nisem našel ponudbe; najbližje, kar je v akciji:`);
  } else if (mv && mv.quality !== "full") {
    // No row is a confident match: the rows are the closest hits, never "the product I found".
    parts.push(mv.quality === "fuzzy" ? `Točno tega ${where} nisem našel. Si morda mislil kaj od tega?` : `Izdelka, ki bi ustrezal vsem besedam iskanja, ${where} nisem našel; najbližji zadetki:`);
  } else {
    // Match-aware: the stated price is the first confident row's, and confident rows lead the list.
    const lead = mv?.confident.find((c) => offerIds.includes(c.offerId));
    const price = lead ? lead.price : firstPrice(p.data);
    const card = (lead ? lead.needsCard : firstNeedsCard(p.data)) ? " s SPAR plus kartico" : "";
    if (input.archive) parts.push(price !== null ? `To sem našel v zadnjem arhivskem katalogu; prvi zadetek je stal ${formatPrice(price)}${card}.` : "To sem našel v zadnjem arhivskem katalogu.");
    else parts.push(price !== null ? `To sem našel v katalogih; prvi zadetek stane ${formatPrice(price)}${card}.` : "To sem našel v katalogih.");
    if (lead) {
      const sure = new Set(mv!.confident.map((c) => c.offerId));
      shown = [...offerIds.filter((o) => sure.has(o)), ...offerIds.filter((o) => !sure.has(o))];
      const sureProducts = new Set(mv!.confident.map((c) => c.productId));
      shownProducts = [...shownProducts.filter((id) => sureProducts.has(id)), ...shownProducts.filter((id) => !sureProducts.has(id))];
      if (shown.some((o) => !sure.has(o))) parts.push("Preostali prikazani izdelki so sorodni, ne povsem enaki iskanemu.");
    }
  }
  return {
    text: parts.join(" "),
    blocks: [{ type: "products", offerIds: shown, layout: shown.length === 1 ? "card" : "list" }],
    contextProductIds: shownProducts,
    notice,
  };
}
