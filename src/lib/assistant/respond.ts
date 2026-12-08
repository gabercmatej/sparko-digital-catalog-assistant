/**
 * Deterministic responder: concise, friendly Slovenian (tikanje). All numbers come from data via
 * placeholders resolved in ./placeholders. Works without any language model and is the fallback.
 * Never claims that something was saved — the client appends the real store result.
 */
import { activeProducts } from "@/lib/activeCatalog";
import { formatDate, getPlacementsForProduct, getPrimaryOffer, getProduct, getRecipe, offers, products as allProducts } from "@/lib/catalog";
import { getRecommendations } from "@/lib/recommendations";
import { findStoreSection, storeLocationText } from "@/lib/demo/storeMap";
import { NEAREST_STORE_TEXT } from "@/lib/demo/stores";
import { isDemoFeatureEnabled, isStoreFinderEnabled } from "@/lib/features";
import { offerStatusText } from "@/lib/offerStatus";
import { hasShoppableOffers, offerPhase, retentionNotice } from "@/lib/catalogRetention";
import { isOfferCurrent, offerWindow, referenceDate } from "@/lib/promoCalendar";
import { printedStatus } from "@/lib/offerPhase";
import type { ChatAction, ChatRequest, MessageBlock, Offer, Product } from "@/lib/types";
import { catalogAnswer, detectCatalog, isGeneralCatalogQuestion, newInCatalog } from "./catalogQuery";
import { discountTemplate, rankDiscounts } from "./discounts";
import { COMMAND_STOP, detectIntent, type DetectedIntent, type Intent } from "./intents";
import { breakfastProducts, mealTemplate, recipeProductIds, suggestMeal, type MealRequest } from "./meals";
import { displayName, render, type PlaceholderContext } from "./placeholders";
import { ASK_PRODUCT_TEXT, ASK_STORE_PRODUCT_TEXT, ASK_TIMING_PRODUCT_TEXT, STARTER_PROMPTS, starterPrompts } from "./starters";
import { cheaperAlternatives, comparablePrice, productsInLine, queryContentTokens, searchProducts, type SearchHit } from "./search";
import { currentDiscountsOf, forecastOnlyIds, forecastTemplate, MAX_UPCOMING, rankUpcoming, TIMING_STOP, generalTimingTemplate } from "./timing";

/**
 * Unambiguous example product for the help text: the first CURRENT product (editorial order). Evaluated per reply
 * (never at module load), so a long-running server does not keep a stale example after the offers expire.
 */
function helpExampleProduct(): string | null {
  return activeProducts()[0]?.name ?? null;
}

export const MAX_PRODUCTS_SHOWN = 4;

export type ReplyKind = Intent | "ambiguous" | "ask_product" | "ask_timing_product" | "price_check" | "no_active_offers";

export type DeterministicReply = {
  intent: Intent;
  /** Finer classification, e.g. "ambiguous" when we ask a clarifying question. */
  kind: ReplyKind;
  /** Text with placeholders (shared with the language model). */
  template: string;
  /** Resolved text. */
  text: string;
  blocks: MessageBlock[];
  contextProductIds: string[];
  actions: ChatAction[];
  /** Products the model may choose among (blocks are always built from these). */
  candidateProductIds: string[];
  candidateRecipeIds: string[];
  /** Upcoming-promo ids a model reply may reference through placeholders (empty unless the draft uses them). */
  candidatePromoIds: string[];
  /** False for commands, clarifying questions and unknown products: answered without the model. */
  allowModel: boolean;
  placeholderCtx: PlaceholderContext;
};

export type RecommendFn = (savedProductIds: string[], opts: { limit?: number; excludeIds?: string[] }) => { productId: string; reason: string }[];

export type ResponderDeps = { recommend?: RecommendFn };

/** All starter prompts (fixed indices: 0 price, 1 discounts). Shown chips go through starterPrompts() (demo flags). */
export const SUGGESTION_CHOICES: { label: string; message: string }[] = STARTER_PROMPTS;

type Draft = Omit<DeterministicReply, "text" | "intent" | "placeholderCtx" | "kind" | "candidatePromoIds"> & { kind?: ReplyKind; candidatePromoIds?: string[] };

// ------------------------------------------------------------------ helpers

function cardSuffix(o: Offer): string {
  if (o.conditions.spPlusRequired) return " s kartico SPAR plus";
  if (o.conditions.couponRequired) return " s kuponom";
  return "";
}

/**
 * Status of an offer that is NOT valid on the reference date ("Ponudba je potekla 27. 10. 2026 (…)" / "Velja od …"),
 * else null. Products can reach a reply from the conversation context (resolveTargets / hitsOf) without the active
 * filter of searchProducts, so every price sentence checks this first and never quotes such a price as current.
 */
function notCurrentStatus(o: Offer): string | null {
  // A retained offer past its printed validity (client-testing policy) is quoted as a catalog price with its
  // past-tense printed validity (listLine / priceTemplate), never as current.
  const phase = offerPhase(o);
  return phase === "current" || phase === "expired-retained" ? null : offerStatusText(o) ?? "Ponudba ni več veljavna";
}

/** True for an offer quoted under the retention policy after its printed validity (verbatim answer, no model). */
function isPastRetained(o: Offer): boolean {
  return offerPhase(o) === "expired-retained";
}

function listLine(p: Product, o: Offer): string {
  const status = notCurrentStatus(o);
  if (status) return `• {{name:${p.id}}}, {{pack:${p.id}}}: ${status}, cene ne prikazujem kot aktualne`;
  const disc = o.discountPercent != null ? ` ({{discount:${o.id}}} ceneje)` : "";
  const past = isPastRetained(o) ? ` · {{validity:${o.id}}}` : "";
  // The source catalog on every line: several catalogs with different dates are current at once.
  return `• {{name:${p.id}}}, {{pack:${p.id}}}: {{price:${o.id}}}${cardSuffix(o)}${disc} · {{catalog:${o.id}}}${past}`;
}

function shortLabel(p: Product): string {
  return `${displayName(p)}, ${p.packSize}`;
}

function productsBlock(offerIds: string[], layout: "card" | "list", reasons?: Record<string, string>): MessageBlock {
  return { type: "products", offerIds: offerIds.slice(0, MAX_PRODUCTS_SHOWN), layout, ...(reasons && Object.keys(reasons).length ? { reasons } : {}) };
}

function hitsOf(ids: string[]): SearchHit[] {
  return ids
    .map((id): SearchHit | null => {
      const product = getProduct(id);
      const offer = product && getPrimaryOffer(id);
      return product && offer ? { product, offer, score: 0, matched: [] } : null;
    })
    .filter((x): x is SearchHit => !!x);
}

/** Store restriction sentence for offers that are not valid in every SPAR store (DESPAR Koper, SPAR Online, MEGA SPAR types). */
function availabilitySuffix(o: Offer): string {
  return o.availability?.restricted && o.availability.note ? ` Ponudba velja {{availability:${o.id}}}.` : "";
}

/** Single product price sentence: source catalog, the offer's own validity, card conditions and store restriction. */
function priceTemplate(p: Product, o: Offer, spPlus: ChatRequest["spPlus"]): string {
  const status = notCurrentStatus(o);
  if (status) return `${status}: za {{name:${p.id}}}, {{pack:${p.id}}}, cene ne prikazujem kot aktualne.`;
  let t = `V katalogu {{catalog:${o.id}}} je {{name:${p.id}}}, {{pack:${p.id}}}, po {{price:${o.id}}}${cardSuffix(o)}`;
  if (o.discountPercent != null) t += ` ({{discount:${o.id}}} ceneje)`;
  t += `. {{validity:${o.id}}}.${availabilitySuffix(o)}`;
  if (o.conditions.spPlusRequired && spPlus === "no") {
    t += o.regularPriceCents != null ? ` Brez kartice je redna cena {{regularPrice:${o.id}}}.` : " Cena brez kartice v katalogu ni navedena.";
  }
  return t;
}

/** Strong hits: within 85 % of the top score. */
function strongHits(hits: SearchHit[]): SearchHit[] {
  if (!hits.length) return [];
  const top = hits[0].score;
  return hits.filter((h) => h.score >= top * 0.85);
}

function ambiguousDraft(hits: SearchHit[], question: string, makeMessage: (p: Product) => string, withPriceLines = true): Draft {
  const shown = hits.slice(0, MAX_PRODUCTS_SHOWN);
  const lines = withPriceLines ? `\n${shown.map((h) => listLine(h.product, h.offer)).join("\n")}` : "";
  return {
    kind: "ambiguous",
    template: withPriceLines ? `Našel sem več izdelkov:${lines}\n${question}` : question,
    blocks: [
      productsBlock(
        shown.map((h) => h.offer.id),
        "list",
      ),
      { type: "choices", prompt: question, options: shown.map((h) => ({ label: shortLabel(h.product), message: makeMessage(h.product) })) },
    ],
    contextProductIds: shown.map((h) => h.product.id),
    actions: [],
    candidateProductIds: shown.map((h) => h.product.id),
    candidateRecipeIds: [],
    allowModel: false,
  };
}

/** Resolve the target product(s) of a command: explicit mention first, then recent context. */
function resolveTargets(d: DetectedIntent, preferIds?: string[], strict = false): { explicit: boolean; hits: SearchHit[]; unknownMention: boolean } {
  const content = queryContentTokens(d.text, COMMAND_STOP);
  if (content.length) {
    const hits = searchProducts(d.text, { extraStop: COMMAND_STOP, filters: d.filters.line ? { line: d.filters.line } : {} });
    if (hits.length) return { explicit: true, hits: strongHits(hits), unknownMention: false };
    // Words like "to"/"ta" are stopwords; anything left that matched nothing is an unknown mention.
    // For mutations (save/remove) never fall back to context when the user named something we cannot find.
    if (strict || !d.contextProductIds.length) return { explicit: true, hits: [], unknownMention: true };
  }
  let ids = d.contextProductIds;
  if (preferIds && ids.length > 1) {
    const pref = ids.filter((id) => preferIds.includes(id));
    if (pref.length) ids = pref;
  }
  if (!ids.length && preferIds && preferIds.length) ids = preferIds;
  return { explicit: false, hits: hitsOf(ids), unknownMention: false };
}

function unknownDraft(d: DetectedIntent, verb?: "save" | "remove"): Draft {
  const weak = searchProducts(d.text, { minScore: 0.6, limit: 3 });
  const blocks: MessageBlock[] = [];
  // Honest about the limit: the dataset is a verified selection of the catalog, so we never claim the item is absent from the catalog itself.
  let template =
    "Tega izdelka ne najdem med preverjenimi izdelki iz kataloga" +
    (verb === "save"
      ? ", zato ga ne morem dodati v Moj katalog."
      : verb === "remove"
        ? ", zato ga ne morem odstraniti."
        : ", zato ti o njem ne morem zanesljivo povedati cene.");
  if (weak.length) {
    template += " Iz kataloga te morda zanima kaj od tega:";
    template += `\n${weak.map((h) => listLine(h.product, h.offer)).join("\n")}`;
    blocks.push(productsBlock(weak.map((h) => h.offer.id), "list"));
  } else {
    template += " Lahko ti poiščem drug izdelek, pokažem akcije ali predlagam obrok iz kataloga.";
    blocks.push({ type: "choices", options: [{ label: "Pokaži izdelke S-BUDGET", message: "Pokaži S-BUDGET izdelke" }, SUGGESTION_CHOICES[1]] });
  }
  return {
    kind: "unknown_product",
    template,
    blocks,
    contextProductIds: weak.map((h) => h.product.id),
    actions: [],
    candidateProductIds: weak.map((h) => h.product.id),
    candidateRecipeIds: [],
    allowModel: false,
  };
}

function listDraft(intro: string, hits: SearchHit[], opts: { reasons?: Record<string, string>; allowModel?: boolean } = {}): Draft {
  const shown = hits.slice(0, MAX_PRODUCTS_SHOWN);
  return {
    template: `${intro}\n${shown.map((h) => listLine(h.product, h.offer)).join("\n")}`,
    blocks: [productsBlock(shown.map((h) => h.offer.id), "list", opts.reasons)],
    contextProductIds: shown.map((h) => h.product.id),
    actions: [],
    candidateProductIds: shown.map((h) => h.product.id),
    candidateRecipeIds: [],
    allowModel: opts.allowModel ?? true,
  };
}

function singleDraft(h: SearchHit, spPlus: ChatRequest["spPlus"]): Draft {
  return {
    template: priceTemplate(h.product, h.offer, spPlus),
    blocks: [productsBlock([h.offer.id], "card")],
    contextProductIds: [h.product.id],
    actions: [],
    candidateProductIds: [h.product.id],
    candidateRecipeIds: [],
    // A non-current offer is answered verbatim (the model must not turn it back into a present-tense price).
    allowModel: offerPhase(h.offer) === "current",
  };
}

// ------------------------------------------------------------------ intent handlers

function handleLookup(d: DetectedIntent, req: ChatRequest): Draft {
  const content = queryContentTokens(d.text);
  const hits = searchProducts(d.text, { filters: d.filters });
  if (!hits.length) {
    if (!content.length && (d.filters.line || d.filters.maxPriceCents != null)) {
      const listed = d.filters.line
        ? productsInLine(d.filters.line, d.filters)
        : activeProducts()
            .map((p) => ({ product: p, offer: getPrimaryOffer(p.id) }))
            .filter((x): x is { product: Product; offer: Offer } => !!x.offer && x.offer.priceCents <= (d.filters.maxPriceCents ?? Infinity))
            .map((x) => ({ ...x, score: 0, matched: [] }));
      if (listed.length) return listDraft("Iz aktualne ponudbe ti lahko pokažem:", listed);
    }
    if (!content.length) {
      // "Koliko stane izdelek?" – ask back; the next short reply is resolved as a price lookup (see detectIntent).
      return {
        template: ASK_PRODUCT_TEXT,
        blocks: [],
        contextProductIds: [],
        actions: [],
        candidateProductIds: [],
        candidateRecipeIds: [],
        allowModel: false,
        kind: "ask_product",
      };
    }
    return unknownDraft(d);
  }
  const strong = strongHits(hits);
  if (strong.length >= 2) {
    return ambiguousDraft(strong, "Katerega imaš v mislih?", (p) => `Koliko stane ${displayName(p)}, ${p.packSize}?`);
  }
  const single = singleDraft(strong[0], req.spPlus);
  const claimed = claimedPriceCents(d);
  if (claimed == null) return single;
  // The user asserted a price ("Skuta je 1,99 €, kajne?"): answer with the verified price, never with agreement by the model.
  const agrees = claimed === strong[0].offer.priceCents;
  return { ...single, template: `${agrees ? "Da." : "Ne."} ${single.template}`, allowModel: false, kind: "price_check" };
}

/** A price the user asserted ("Skuta je 1,99 €"); ignored when it is a filter ("do 5 €"). */
function claimedPriceCents(d: DetectedIntent): number | null {
  if (d.filters.maxPriceCents != null) return null;
  const m = d.folded.match(/\b(\d{1,3},\d{1,2})\b|\b(\d{1,3})\s*eur\b/);
  return m ? Math.round(parseFloat((m[1] ?? m[2]).replace(",", ".")) * 100) : null;
}

function handleLine(d: DetectedIntent, req: ChatRequest): Draft {
  const content = queryContentTokens(d.text).filter((t) => !/^(izdelk|linij|znamk)/.test(t));
  if (content.length) {
    const hits = searchProducts(d.text, { filters: d.filters });
    if (hits.length) return handleLookup(d, req);
  }
  const line = d.filters.line!;
  const listed = productsInLine(line, d.filters);
  if (!listed.length) return unknownDraft(d);
  const label = listed[0].product.line ?? listed[0].product.brand ?? "";
  return listDraft(`Izdelki ${label} v aktualni ponudbi:`, listed);
}

function handleCheaper(d: DetectedIntent, req: ChatRequest): Draft {
  const t = resolveTargets(d);
  if (t.unknownMention) return unknownDraft(d);
  if (!t.hits.length) {
    // "Kaj je najcenejše?" without context: lowest pack prices in the verified selection.
    const cheapest = activeProducts()
      .map((p) => ({ product: p, offer: getPrimaryOffer(p.id) }))
      .filter((x): x is { product: Product; offer: Offer } => !!x.offer && x.offer.priceUnit === "pack")
      .sort((a, b) => a.offer.priceCents - b.offer.priceCents || a.product.editorialRank - b.product.editorialRank)
      .map((x) => ({ ...x, score: 0, matched: [] }));
    return listDraft("Najnižje cene pakiranj v aktualni ponudbi:", cheapest);
  }
  if (t.hits.length > 1) {
    return ambiguousDraft(t.hits, "Za kateri izdelek iščeš cenejšo možnost?", (p) => `Kaj je ceneje kot ${displayName(p)}?`);
  }
  const base = t.hits[0];
  // A product from an older conversation can be out of its validity window: never quote its price as current.
  const baseStatus = notCurrentStatus(base.offer);
  if (baseStatus) {
    return {
      template: `${baseStatus}: za {{name:${base.product.id}}}, {{pack:${base.product.id}}}, cene ne prikazujem kot aktualne in je ne primerjam z aktualno ponudbo.`,
      blocks: [productsBlock([base.offer.id], "card")],
      contextProductIds: [base.product.id],
      actions: [],
      candidateProductIds: [base.product.id],
      candidateRecipeIds: [],
      allowModel: false,
    };
  }
  const alts = cheaperAlternatives(base.product.id, { spPlus: req.spPlus });
  if (!alts.length) {
    return {
      template: `Za {{name:${base.product.id}}} ({{price:${base.offer.id}}}) v katalogu ne najdem cenejše primerljive možnosti.`,
      blocks: [productsBlock([base.offer.id], "card")],
      contextProductIds: [base.product.id],
      actions: [],
      candidateProductIds: [base.product.id],
      candidateRecipeIds: [],
      allowModel: true,
    };
  }
  const basis = comparablePrice(base.product, base.offer);
  const note = basis.basis === "unit" ? ` (primerjava po ceni na ${basis.unit === "kos" ? "kos" : basis.unit})` : "";
  return listDraft(`Cenejše primerljive možnosti iz kataloga od {{name:${base.product.id}}} ({{price:${base.offer.id}}})${note}:`, alts);
}

function handleSave(d: DetectedIntent): Draft {
  const t = resolveTargets(d, undefined, true);
  if (t.unknownMention) return unknownDraft(d, "save");
  if (!t.hits.length) {
    return {
      template: "Kateri izdelek želiš dodati v Moj katalog? Napiši njegovo ime.",
      blocks: [],
      contextProductIds: [],
      actions: [],
      candidateProductIds: [],
      candidateRecipeIds: [],
      allowModel: false,
      kind: "ambiguous",
    };
  }
  if (t.hits.length > 1) {
    return ambiguousDraft(t.hits, "Kateri izdelek naj dodam v Moj katalog?", (p) => `Dodaj ${displayName(p)}, ${p.packSize}`, false);
  }
  const h = t.hits[0];
  const claimed = claimedPriceCents(d);
  const priceNote = claimed != null && claimed !== h.offer.priceCents ? ` Cene ne morem spremeniti: v katalogu stane {{price:${h.offer.id}}}.` : "";
  return {
    template: `{{name:${h.product.id}}}, {{pack:${h.product.id}}}.${priceNote}`,
    blocks: [productsBlock([h.offer.id], "card")],
    contextProductIds: [h.product.id],
    actions: [{ type: "save", productId: h.product.id }],
    candidateProductIds: [h.product.id],
    candidateRecipeIds: [],
    allowModel: false,
  };
}

function handleRemove(d: DetectedIntent, req: ChatRequest): Draft {
  const t = resolveTargets(d, req.savedProductIds.filter((id) => !!getProduct(id)), true);
  if (t.unknownMention) return unknownDraft(d, "remove");
  if (!t.hits.length) {
    return {
      template: "Kateri izdelek želiš odstraniti iz Mojega kataloga?",
      blocks: [],
      contextProductIds: [],
      actions: [],
      candidateProductIds: [],
      candidateRecipeIds: [],
      allowModel: false,
      kind: "ambiguous",
    };
  }
  if (t.hits.length > 1) {
    return ambiguousDraft(t.hits, "Kateri izdelek naj odstranim iz Mojega kataloga?", (p) => `Odstrani ${displayName(p)}, ${p.packSize}`, false);
  }
  const h = t.hits[0];
  return {
    template: `{{name:${h.product.id}}}, {{pack:${h.product.id}}}.`,
    blocks: [productsBlock([h.offer.id], "card")],
    contextProductIds: [h.product.id],
    actions: [{ type: "remove", productId: h.product.id }],
    candidateProductIds: [h.product.id],
    candidateRecipeIds: [],
    allowModel: false,
  };
}

function handleWhere(d: DetectedIntent): Draft {
  const t = resolveTargets(d);
  if (t.unknownMention) return unknownDraft(d);
  if (!t.hits.length) {
    return {
      template: "Kateri izdelek naj poiščem v letaku? Napiši njegovo ime.",
      blocks: [],
      contextProductIds: [],
      actions: [],
      candidateProductIds: [],
      candidateRecipeIds: [],
      allowModel: false,
      kind: "ambiguous",
    };
  }
  if (t.hits.length > 1) {
    return ambiguousDraft(t.hits, "Kateri izdelek naj poiščem v letaku?", (p) => `Kje je ${displayName(p)}, ${p.packSize} v letaku?`, false);
  }
  const h = t.hits[0];
  const whereStatus = notCurrentStatus(h.offer);
  const statusSuffix = whereStatus ? ` ${whereStatus}.` : "";
  const pl = getPlacementsForProduct(h.product.id)[0];
  if (!pl) {
    return {
      template: `Za {{name:${h.product.id}}} v letaku nimam označenega mesta.${statusSuffix}`,
      blocks: [productsBlock([h.offer.id], "card")],
      contextProductIds: [h.product.id],
      actions: [],
      candidateProductIds: [h.product.id],
      candidateRecipeIds: [],
      allowModel: false,
    };
  }
  return {
    template: `{{name:${h.product.id}}} je v letaku na PDF-strani {{page:${h.product.id}}}.${statusSuffix}`,
    blocks: [productsBlock([h.offer.id], "card")],
    contextProductIds: [h.product.id],
    actions: [{ type: "open_leaflet", productId: h.product.id }],
    candidateProductIds: [h.product.id],
    candidateRecipeIds: [],
    allowModel: false,
  };
}

/**
 * "Kaj je najbolj znižano?" / "Kaj je zdaj v akciji?": CURRENT verified discounts only. Never upcoming promos,
 * future prices or forecasts (those belong to the discount_timing intent); candidatePromoIds stays empty so a
 * live model cannot reference them either.
 */
function handleDiscounts(req: ChatRequest): Draft {
  const ranked = rankDiscounts({ limit: MAX_PRODUCTS_SHOWN });
  return {
    template: discountTemplate(ranked, req.spPlus),
    blocks: ranked.length
      ? [{ type: "discount_timeline", currentOfferIds: ranked.map((r) => r.offer.id), upcomingPromoIds: [] }]
      : [{ type: "choices", options: [{ label: "Pokaži izdelke S-BUDGET", message: "Pokaži S-BUDGET izdelke" }] }],
    contextProductIds: ranked.map((r) => r.product.id),
    actions: [],
    candidateProductIds: ranked.map((r) => r.product.id),
    candidateRecipeIds: [],
    candidatePromoIds: [],
    allowModel: true,
  };
}

/** "Kdaj bo izdelek najbolj znižan?" (no product named): ask back; the next short reply is resolved as a timing query. */
function askTimingProductDraft(): Draft {
  return {
    template: ASK_TIMING_PRODUCT_TEXT,
    blocks: [],
    contextProductIds: [],
    actions: [],
    candidateProductIds: [],
    candidateRecipeIds: [],
    allowModel: false,
    kind: "ask_timing_product",
  };
}

/** Timing question about a product we cannot find: honest, and NO product cards. */
function timingNotFoundDraft(): Draft {
  return {
    template: "Tega izdelka ne najdem med preverjenimi izdelki iz kataloga, zato ti ne morem povedati, kdaj bo v akciji. Poskusi z drugim izdelkom ali znamko.",
    blocks: [{ type: "choices", options: [SUGGESTION_CHOICES[1]] }],
    contextProductIds: [],
    actions: [],
    candidateProductIds: [],
    candidateRecipeIds: [],
    allowModel: false,
    kind: "unknown_product",
  };
}

/**
 * "Kdaj je Perutnina Ptuj znižana?" / "Kaj bo znižano naslednji teden?": a deterministic answer (never phrased by
 * the model) combining the verified current discounts, the structured upcoming demo promos and the DEMO forecast
 * (every verified product is simulated to be promoted next week, with no invented price).
 */
function handleTiming(d: DetectedIntent): Draft {
  const lineHits = d.filters.line ? productsInLine(d.filters.line) : [];
  const lineWords = new Set(lineHits.flatMap((h) => queryContentTokens(`${h.product.brand ?? ""} ${h.product.line ?? ""}`)));
  const stop = new Set([...TIMING_STOP, ...lineWords]);
  const content = queryContentTokens(d.text, stop);
  let products: Product[] | null = null; // null = general question
  if (content.length) {
    const hits = searchProducts(d.text, { extraStop: stop, filters: d.filters.line ? { line: d.filters.line } : {} });
    if (!hits.length) return timingNotFoundDraft();
    products = strongHits(hits).map((h) => h.product);
  } else if (lineHits.length) {
    products = lineHits.map((h) => h.product);
  } else {
    const refersToContext = /\b(ta|to|tega|teh)\b/.test(d.folded);
    const namesGenericProduct = /\bizdelek\b/.test(d.folded) && !refersToContext;
    if (namesGenericProduct || (/\bkdaj\b/.test(d.folded) && !d.contextProductIds.length)) return askTimingProductDraft();
    if (d.contextProductIds.length && (refersToContext || /\bkdaj\b/.test(d.folded)) && !/\bkaj\b/.test(d.folded)) {
      // "Kdaj bo to znižano?" after a product answer.
      products = d.contextProductIds.map((id) => getProduct(id)).filter((p): p is Product => !!p);
    }
  }
  products = products?.slice(0, MAX_UPCOMING) ?? null;

  const ids = products?.map((p) => p.id);
  const current = ids ? currentDiscountsOf(ids) : [];
  const upcoming = rankUpcoming(ids ? { productIds: ids } : {});
  const structuredIds = new Set(upcoming.map((u) => u.product.id));
  const forecastIds = products ? forecastOnlyIds(ids!.filter((id) => !structuredIds.has(id))) : [];
  const involved = Array.from(new Map([...current.map((r) => r.product), ...upcoming.map((u) => u.product), ...forecastIds.map((id) => getProduct(id)!)].map((p) => [p.id, p])).values());
  const base = { actions: [], candidateRecipeIds: [], allowModel: false, candidatePromoIds: upcoming.map((u) => u.promo.id) };

  if (!products) {
    if (!upcoming.length) {
      return { ...base, template: generalTimingTemplate(upcoming), blocks: [{ type: "choices", options: [SUGGESTION_CHOICES[1]] }], contextProductIds: [], candidateProductIds: [] };
    }
    return {
      ...base,
      template: generalTimingTemplate(upcoming),
      blocks: [{ type: "discount_timeline", currentOfferIds: [], upcomingPromoIds: upcoming.map((u) => u.promo.id) }],
      contextProductIds: involved.map((p) => p.id),
      candidateProductIds: involved.map((p) => p.id),
    };
  }
  if (upcoming.length || forecastIds.length) {
    return {
      ...base,
      template: forecastTemplate(products, upcoming),
      blocks: [
        {
          type: "discount_timeline",
          currentOfferIds: current.map((r) => r.offer.id),
          upcomingPromoIds: upcoming.map((u) => u.promo.id),
          ...(forecastIds.length ? { forecastProductIds: forecastIds } : {}),
        },
      ],
      contextProductIds: involved.map((p) => p.id),
      candidateProductIds: involved.map((p) => p.id),
    };
  }
  // Defensive: no verified offer to forecast for - just show what is in the catalog.
  const shown = hitsOf(products.map((p) => p.id)).slice(0, MAX_PRODUCTS_SHOWN);
  if (!shown.length) return timingNotFoundDraft();
  return {
    ...base,
    template: "Za ta izdelek nimam napovedi akcije. Spodaj je njegova cena v katalogu.",
    blocks: [productsBlock(shown.map((h) => h.offer.id), shown.length === 1 ? "card" : "list")],
    contextProductIds: shown.map((h) => h.product.id),
    candidateProductIds: shown.map((h) => h.product.id),
  };
}

function handleMeal(mealReq: MealRequest): Draft {
  const s = suggestMeal(mealReq);
  const template = mealTemplate(s, mealReq);
  if (s.choice) {
    const ids = recipeProductIds(s.choice.recipe);
    return {
      template,
      blocks: [{ type: "recipe", recipeId: s.choice.recipe.id }],
      contextProductIds: ids,
      actions: [],
      candidateProductIds: ids,
      candidateRecipeIds: [s.choice.recipe.id],
      allowModel: true,
    };
  }
  if (mealReq.kind === "breakfast") {
    const prods = breakfastProducts(MAX_PRODUCTS_SHOWN);
    if (prods.length) {
      return listDraft("Za hiter zajtrk ti iz aktualne ponudbe predlagam:", hitsOf(prods.map((p) => p.id)));
    }
  }
  return {
    template,
    blocks: [{ type: "choices", options: [SUGGESTION_CHOICES[0], SUGGESTION_CHOICES[1]] }],
    contextProductIds: [],
    actions: [],
    candidateProductIds: [],
    candidateRecipeIds: [],
    allowModel: false,
  };
}

const defaultRecommend: RecommendFn = (saved, opts) => getRecommendations(saved, { ...opts, fillEditorial: true });

/** Words of a recommendation request that do not name a product ("Kaj mi priporočaš od mesa?"). */
const RECOMMEND_STOP = new Set(
  (
    "priporoci priporocis priporocas priporocam priporocil priporocila priporocilo priporocate priporocite " +
    "predlagaj predlagajte predlagas predlagate predlog predloge predlogov svetuj svetujes svetujte " +
    "dobrega dobro dobre kaksnega kaksne kaj mi nekaj kupiti kupim vzamem vzeti"
  ).split(" "),
);

function handleRecommend(d: DetectedIntent, req: ChatRequest, deps: ResponderDeps): Draft {
  const saved = req.savedProductIds.filter((id) => !!getProduct(id));
  // A named category or product ("od mesa", "za žar") narrows the suggestions to matching verified catalog products.
  if (!/\bpodobn/.test(d.folded) && queryContentTokens(d.text, RECOMMEND_STOP).length) {
    const hits = searchProducts(d.text, { extraStop: RECOMMEND_STOP, filters: d.filters });
    if (hits.length) return listDraft("Med izdelki v aktualni ponudbi ti priporočam:", hits);
  }
  let recs: { productId: string; reason: string }[] = [];
  try {
    recs = (deps.recommend ?? defaultRecommend)(saved, { limit: MAX_PRODUCTS_SHOWN });
  } catch {
    recs = [];
  }
  if (!recs.length) {
    // Local fallback: editorial order, not yet saved.
    recs = activeProducts().filter((p) => !saved.includes(p.id)).slice(0, MAX_PRODUCTS_SHOWN).map((p) => ({ productId: p.id, reason: "Iz izbora demo kataloga" }));
  }
  const hits = hitsOf(recs.map((r) => r.productId).filter((id) => !saved.includes(id)));
  if (!hits.length) {
    return {
      template: "Vse izdelke, ki bi ti jih priporočil iz kataloga, že imaš v Mojem katalogu.",
      blocks: [],
      contextProductIds: [],
      actions: [],
      candidateProductIds: [],
      candidateRecipeIds: [],
      allowModel: false,
    };
  }
  const reasons: Record<string, string> = {};
  for (const r of recs) {
    const o = getPrimaryOffer(r.productId);
    if (o && r.reason) reasons[o.id] = r.reason;
  }
  const intro = saved.length ? "Glede na tvoj Moj katalog ti iz aktualne ponudbe predlagam:" : "Med izdelki v aktualni ponudbi ti priporočam:";
  return listDraft(intro, hits, { reasons });
}

// ------------------------------------------------------------------ store location (mocked demo data)

/** Words of an in-store question that do not name a product ("Kje v SPAR trgovini je …?"). */
const STORE_QUERY_STOP = new Set(
  (
    "kje kam najdem najdes najti nahaja nahajajo stoji stojijo lezi spar sparu interspar trgovina trgovini trgovine market marketu prodajalni " +
    "moji moja tej nasi najblizji oddelek oddelku katerem polica polici policah vrsta vrsti prehodu delu iscem isces"
  ).split(" "),
);

function noModelDraft(template: string, blocks: MessageBlock[], kind?: ReplyKind): Draft {
  return { template, blocks, contextProductIds: [], actions: [], candidateProductIds: [], candidateRecipeIds: [], allowModel: false, ...(kind ? { kind } : {}) };
}

/** Appended to every simulated store answer so the text itself (not only the card badge) says it is demo data. */
export const DEMO_STORE_NOTE = "(Demo: lokacija in trgovine so simulirane.)";
export const DEMO_STORE_MAP_NOTE = "(Demo: zemljevid trgovine je simuliran.)";
export const STORES_UNAVAILABLE_TEXT = "Iskanje najbližje SPAR trgovine trenutno ni na voljo. Lahko ti pomagam z izdelki, cenami in akcijami iz kataloga.";
export const STORE_MAP_UNAVAILABLE_TEXT = "Zemljevid trgovine trenutno ni na voljo. Lahko ti pomagam z izdelki, cenami in akcijami iz kataloga.";

/** Real store finder (NEXT_PUBLIC_SPARKO_STORE_FINDER, default OFF): the card renders the finder; no demo note. */
export const STORE_FINDER_TEXT =
  "Najbližjo znano preverjeno SPAR trgovino poiščeš spodaj: lokacijo uporabim šele po tvojem kliku, razdalja je zračna. Seznam še ni popoln, zato je ob njem povezava na uradni iskalnik.";

/**
 * In-store location without a verified floor plan (no real SPAR layouts exist; the simulated map is off): department
 * guidance only, and the text says the aisle is unknown. Never an aisle or shelf number. Shown only with the store
 * finder on (A-14): with every flag off the answer stays the s7-rc1 STORE_MAP_UNAVAILABLE_TEXT.
 */
export function storeDepartmentText(productLabel: string, departmentLabel: string): string {
  return `${productLabel}: v SPAR trgovinah običajno v oddelku ${departmentLabel}. Natančnega prehoda ali police v tvoji trgovini ne poznam, ker tlorisov trgovin nimam.`;
}

function handleNearestStore(): Draft {
  if (isStoreFinderEnabled()) return noModelDraft(STORE_FINDER_TEXT, [{ type: "nearest_store" }]);
  if (!isDemoFeatureEnabled("stores")) return noModelDraft(STORES_UNAVAILABLE_TEXT, []);
  return noModelDraft(`${NEAREST_STORE_TEXT} ${DEMO_STORE_NOTE}`, [{ type: "nearest_store" }]);
}

function handleStoreLocation(d: DetectedIntent): Draft {
  const found = findStoreSection(d.text);
  if (!isDemoFeatureEnabled("storeMap")) {
    if (isStoreFinderEnabled() && found && found.section.id !== "blagajne") return noModelDraft(storeDepartmentText(found.productLabel, found.section.label), []);
    return noModelDraft(STORE_MAP_UNAVAILABLE_TEXT, []);
  }
  if (found) return noModelDraft(`${storeLocationText(found.productLabel, found.section)} ${DEMO_STORE_MAP_NOTE}`, [{ type: "store_map", sectionId: found.section.id }]);
  // "Kje v trgovini je izdelek?" – ask back; the next short reply is resolved as a store location (see detectIntent).
  if (!queryContentTokens(d.text, STORE_QUERY_STOP).length) return noModelDraft(ASK_STORE_PRODUCT_TEXT, [], "ask_product");
  return noModelDraft("Tega izdelka na zemljevidu trgovine še nimam označenega. Poskusi z drugim izdelkom, na primer s kruhom, mlekom ali sadjem.", [
    {
      type: "choices",
      options: [
        { label: "Kje je kruh?", message: "Kje v trgovini je kruh?" },
        { label: "Kje je mleko?", message: "Kje v trgovini je mleko?" },
        { label: "Kje je sadje?", message: "Kje v trgovini je sadje?" },
      ],
    },
  ]);
}

// ------------------------------------------------------------------ no current offers (real date past every offer)

/** Intents whose answer would quote an offer price or build a list from current offers. */
const OFFER_INTENTS: ReadonlySet<Intent> = new Set<Intent>([
  "price_lookup",
  "line",
  "cheaper",
  "discounts",
  "discount_timing",
  "meal",
  "breakfast",
  "recommend",
  "save",
  "where_in_leaflet",
  "unknown_product",
]);

/** Text when nothing is current: before every catalog, or after the last offer ended. Never quotes a price. */
export function noActiveOffersText(now?: Date): string {
  const ref = referenceDate(now);
  const windows = offers.map((o) => offerWindow(o)).filter((w): w is NonNullable<typeof w> => !!w);
  const ended = windows.filter((w) => printedStatus(w, ref) === "expired").map((w) => w.to).sort().reverse()[0];
  const next = windows.filter((w) => printedStatus(w, ref) === "upcoming").map((w) => w.from).sort()[0];
  if (next && !ended) return `Trenutno v SPAR katalogih ni aktivnih ponudb. Ponudba se začne ${formatDate(next)}.`;
  return (
    "Trenutno v SPAR katalogih ni aktivnih ponudb" +
    (ended ? ` – zadnja ponudba je potekla ${formatDate(ended)}` : "") +
    ". Pretekle kataloge si lahko še vedno ogledaš med letaki, njihovih cen pa ne prikazujem kot aktualnih."
  );
}

/** A named product whose offer is no longer current ("Ponudba je potekla"), else null. Never quotes its price. */
function expiredProductLine(text: string, now?: Date): string | null {
  const hit = searchProducts(text, { list: allProducts, limit: 1 })[0];
  if (!hit || isOfferCurrent(hit.offer, now)) return null;
  const w = offerWindow(hit.offer);
  if (!w || w.to >= referenceDate(now)) return null;
  return `Ponudba je potekla ${formatDate(w.to)}: za ${displayName(hit.product)} (${hit.product.packSize}) cene ne prikazujem kot aktualne.`;
}

function noActiveOffersDraft(d: DetectedIntent): Draft {
  const expired = d.intent === "save" || d.intent === "remove" ? null : expiredProductLine(d.text);
  const template = expired ? `${expired} ${noActiveOffersText()}` : noActiveOffersText();
  return { ...noModelDraft(template, []), kind: "no_active_offers" };
}

function simpleDraft(template: string, choices = starterPrompts(), allowModel = true): Draft {
  return {
    template,
    blocks: choices.length ? [{ type: "choices", options: choices }] : [],
    contextProductIds: [],
    actions: [],
    candidateProductIds: [],
    candidateRecipeIds: [],
    allowModel,
  };
}

/**
 * Questions about one named catalog ("Pokaži izdelke iz INTERSPAR kataloga") or about what is new: answered from the
 * current offers with the catalog's real dates (catalogQuery.ts). Exact wording, no model.
 */
function catalogScopedDraft(d: DetectedIntent): Draft | null {
  if (["save", "remove", "nearest_store", "store_location", "where_in_leaflet", "discount_timing"].includes(d.intent)) return null;
  const content = queryContentTokens(d.text);
  const named = detectCatalog(d.folded);
  if (named && isGeneralCatalogQuestion(d.folded, content)) {
    const a = catalogAnswer(named);
    if (a.productIds.length) return { ...listDraft(a.text, hitsOf(a.productIds)), allowModel: false };
    return simpleDraft(a.text, SUGGESTION_CHOICES, false);
  }
  if (/\b(kaj je novega|novosti|novi izdelki|nove izdelke|novih izdelk\w*|kaj je novo)\b/.test(d.folded)) {
    const n = newInCatalog();
    if (n.products.length) return { ...listDraft(n.text, hitsOf(n.products.map((p) => p.id))), allowModel: false };
  }
  return null;
}

/**
 * Retention policy past the printed validity (retentionNotice() due): the shopping view also holds expired-retained
 * catalog prices, so fixed phrases must not call it "aktualna ponudba". Order matters (longest first). Offers past
 * their printed validity are answered verbatim (no model rephrasing into a present-tense price).
 */
const RETAINED_WORDING: [RegExp, string][] = [
  [/so v aktualni ponudbi/g, "so v ponudbi"],
  [/Novo v aktualni ponudbi/g, "Novo v katalogih"],
  [/aktualno ponudbo v katalogu/g, "ponudbo v katalogih"],
  [/aktualnih SPAR katalogih/g, "SPAR katalogih"],
  [/aktualne SPAR kataloge/g, "SPAR kataloge"],
  [/iz aktualne ponudbe/g, "iz katalogov"],
  [/v aktualni ponudbi/g, "v katalogih"],
  [/aktualno ponudbo/g, "ponudbo v katalogih"],
];

/** Offer ids shown as cards/rows in a reply (products and discount blocks). */
export function blockOfferIds(blocks: MessageBlock[]): string[] {
  return blocks.flatMap((b) => (b.type === "products" ? b.offerIds : b.type === "discount_timeline" ? b.currentOfferIds : []));
}

function retainedWording(draft: Draft): Draft {
  let template = draft.template;
  for (const [re, to] of RETAINED_WORDING) template = template.replace(re, to);
  const offerIds = blockOfferIds(draft.blocks);
  const past = offerIds.some((id) => {
    const o = offers.find((x) => x.id === id);
    return !!o && offerPhase(o) !== "current";
  });
  return { ...draft, template, allowModel: draft.allowModel && !past };
}

// ------------------------------------------------------------------ entry point

export function buildDeterministicReply(req: ChatRequest, deps: ResponderDeps = {}): DeterministicReply {
  const d = detectIntent(req.messages);
  let intent: Intent = d.intent;
  let draft: Draft;
  const ctx: PlaceholderContext = { spPlus: req.spPlus, budgetCents: null, servings: null };
  const special = catalogScopedDraft(d);
  if (special) draft = special;
  // Real date past (or before) every offer: offer questions get the honest "no current offers" answer, never an
  // expired price presented as current. Small talk, help, store features and removing saved items still work.
  else if (OFFER_INTENTS.has(d.intent) && !hasShoppableOffers()) draft = noActiveOffersDraft(d);
  else switch (d.intent) {
    // Small talk: no numbers, no products, no dates – a live model may rephrase these within the guardrails.
    case "greeting":
      draft = simpleDraft("Živjo! 👋 Kaj bi rad preveril v aktualnih SPAR katalogih?");
      break;
    case "how_are_you":
      draft = simpleDraft("Super, hvala 😊 Pripravljen sem ti pomagati z izdelki, cenami, akcijami ali idejami iz aktualne ponudbe.");
      break;
    case "thanks":
      draft = simpleDraft(
        /hvala/.test(d.folded) ? "Ni za kaj! Če želiš, preverim še kakšno ceno ali akcijo iz kataloga." : "Super. Če te zanima še kaj iz kataloga, kar vprašaj.",
        [],
      );
      break;
    case "help": {
      // Kept exact (no model) so the capability list is always accurate.
      const example = helpExampleProduct();
      const examples = /\bvprasa/.test(d.folded) && example ? `\nNa primer: »Koliko stane ${example}?«, »Kaj je najbolj znižano?« ali »Kaj lahko skuham za večerjo?«` : "";
      const stores = isDemoFeatureEnabled("stores");
      const storeMap = isDemoFeatureEnabled("storeMap");
      const location =
        stores && storeMap
          ? " Pomagam ti lahko tudi poiskati najbližji SPAR ali izdelek v trgovini."
          : stores
            ? " Pomagam ti lahko tudi poiskati najbližji SPAR."
            : storeMap
              ? " Pomagam ti lahko tudi poiskati izdelek v trgovini."
              : "";
      const noneActive = hasShoppableOffers() ? "" : `\n${noActiveOffersText()}`;
      draft = simpleDraft(
        "Pomagam ti raziskovati aktualne SPAR kataloge – preverim cene in akcije, poiščem izdelke, predlagam jedi in izdelke glede na tvoj proračun, dodajam izdelke v Moj katalog in ti pokažem, kje jih najdeš v letaku." +
          location +
          examples +
          noneActive,
        starterPrompts(),
        false,
      );
      break;
    }
    case "out_of_scope": {
      const topic = /\b(vreme\w*|vremensk\w*|dez\w*|sneg\w*|temperatur\w*|napoved)\b/.test(d.folded) ? "Za vreme" : "Pri tem";
      draft = simpleDraft(`${topic} ti ne znam zanesljivo pomagati, lahko pa ti pomagam preveriti izdelke, cene, akcije ali ideje iz SPAR kataloga.`);
      break;
    }
    case "save":
      draft = handleSave(d);
      break;
    case "remove":
      draft = handleRemove(d, req);
      break;
    case "where_in_leaflet":
      draft = handleWhere(d);
      break;
    case "nearest_store":
      draft = handleNearestStore();
      break;
    case "store_location":
      draft = handleStoreLocation(d);
      break;
    case "cheaper":
      draft = handleCheaper(d, req);
      break;
    case "discounts":
      draft = handleDiscounts(req);
      break;
    case "discount_timing":
      draft = handleTiming(d);
      break;
    case "breakfast":
    case "meal": {
      const meal = d.meal ?? { kind: "any" as const, servings: null, budgetCents: null };
      const mealReq: MealRequest =
        d.intent === "breakfast"
          ? { kind: "breakfast", servings: null, budgetCents: null, spPlus: req.spPlus }
          : { kind: meal.kind, servings: meal.servings, budgetCents: meal.budgetCents, spPlus: req.spPlus };
      ctx.budgetCents = mealReq.budgetCents;
      ctx.servings = mealReq.servings;
      draft = handleMeal(mealReq);
      break;
    }
    case "recommend":
      draft = handleRecommend(d, req, deps);
      break;
    case "line":
      draft = handleLine(d, req);
      break;
    case "price_lookup":
    default:
      draft = handleLookup(d, req);
      break;
  }
  if (draft.kind === "unknown_product") intent = "unknown_product";
  for (const rid of draft.candidateRecipeIds) if (!getRecipe(rid)) throw new Error("unknown recipe");
  if (retentionNotice()) draft = retainedWording(draft);
  const text = render(draft.template, ctx);
  return {
    intent,
    kind: draft.kind ?? intent,
    template: draft.template,
    text,
    blocks: draft.blocks,
    contextProductIds: draft.contextProductIds,
    actions: draft.actions,
    candidateProductIds: draft.candidateProductIds,
    candidateRecipeIds: draft.candidateRecipeIds,
    candidatePromoIds: draft.candidatePromoIds ?? [],
    allowModel: draft.allowModel,
    placeholderCtx: ctx,
  };
}
