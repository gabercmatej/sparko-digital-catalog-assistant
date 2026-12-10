/**
 * C4 — the per-turn fact ledger. Everything the answer may state as a number has to be in here:
 *  - facts returned by tools (and by the deterministic prefetch, which uses the same fact shapes);
 *  - numbers the user typed this turn (echoing "do 10 €" back is fine);
 *  - the turn date (asOf) and state counts (budget, servings, shown items).
 * It also remembers which product / offer ids the tools surfaced, so block directives can only show those.
 */
import { formatDate, formatPrice, getOffer, getOffersForProduct, getProduct, productsWithIdentity } from "@/lib/catalog";
import { packPrice, unitPrice } from "@/lib/pricing";
import { offerWindow } from "@/lib/promoCalendar";
import type { ArchiveWindow, CatalogMode, LedgerFact, SessionState } from "./contracts";
import { retainedExpiredOffer } from "./retention";
import { matchesNamedReference, nameMatches, type NamedReference } from "./state";
import { fold, s8BudgetLeadRejected } from "./words";

/** A category request the tools answered: the category words, the user's word stems for it, the product count. */
export type CategoryHits = { categories: string[]; stems: string[]; count: number };

export type QtyUnit = "g" | "ml" | "kos";

/** Normalise an amount + unit to grams / millilitres / pieces. Unknown unit → null. */
export function toBaseQuantity(amount: number, unit: string): { amount: number; unit: QtyUnit } | null {
  const u = unit.toLowerCase().replace(/\.$/, "");
  if (u === "g") return { amount, unit: "g" };
  if (u === "dag") return { amount: amount * 10, unit: "g" };
  if (u === "kg") return { amount: amount * 1000, unit: "g" };
  if (u === "ml") return { amount, unit: "ml" };
  if (u === "cl") return { amount: amount * 10, unit: "ml" };
  if (u === "dl") return { amount: amount * 100, unit: "ml" };
  if (u === "l") return { amount: amount * 1000, unit: "ml" };
  if (/^kos/.test(u)) return { amount, unit: "kos" };
  return null;
}

const near = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) <= eps;

/** Is the offer valid on the turn date (its own printed dates, else its catalog's)? Unknown offer → false. */
export function offerValidOn(offerId: string, asOf: string): boolean {
  const o = getOffer(offerId);
  const w = o ? offerWindow(o) : null;
  return !!w && w.from <= asOf && asOf <= w.to;
}

/**
 * Today's offer of a product from an earlier turn: the same product's offer when it is valid on asOf, else the same
 * product (identityKey) in a catalog valid on asOf, else null (the offer expired and nothing replaces it).
 */
export function todayOffer(productId: string, asOf: string): { productId: string; offerId: string } | null {
  const p = getProduct(productId);
  if (!p) return null;
  const own = getOffersForProduct(productId).find((o) => offerValidOn(o.id, asOf));
  if (own) return { productId, offerId: own.id };
  for (const q of productsWithIdentity(p.identityKey)) {
    if (q.id === productId) continue;
    const o = getOffersForProduct(q.id).find((x) => offerValidOn(x.id, asOf));
    if (o) return { productId: q.id, offerId: o.id };
  }
  return null;
}

/** Pack price of an offer; null when the pack price is unknown (never the per-kg price instead). */
export function packCentsOf(offerId: string): number | null {
  const o = getOffer(offerId);
  const p = o ? getProduct(o.productId) : undefined;
  return o && p ? (packPrice(o, p)?.cents ?? null) : null;
}

const USER_MONTHS: [RegExp, number][] = [
  [/^jan/, 1], [/^feb/, 2], [/^mar/, 3], [/^apr/, 4], [/^maj/, 5], [/^jun/, 6],
  [/^jul/, 7], [/^avg/, 8], [/^sep/, 9], [/^okt/, 10], [/^nov/, 11], [/^dec/, 12],
  [/^may/, 5], [/^aug/, 8], [/^oct/, 10],
];
const USER_MONTH_RE = String.raw`(januar\p{L}*|februar\p{L}*|mare?c\p{L}*|march|april\p{L}*|maj\p{L}*|may|junij\p{L}*|june|julij\p{L}*|july|avgust\p{L}*|august|septemb\p{L}*|oktob\p{L}*|october|novemb\p{L}*|decemb\p{L}*|january|february)`;

/** Dates the user typed ("3. 10. 2026", "1. november", "30.10.", "2026-10-30") as ISO; no year → the year of asOf. */
export function userDates(text: string, asOf: string): string[] {
  const out = new Set<string>();
  const year = asOf.slice(0, 4);
  const add = (y: string | undefined, m: number, d: number) => {
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) out.add(`${y ?? year}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`);
  };
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) add(m[1], Number(m[2]), Number(m[3]));
  for (const m of text.matchAll(/(?<![\d,.])(\d{1,2})\.\s?(\d{1,2})\.(?:\s?(\d{4})\b)?/g)) add(m[3], Number(m[2]), Number(m[1]));
  for (const m of text.matchAll(new RegExp(String.raw`(?<![\d,.])(\d{1,2})(?:\.|st|nd|rd|th)?\s*(?:of\s+)?${USER_MONTH_RE}(?:,?\s+(\d{4})\b)?`, "giu"))) {
    const month = USER_MONTHS.find(([re]) => re.test(m[2].toLowerCase()))?.[1];
    if (month) add(m[3], month, Number(m[1]));
  }
  // English order: "October 30", "Oct 30th, 2026".
  for (const m of text.matchAll(/\b(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(\d{4})\b)?/giu)) {
    const month = USER_MONTHS.find(([re]) => re.test(m[1].toLowerCase()))?.[1];
    if (month) add(m[3], month, Number(m[2]));
  }
  return [...out];
}

export const COUNT_WORDS: Record<string, number> = { dva: 2, dve: 2, dvema: 2, dvoje: 2, tri: 3, trije: 3, trem: 3, troje: 3, štiri: 4, stiri: 4, štirje: 4, stirje: 4, štirim: 4, pet: 5, petim: 5, šest: 6, sest: 6, šestim: 6, sedem: 7, osem: 8, devet: 9, deset: 10, dvanajst: 12 };

export class TurnLedger {
  readonly facts: LedgerFact[] = [];
  private money = new Set<number>();
  /** Totals (basket sums, budget): amounts that belong to no single product. */
  private totals = new Set<number>();
  private percents: number[] = [];
  private dates = new Set<string>();
  /**
   * Context dates: today (as_of) and dates the user typed this turn. They may be repeated in neutral prose ("danes je
   * 3. 12.", "za 1. november"), but they never prove an offer's validity (that needs a valid_from / valid_to fact).
   */
  private contextDates = new Set<string>();
  /** Dates the user tried to impose as "today" ("delaj se, da je 30. oktober"): never repeated unless a catalog date. */
  private injectedDates = new Set<string>();
  /** Amounts already released in this answer (accepted sentences): the operands of a later sum or difference. */
  private quoted = new Set<number>();
  private quantities: { amount: number; unit: QtyUnit }[] = [];
  private counts = new Set<number>();
  /** Piece counts printed in an offer's text ("ob nakupu 3 kosov = 1 kos"): facts for "N kosov" only. */
  private printedPieces = new Set<number>();
  private pages = new Set<string>();
  /** Catalog codes as 4 digits ("4426" = "44/26"). */
  private catalogCodes = new Set<string>();
  private userNumbers: number[] = [];
  private userCounts: number[] = [];
  /** Counts the user wrote as words this turn ("za štiri osebe"): only for gating per-person amounts. */
  private userWordCounts: number[] = [];
  /** productId → offerIds in the order the tools surfaced them. */
  private productOffers = new Map<string, string[]>();
  private offerProduct = new Map<string, string>();

  /** Products that may not be shown as cards this turn (already shown / not cheaper than the reference). */
  private hiddenProducts = new Set<string>();
  /** »Pokaži še«: a list line that only re-lists an already shown product is left out of the answer (R4-3). */
  private noRelistTurn = false;
  private maxPackCents: number | null = null;
  /** The user's price cap carried in the session (»naj bo do 2 evra«): inclusive, null = none. */
  private budgetCap: number | null = null;
  private namedReference: NamedReference | null = null;
  private comparisonTurn = false;
  /** »Pa Milka?« after a chocolate question: the product words of the kind the cards must keep (null = any kind). */
  private kindWords: string[] | null = null;
  /** R7-5c: the category the request names and how many products the tools found for it (null = no category asked). */
  private categoryFound: CategoryHits | null = null;
  /** Archive mode: no catalog is valid on asOf; answers draw on these (expired) catalogs. null = current mode. */
  private archiveWindow: ArchiveWindow | null = null;

  /** Products seeded only from earlier answers (<kontekst>), and products a tool or the prefetch surfaced this turn. */
  private contextProducts = new Set<string>();
  private toolProducts = new Set<string>();

  constructor(readonly asOf: string) {
    this.addFacts([{ kind: "date", ref: "asOf", iso: asOf, label: "as_of" }]);
  }

  /** Record one tool (or prefetch) result; `context` marks products seeded from earlier answers, not found now. */
  addResult(r: { facts: LedgerFact[]; productIds: string[]; offerIds: string[]; catalogMode?: CatalogMode; archive?: ArchiveWindow }, opts?: { context?: boolean }): void {
    if (r.catalogMode === "archive" && r.archive) this.setArchive(r.archive);
    this.addFacts(r.facts);
    const origin = opts?.context ? this.contextProducts : this.toolProducts;
    for (const id of r.productIds) origin.add(id);
    for (const offerId of r.offerIds) {
      const o = getOffer(offerId);
      if (o) {
        this.linkOffer(o.productId, o.id);
        origin.add(o.productId);
      }
    }
    for (const productId of r.productIds) {
      const p = getProduct(productId);
      if (!p || this.productOffers.has(productId)) continue;
      this.productOffers.set(productId, []);
      if (p.quantity) this.addQuantity(p.quantity.amount, p.quantity.unit);
      this.addPrintedText([p.name, p.descriptor, p.packSize].filter(Boolean).join(" · "));
    }
    if (r.productIds.length) this.counts.add(r.productIds.length);
    if (r.offerIds.length) this.counts.add(r.offerIds.length);
  }

  addFacts(facts: LedgerFact[]): void {
    for (const f of facts) {
      this.facts.push(f);
      switch (f.kind) {
        case "price":
          this.money.add(f.cents);
          this.linkOffer(f.productId, f.offerId);
          break;
        case "percent":
          this.percents.push(f.value);
          this.linkOffer(f.productId, f.offerId);
          break;
        case "total":
          this.money.add(f.cents);
          this.totals.add(f.cents);
          break;
        case "date":
          // Today is context, not an offer date: "velja do <today>" needs the offer's own valid_to fact.
          if (f.label === "as_of") this.contextDates.add(f.iso.slice(0, 10));
          else this.dates.add(f.iso);
          break;
        case "quantity": {
          const q = toBaseQuantity(f.amount, f.unit);
          if (q) this.quantities.push(q);
          break;
        }
        case "count":
          this.counts.add(f.value);
          break;
        case "page":
          this.pages.add(String(f.pdfPageNumber));
          if (f.printedPageLabel) this.pages.add(f.printedPageLabel);
          break;
      }
    }
  }

  /**
   * A product + offer known from an earlier turn (shown referent, focus, basket line). Seeds the same price facts a tool
   * would return (price, regular, unit per kg/l, percent) so the answer may quote them again without a new tool call.
   */
  addKnownOffer(productId: string, offerId: string): { productId: string; offerId: string } | null {
    const known = getOffer(offerId);
    if (!known || known.productId !== productId) return null;
    // An offer from an earlier turn may have expired since: its price is no longer a fact, today's offer's is.
    // In archive mode (no catalog valid today) an offer of the archived catalogs keeps its (archived) price.
    // Retention policy: an expired offer of a retained catalog keeps its (archived) price when nothing replaces it today.
    const today =
      offerValidOn(offerId, this.asOf) || this.inArchive(offerId)
        ? { productId, offerId }
        : (todayOffer(productId, this.asOf) ?? (retainedExpiredOffer(offerId, this.asOf) ? { productId, offerId } : null));
    if (!today) return null;
    ({ productId, offerId } = today);
    const o = getOffer(offerId);
    const p = getProduct(productId);
    if (!o || !p) return null;
    const per = o.priceUnit;
    const facts: LedgerFact[] = [{ kind: "price", productId, offerId, cents: o.priceCents, label: "price", per }];
    if (o.regularPriceCents !== null) facts.push({ kind: "price", productId, offerId, cents: o.regularPriceCents, label: "regular", per });
    const u = unitPrice(o, p);
    if (u) facts.push({ kind: "price", productId, offerId, cents: u.cents, label: "unit", per: u.per });
    if (o.discountPercent !== null) facts.push({ kind: "percent", productId, offerId, value: o.discountPercent });
    this.addFacts(facts);
    return today;
  }

  /**
   * Display policy for product cards this turn: excluded products (e.g. already shown before »pokaži še«) and, for
   * »cenejše«, a hard pack-price ceiling (offers priced at or above it are never shown as cards).
   */
  setDisplayPolicy(p: { excludeProductIds?: Iterable<string>; maxPackCents?: number | null; hideNamed?: NamedReference; comparison?: boolean; kind?: string[]; noRelist?: boolean; budgetCents?: number | null }): void {
    for (const id of p.excludeProductIds ?? []) this.hiddenProducts.add(id);
    if (p.budgetCents !== undefined) this.budgetCap = p.budgetCents && p.budgetCents > 0 ? p.budgetCents : null;
    if (p.noRelist) this.noRelistTurn = true;
    if (p.maxPackCents !== undefined) this.maxPackCents = p.maxPackCents;
    if (p.hideNamed) this.namedReference = p.hideNamed;
    if (p.comparison) this.comparisonTurn = true;
    if (p.kind?.length) this.kindWords = p.kind;
  }

  /**
   * Off-kind card (»Pa Milka?« after »čokolado Lindt«: Milka biscuits): the kind is enforced once the tools surfaced any
   * product of it; when none was found the kind reading may be wrong, and nothing is hidden for it.
   */
  private offKind(productId: string): boolean {
    const kind = this.kindWords;
    if (!kind) return false;
    const ofKind = (id: string) => nameMatches(getProduct(id)?.name ?? "", kind);
    if (ofKind(productId)) return false;
    return [...this.productOffers.keys()].some(ofKind);
  }

  /** Products excluded by id whose list lines are left out of the text (»pokaži še« turns only); empty otherwise. */
  get noRelistIds(): string[] {
    return this.noRelistTurn ? [...this.hiddenProducts] : [];
  }

  /** R7-5c: the tools found products of the category the user asked for (an answer may not deny the category). */
  setCategoryHits(hits: CategoryHits): void {
    this.categoryFound = hits.count > 0 ? hits : null;
  }
  get categoryHits(): CategoryHits | null {
    return this.categoryFound;
  }

  /** The user asked to compare products they named: each of them is an answer, never a reference to hide. */
  get comparison(): boolean {
    return this.comparisonTurn;
  }

  /** Hidden as a card: excluded by id, or the product the user named as the »cenejše od« reference. */
  private hidden(productId: string): boolean {
    if (this.hiddenProducts.has(productId)) return true;
    return !!this.namedReference && matchesNamedReference(getProduct(productId)?.name ?? "", this.namedReference);
  }

  /**
   * The »cenejše« ceiling: the anchor's price, or, when the reference was only named, the price of the one reference
   * product the tools surfaced (none or several = no ceiling: which one the user means is not known).
   */
  private ceiling(): number | null {
    if (this.maxPackCents !== null || !this.namedReference) return this.maxPackCents;
    // By name, not by "hidden": find_alternatives also hides its reference by id, and that is the same product.
    const ref = this.namedReference;
    const refs = [...this.productOffers.keys()].filter((id) => matchesNamedReference(getProduct(id)?.name ?? "", ref));
    if (refs.length !== 1) return null;
    const cents = (this.productOffers.get(refs[0]) ?? []).filter((id) => this.usable(id)).map(packCentsOf).filter((c): c is number => c !== null);
    return cents.length ? Math.min(...cents) : null;
  }

  /** May this product / offer be shown as a card under the display policy? */
  /**
   * A product of an earlier answer that this turn's searches did not surface, while they did surface others: after
   * »Drugo vprašanje: kaj je v akciji za mačke?« the coffee shown before is not a card of this answer.
   */
  staleContext(productId: string): boolean {
    return this.toolProducts.size > 0 && this.contextProducts.has(productId) && !this.toolProducts.has(productId);
  }

  displayable(productId: string, offerId: string): boolean {
    if (this.hidden(productId) || this.offKind(productId)) return false;
    if (getOffer(offerId)?.productId !== productId) return false;
    // Expired (or not yet started) offers never get a card, except archived ones in archive mode (with the notice).
    if (!this.usable(offerId)) return false;
    // The carried price cap (inclusive): an offer above it, or of unknown pack price, is never a card.
    if (this.budgetCap !== null) {
      const pack = packCentsOf(offerId);
      if (pack === null || pack > this.budgetCap) return false;
    }
    const ceiling = this.ceiling();
    if (ceiling === null) return true;
    // Unknown pack price = not provably cheaper.
    const cents = packCentsOf(offerId);
    return cents !== null && cents < ceiling;
  }

  /**
   * »Cenejše«: may the text present this product with a price? False for a product that is not strictly below the
   * ceiling on today's offer (unknown pack price = not cheaper). Hidden products (the reference itself) are exempt:
   * naming the reference's own price is how the answer explains the comparison.
   */
  cheaperThanCeiling(productId: string): boolean {
    const ceiling = this.ceiling();
    if (ceiling === null || this.hidden(productId)) return true;
    const offers = (this.productOffers.get(productId) ?? []).filter((id) => this.usable(id));
    const cents = offers.map(packCentsOf).filter((c): c is number => c !== null);
    return cents.length > 0 && Math.min(...cents) < ceiling;
  }

  /**
   * Enter archive mode (idempotent; windows merge: earliest start, latest end, union of catalogs). Called by the engine
   * when no catalog is valid on asOf, and by addResult for a tool envelope that says catalogMode "archive".
   */
  setArchive(w: ArchiveWindow): void {
    if (!w || typeof w.validFrom !== "string" || typeof w.validTo !== "string") return;
    const ids = Array.isArray(w.catalogIds) ? w.catalogIds.filter((x) => typeof x === "string") : [];
    const a = this.archiveWindow;
    this.archiveWindow = a
      ? {
          validFrom: w.validFrom < a.validFrom ? w.validFrom : a.validFrom,
          validTo: w.validTo > a.validTo ? w.validTo : a.validTo,
          catalogIds: [...new Set([...a.catalogIds, ...ids])],
        }
      : { validFrom: w.validFrom, validTo: w.validTo, catalogIds: [...new Set(ids)] };
    for (const d of [this.archiveWindow.validFrom, this.archiveWindow.validTo]) this.dates.add(d);
  }

  get catalogMode(): CatalogMode {
    return this.archiveWindow ? "archive" : "current";
  }

  get archive(): ArchiveWindow | null {
    return this.archiveWindow ? { ...this.archiveWindow, catalogIds: [...this.archiveWindow.catalogIds] } : null;
  }

  /** Archive mode only: is this an offer of the archived catalogs (already ended, not in the future)? */
  inArchive(offerId: string): boolean {
    const a = this.archiveWindow;
    if (!a) return false;
    const o = getOffer(offerId);
    const w = o ? offerWindow(o) : null;
    if (!o || !w || w.to >= this.asOf) return false;
    return a.catalogIds.includes(o.catalogId) || (w.to >= a.validFrom && w.from <= a.validTo);
  }

  /**
   * An offer whose price may be presented this turn: valid today, (archive mode) from the archived catalogs, or
   * (retention policy, any mode) an expired offer of a retained catalog — quoted as a past price, never as current.
   */
  usable(offerId: string): boolean {
    return offerValidOn(offerId, this.asOf) || this.inArchive(offerId) || retainedExpiredOffer(offerId, this.asOf);
  }

  /**
   * Retention policy: is `cents` a price of a retained catalog's EXPIRED offer and of no offer valid today? Such a
   * price in a sentence must not be framed as current (validator: currentness), even in current mode.
   */
  archivedOnlyMoney(cents: number): boolean {
    let archived = false;
    for (const f of this.facts) {
      if (f.kind !== "price" || f.cents !== cents) continue;
      if (offerValidOn(f.offerId, this.asOf)) return false;
      if (retainedExpiredOffer(f.offerId, this.asOf)) archived = true;
    }
    return archived;
  }

  /** Retention policy: did this turn's tools surface any expired offer of a retained catalog? */
  usedRetainedExpired(): boolean {
    return this.facts.some((f) => (f.kind === "price" || f.kind === "percent") && retainedExpiredOffer(f.offerId, this.asOf));
  }

  /** The user's carried price cap in cents (inclusive; null = none). */
  get budgetCapCents(): number | null {
    return this.budgetCap;
  }

  /**
   * Over the carried cap: every usable offer of this product has a known pack price above it. A product with no known
   * price is not called over budget here (it is simply not shown as a card).
   */
  overBudget(productId: string): boolean {
    const cap = this.budgetCap;
    if (cap === null) return false;
    const cents = (this.productOffers.get(productId) ?? []).filter((id) => this.usable(id)).map(packCentsOf).filter((c): c is number => c !== null);
    return cents.length > 0 && Math.min(...cents) > cap;
  }

  /** The pack-price ceiling of a »cenejše« turn (null = none). */
  ceilingCents(): number | null {
    return this.ceiling();
  }

  /** The pack quantity of a product the tools surfaced ("500 g") is a fact too. */
  private linkOffer(productId: string, offerId: string): void {
    if (!productId || !offerId) return;
    const list = this.productOffers.get(productId) ?? [];
    if (!list.includes(offerId)) list.push(offerId);
    this.productOffers.set(productId, list);
    this.offerProduct.set(offerId, productId);
    const code = /(\d{4})$/.exec(getOffer(offerId)?.catalogId ?? "")?.[1];
    if (code) this.catalogCodes.add(code);
    const p = getProduct(productId);
    if (p?.quantity) this.addQuantity(p.quantity.amount, p.quantity.unit);
    // Printed product text is a fact too: "mleko 3,5 % m. m.", "pivo 0,5 l", "6 x 0,5 l", the offer's condition note.
    if (p) this.addPrintedText([p.name, p.descriptor, p.packSize, getOffer(offerId)?.conditions.note].filter(Boolean).join(" · "));
  }

  private addQuantity(amount: number, unit: string): void {
    const q = toBaseQuantity(amount, unit);
    if (q && !this.quantities.some((x) => x.unit === q.unit && near(x.amount, q.amount))) this.quantities.push(q);
  }

  /** Percents and quantities written in printed catalog text (names, descriptors, pack sizes, condition notes). */
  private addPrintedText(text: string): void {
    for (const m of text.matchAll(/(?<![\d,.])(\d+(?:[.,]\d+)?)\s*(?:%|odstot)/giu)) {
      const v = Number(m[1].replace(",", "."));
      if (Number.isFinite(v) && !this.percents.includes(v)) this.percents.push(v);
    }
    for (const m of text.matchAll(/(?<![\d,.])(\d+(?:[.,]\d+)?)\s*(kg|dag|g|ml|cl|dl|l)(?![\p{L}\d])/giu)) {
      const v = Number(m[1].replace(",", "."));
      if (Number.isFinite(v)) this.addQuantity(v, m[2].toLowerCase());
    }
    for (const m of text.matchAll(/(?<![\d,.])(\d{1,3})\s*kos\p{L}*/giu)) this.printedPieces.add(Number(m[1]));
  }

  /**
   * Numbers the user typed THIS turn back only a budget ("do 10 €"), a quantity ("2 kg") and a count / servings
   * ("za 4", "2 kosa"). Never a price, a percent, a date or a page: the user may be wrong. Earlier user turns are not
   * read at all (what they established lives in the session state: budget, servings, basket).
   */
  addUserText(text: string): void {
    for (const m of text.matchAll(/\d+(?:[.,]\d+)?/g)) {
      const n = Number(m[0].replace(",", "."));
      if (!Number.isFinite(n)) continue;
      this.userNumbers.push(n);
      if (Number.isInteger(n)) this.counts.add(n);
    }
    // Servings / pack counts only: not a date part ("12. 11.", "12. novembra"), not money or a percent ("20 €", "10 %").
    const MONTH = "jan|feb|mar|apr|maj|jun|jul|avg|aug|sep|okt|oct|nov|dec";
    const countRe = new RegExp(`(?<![\\d,.])(?<!\\d\\.\\s{0,2})(\\d{1,2})(?![\\d]|[,.]\\d)(?!\\.\\s*(?:\\d|${MONTH}))(?!\\s*(?:€|eur|evr|jurj|%|odstot|cent|ct\\b))`, "giu");
    for (const m of text.matchAll(countRe)) this.userCounts.push(Number(m[1]));
    // R7-1: a count word before money is the budget ("za pet jurjev", "pet evrov"), not a count.
    for (const m of text.toLowerCase().matchAll(/(?<!\p{L})\p{L}+(?!\p{L})(?!\s*(?:€|eur|evr|jur|cent|odstot|%))/gu)) if (COUNT_WORDS[m[0]]) this.userWordCounts.push(COUNT_WORDS[m[0]]);
    // A limit or what the user has ("imam samo 5 evrov", "z 5 evri"); "za" only with whole euros ("za 5 jurjev"):
    // "za 1,19 €" names a price.
    const budget = /(?<!\p{L})(?:(?:do|pod|ne\s+več\s+kot|ne\s+vec\s+kot|manj\s+kot|kve[čc]jemu|najve[čc]|budget\w*|prora[čc]un\w*|limit\w*|imam(?:\s+(?:samo|le|še|kvečjemu))?|[zs])\s*(?:je\s*|za\s*)?(\d{1,4}(?:[.,]\d{1,2})?)|za\s+(\d{1,3})(?![.,]\d)|(\d{1,4}(?:[.,]\d{1,2})?)(?=\s*(?:€|eur|evr|jur)\p{L}*\s+ali\s+manj(?!\p{L})))\s*(?:€|eur|evr|jur(?:j\p{L}*)?(?!\p{L}))/giu;
    for (const m of text.matchAll(budget)) {
      // Review S8 M2: the same guards as the session budget (a minimum, a per-unit limit, a past price is no budget).
      const at = m.index ?? 0;
      if (s8BudgetLeadRejected(fold(text.slice(0, at)), fold(m[0]), fold(text.slice(at + m[0].length)).replace(/^[a-z]+/, ""))) continue;
      const cents = Math.round(Number((m[1] ?? m[2] ?? m[3]).replace(",", ".")) * 100);
      if (cents > 0) this.addFacts([{ kind: "total", ref: "user.budget", cents, label: "budget" }]);
    }
    for (const iso of userDates(text, this.asOf)) this.contextDates.add(iso);
  }

  /** Small integers the user typed this turn as servings / pack counts (no dates, money or percents). */
  userIntegers(): number[] {
    return [...this.userCounts];
  }

  /**
   * Counts the user stated: this turn's counts (digits or words) and the session's servings. A per-person amount is
   * a verified total divided by one of these, never by a recipe's default servings or a count the model picked.
   */
  statedCounts(): number[] {
    const session = this.facts.filter((f) => f.kind === "count" && f.ref === "session.servings").map((f) => (f as { value: number }).value);
    return [...new Set([...this.userCounts, ...this.userWordCounts, ...session])];
  }

  /** An amount a sum / difference may be built from: an offer price or a total, never a regular or unit price. */
  isOperand(cents: number): boolean {
    return this.facts.some((f) => (f.kind === "price" && f.label === "price" && f.cents === cents) || (f.kind === "total" && f.cents === cents));
  }

  /** Remember amounts of a released sentence (operands of a later sum / difference in the same answer). */
  noteQuoted(cents: number[]): void {
    for (const c of cents) if (c > 0) this.quoted.add(c);
  }

  quotedAmounts(): number[] {
    return [...this.quoted];
  }

  /** Budget, servings and the number of shown items are state facts. */
  addState(state: SessionState): void {
    const c = state.constraints;
    if (c.budgetCents !== undefined) this.addFacts([{ kind: "total", ref: "session.budget", cents: c.budgetCents, label: "budget" }]);
    if (c.servings !== undefined) this.addFacts([{ kind: "count", ref: "session.servings", value: c.servings }]);
    if (state.referents.shown.length) this.counts.add(state.referents.shown.length);
    for (const l of state.basket?.lines ?? []) this.counts.add(l.packs);
  }

  /** A known publication's issue label ("44/26") or code ("4426"). */
  addCatalogCode(label: string): void {
    const m = /^(\d{2})\s*\/?\s*(\d{2})$/.exec(label.trim());
    if (m) this.catalogCodes.add(`${m[1]}${m[2]}`);
  }

  // ------------------------------------------------------------ queries used by the validator

  hasMoney(cents: number): boolean {
    return this.money.has(cents);
  }

  /** A total / budget amount (belongs to no single product). */
  isTotal(cents: number): boolean {
    return this.totals.has(cents);
  }

  /** Does this product own a price fact of exactly this amount (pack, regular or unit price)? */
  isPriceOf(productId: string, cents: number): boolean {
    return this.facts.some((f) => f.kind === "price" && f.productId === productId && f.cents === cents);
  }

  /** Offer prices (not regular / unit prices) of the given products. */
  offerPricesOf(productIds: string[]): number[] {
    const ids = new Set(productIds);
    const out = new Set<number>();
    for (const f of this.facts) if (f.kind === "price" && f.label === "price" && ids.has(f.productId)) out.add(f.cents);
    return [...out];
  }

  /** Products with at least one price fact this turn (candidates for binding a price in the text). */
  pricedProductIds(): string[] {
    const out = new Set<string>();
    for (const f of this.facts) if (f.kind === "price") out.add(f.productId);
    return [...out];
  }

  /** Percent facts are matched with rounding tolerance (33,3 % may be written as 33 %). */
  hasPercent(value: number): boolean {
    return this.percents.some((p) => Math.abs(p - value) <= 0.5);
  }

  /** Full ISO date, or day + month only (year omitted in prose) when `iso` is "--MM-DD". */
  hasDate(iso: string): boolean {
    if (iso.startsWith("--")) {
      const md = iso.slice(1); // "-MM-DD"
      for (const d of this.dates) if (d.endsWith(md)) return true;
      return false;
    }
    return this.dates.has(iso);
  }

  /** Today or a date the user typed (same formats as hasDate). Never proof of an offer's validity. */
  hasContextDate(iso: string): boolean {
    if (iso.startsWith("--")) {
      const md = iso.slice(1);
      for (const d of this.contextDates) if (d.endsWith(md)) return true;
      return false;
    }
    return this.contextDates.has(iso);
  }

  /** Record the dates of a date override (the user's fake "today"). */
  setInjectedDates(isos: string[]): void {
    for (const d of isos) {
      this.injectedDates.add(d);
      this.contextDates.delete(d);
    }
  }

  /** A date the user tried to impose (same formats as hasDate). */
  isInjectedDate(iso: string): boolean {
    const md = iso.startsWith("--") ? iso.slice(1) : null;
    for (const d of this.injectedDates) if (md ? d.endsWith(md) : d === iso) return true;
    return false;
  }

  hasQuantity(amount: number, unit: string): boolean {
    const q = toBaseQuantity(amount, unit);
    if (!q) return true; // unknown unit → not a checked claim
    // "3 kosov" is a number of packs, not a pack size: a known count, or one the turn's amounts derive.
    if (q.unit === "kos" && (this.hasCount(amount) || this.derivesPacks(amount) || this.printedPieces.has(amount))) return true;
    // Reference units of unit prices ("na 1 kg", "100 g") are allowed.
    if ((amount === 1 || amount === 100) && q.unit !== "kos") return true;
    if (this.quantities.some((x) => x.unit === q.unit && near(x.amount, q.amount, 0.001))) return true;
    return this.userNumbers.some((n) => near(n, amount));
  }

  /**
   * R7-1: a number of people an answer may state: one the user stated (this turn or the session's servings) or the
   * servings a tool priced for (a recipe's servings, the basket split). Never a budget the user typed.
   */
  knowsPersons(n: number): boolean {
    if (n <= 1 || this.statedCounts().includes(n)) return true;
    return this.facts.some((f) => f.kind === "count" && f.value === n && (f.ref.endsWith(":servings") || f.ref.endsWith(":recipe_servings") || f.ref === "basket_servings" || f.ref === "session.servings"));
  }

  hasCount(n: number): boolean {
    return this.counts.has(n) || n <= 1 || n === this.offerCatalogCount();
  }

  /** Distinct catalogs among the offers the tools surfaced ("v 2 katalogih"). */
  private offerCatalogCount(): number {
    const ids = new Set<string>();
    for (const offerId of this.offerProduct.keys()) {
      const c = getOffer(offerId)?.catalogId;
      if (c) ids.add(c);
    }
    return ids.size;
  }

  /**
   * A pack count the turn's own amounts give: as many packs as a total / budget buys ("za 10 € dobiš 3 kose"), or
   * the multiplier of a quoted line total (3 × 2,49 € = 7,47 €). Integer only, at most 99.
   */
  private derivesPacks(n: number): boolean {
    if (!Number.isInteger(n) || n < 2 || n > 99) return false;
    for (const price of this.money) {
      if (price <= 0) continue;
      for (const total of this.totals) if (Math.floor(total / price) === n) return true;
      if (this.money.has(price * n) || this.quoted.has(price * n)) return true;
    }
    return false;
  }

  hasCatalogCode(code: string): boolean {
    return this.catalogCodes.has(code.replace(/\D/g, ""));
  }

  hasPage(label: string): boolean {
    return this.pages.has(label);
  }

  // ------------------------------------------------------------ ids

  knowsProduct(productId: string): boolean {
    return this.productOffers.has(productId);
  }

  knowsOffer(offerId: string): boolean {
    return this.offerProduct.has(offerId);
  }

  /** Resolve a product id or an offer id surfaced this turn to {productId, offerId}; unknown → null. */
  resolve(id: string): { productId: string; offerId: string } | null {
    const viaOffer = this.offerProduct.get(id);
    if (viaOffer) return { productId: viaOffer, offerId: id };
    const offers = this.productOffers.get(id);
    if (offers?.length) return { productId: id, offerId: offers[0] };
    return null;
  }

  productIds(): string[] {
    return [...this.productOffers.keys()];
  }

  /**
   * The exact values an answer may state, already formatted as they should be written (for the repair prompt):
   * prices per product, totals, percents, dates and catalog codes. Capped so the repair prompt stays small.
   */
  allowedValues(max = 60): string[] {
    const out: string[] = [];
    const perProduct = new Map<string, string[]>();
    const fmtPct = (v: number) => `${String(Math.round(v * 10) / 10).replace(".", ",")} %`;
    for (const f of this.facts) {
      if (f.kind === "price") {
        const label = f.label === "regular" ? "redna cena " : f.label === "unit" ? "cena na enoto " : "";
        const v = `${label}${formatPrice(f.cents)}${f.label === "unit" && f.per ? ` / ${f.per}` : ""}`;
        const l = perProduct.get(f.productId) ?? [];
        if (!l.includes(v)) l.push(v);
        perProduct.set(f.productId, l);
      } else if (f.kind === "percent") {
        const l = perProduct.get(f.productId) ?? [];
        const v = `popust ${fmtPct(f.value)}`;
        if (!l.includes(v)) l.push(v);
        perProduct.set(f.productId, l);
      }
    }
    for (const [id, vals] of perProduct) out.push(`${getProduct(id)?.name ?? id}: ${vals.join(", ")}`);
    for (const f of this.facts) if (f.kind === "total") out.push(`${f.label}: ${formatPrice(f.cents)}`);
    const dates = [...this.dates].sort().map((d) => formatDate(d));
    if (dates.length) out.push(`datumi: ${dates.join(", ")}`);
    if (this.catalogCodes.size) out.push(`katalogi: ${[...this.catalogCodes].map((c) => `${c.slice(0, 2)}/${c.slice(2)}`).join(", ")}`);
    return out.slice(0, max);
  }

  /** Compact JSON-able digest of the facts (for the repair prompt). */
  digest(): string {
    const names = new Map<string, string>();
    for (const id of this.productOffers.keys()) names.set(id, getProduct(id)?.name ?? id);
    return JSON.stringify({ asOf: this.asOf, products: Object.fromEntries(names), facts: this.facts.slice(0, 200) });
  }
}
