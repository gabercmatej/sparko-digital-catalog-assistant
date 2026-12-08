import { z } from "zod";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const cents = z.number().int().nonnegative();
const unit = z.number().min(0).max(1);
const publicPath = z.string().regex(/^\/[a-z0-9/_.-]+$/, "public path must be lowercase, start with /");
const normBox = z.object({ x: unit, y: unit, width: unit.positive(), height: unit.positive() });
const imageRef = z.object({ src: publicPath, width: z.number().int().positive(), height: z.number().int().positive() });

export const catalogPageSchema = z.object({
  pdfPageIndex: z.number().int().nonnegative(),
  pdfPageNumber: z.number().int().positive(),
  printedPageLabel: z.string().nullable(),
  image: imageRef,
  thumb: imageRef,
  theme: z.string().nullable(),
});

export const productSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  identityKey: z.string().min(1),
  name: z.string().min(1),
  brand: z.string().nullable(),
  line: z.string().nullable(),
  descriptor: z.string().nullable(),
  packSize: z.string().min(1),
  quantity: z.object({ amount: z.number().positive(), unit: z.enum(["g", "kg", "ml", "l", "kos"]) }).nullable(),
  categories: z.array(z.string().regex(/^[a-z0-9-]+$/)).min(1),
  aliases: z.array(z.string().min(1)),
  image: imageRef.extend({
    provenance: z.string().min(1).optional(),
    // S7 C1 (additive)
    quality: z.enum(["verified_clean", "acceptable_source", "needs_review", "missing"]).optional(),
    variants: z.array(imageRef).optional(),
    sourceCrop: imageRef.optional(),
  }),
  theme: z.string().nullable(),
  editorialRank: z.number().int(),
  isNew: z.boolean(),
  newSource: z.enum(["printed_badge", "demo_editorial"]).nullable(),
});

const smallCount = z.number().int().min(1).max(100);
/** Printed non-price promotion (S7 additive). multi_buy needs buy > pay; nth_item_discount needs nth and percent. */
export const offerPromotionSchema = z
  .object({
    kind: z.enum(["multi_buy", "nth_item_discount", "gift", "loyalty_points", "other"]),
    text: z.string().min(1).max(300),
    buy: smallCount.nullable().optional(),
    pay: smallCount.nullable().optional(),
    nth: z.number().int().min(2).max(100).nullable().optional(),
    percent: z.number().int().min(1).max(100).nullable().optional(),
  })
  .refine((p) => p.kind !== "multi_buy" || (p.buy != null && p.pay != null && p.buy > p.pay), {
    message: "multi_buy needs buy > pay",
  })
  .refine((p) => p.kind !== "nth_item_discount" || (p.nth != null && p.percent != null), {
    message: "nth_item_discount needs nth and percent",
  });

export const offerSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  productId: z.string(),
  catalogId: z.string(),
  priceCents: cents.positive(),
  priceUnit: z.enum(["pack", "kg", "100g", "kos"]),
  priceKind: z.enum(["catalog_price", "loyalty_price", "coupon_price"]),
  regularPriceCents: cents.nullable(),
  discountPercent: z.number().int().min(1).max(90).nullable(),
  unitPrice: z.object({ cents: cents.positive(), per: z.enum(["kg", "l"]) }).nullable(),
  /** S7 additive (optional): printed lowest price of the last 30 days (Omnibus). */
  lowestPrice30dCents: cents.positive().nullable().optional(),
  /** S7 additive (optional): printed non-price promotions; see OfferPromotion in types.ts. */
  promotions: z.array(offerPromotionSchema).nullable().optional(),
  conditions: z.object({ spPlusRequired: z.boolean(), couponRequired: z.boolean(), note: z.string().nullable() }),
  validity: z.object({
    status: z.enum(["explicit", "catalog_default", "unknown"]),
    from: isoDate.nullable(),
    to: isoDate.nullable(),
    evidence: z.string().nullable().optional(),
  }),
  availability: z.object({ restricted: z.boolean(), note: z.string().nullable() }),
  sourceQuote: z.string().min(1).optional(),
  verification: z.object({
    status: z.enum(["verified", "partial"]),
    checkedOn: isoDate,
    method: z.string().min(1).optional(),
    notes: z.string().nullable().optional(),
  }),
});

export const placementSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  offerId: z.string(),
  catalogId: z.string(),
  pdfPageIndex: z.number().int().nonnegative(),
  pdfPageNumber: z.number().int().positive(),
  printedPageLabel: z.string().nullable(),
  bbox: normBox,
  // S7 C1 (additive): absent -> legacy bbox for tap and highlight
  geometry: z.object({ visual: normBox, tap: normBox, offer: normBox.optional(), highlight: normBox }).optional(),
});

export const recipeSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  title: z.string().min(1),
  kind: z.enum(["dinner", "breakfast", "lunch"]),
  servings: z.number().int().positive(),
  budgetCents: cents.nullable(),
  ingredients: z
    .array(
      z.object({
        offerId: z.string(),
        requiredQuantity: z.string().min(1),
        packsNeeded: z.number().int().positive(),
        conversionNote: z.string().min(1),
      }),
    )
    .min(1),
  pantryAssumptions: z.array(z.string()),
  steps: z.array(z.string()).min(1),
  minutes: z.number().int().positive().nullable(),
});

export const catalogSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  retailer: z.enum(["spar", "interspar", "spar-online", "despar"]),
  title: z.string(),
  issueLabel: z.string(),
  publishedDate: isoDate,
  validFrom: isoDate,
  validTo: isoDate,
  validityNote: z.string().nullable(),
  pageRules: z.array(
    z.object({ pdfPages: z.array(z.number().int().positive()).min(1), printedLabels: z.array(z.string().nullable()), from: isoDate, to: isoDate }),
  ),
  availability: z.string().nullable(),
  homeOrder: z.number().int().positive().nullable(),
  sourceFile: z.string(),
  pdfUrl: publicPath,
  pageCount: z.number().int().positive(),
  cover: imageRef,
  pages: z.array(catalogPageSchema),
});

export const catalogDataSchema = z.object({
  version: z.literal(3),
  catalogs: z.array(catalogSchema).min(1),
  products: z.array(productSchema),
  offers: z.array(offerSchema),
  placements: z.array(placementSchema),
  recipes: z.array(recipeSchema),
});

/** src/data/historical.json — the earlier SPAR 41/26 / INTERSPAR 14/26 data (saved items, old chats only). */
export const historicalDataSchema = z.object({
  version: z.literal(1),
  note: z.string().min(1),
  catalogs: z.array(catalogSchema).min(1),
  products: z.array(productSchema),
  offers: z.array(offerSchema),
  placements: z.array(placementSchema),
});

/** src/data/future-promos.json — DEMO MOCK of upcoming promotions (see FuturePromo in types.ts). */
export const futurePromoDataSchema = z.object({
  version: z.literal(1),
  mock: z.literal(true),
  note: z.string().min(1),
  period: z.object({ from: isoDate, to: isoDate }),
  promos: z.array(
    z.object({
      id: z.string().regex(/^[a-z0-9-]+$/),
      productId: z.string(),
      catalogId: z.string(),
      validFrom: isoDate,
      validTo: isoDate,
      priceCents: cents.positive(),
      regularPriceCents: cents.nullable(),
      discountPercent: z.number().int().min(1).max(90).nullable(),
      spPlusRequired: z.boolean(),
    }),
  ),
});

// ---------------------------------------------------------------- chat API

export const MAX_MESSAGE_CHARS = 600;
export const MAX_HISTORY = 12;

export const chatRequestSchema = z.object({
  conversationId: z.string().min(1).max(80),
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        text: z.string().max(4000),
        contextProductIds: z.array(z.string().max(80)).max(20).optional(),
      }),
    )
    .min(1)
    .max(MAX_HISTORY)
    // zod 4 still runs refinements after a failed .min(1); guard against empty arrays.
    .refine((m) => m.length > 0 && m[m.length - 1].role === "user", "last message must be from user")
    .refine((m) => {
      if (m.length === 0) return false;
      const t = m[m.length - 1].text.trim();
      return t.length > 0 && t.length <= MAX_MESSAGE_CHARS;
    }, "user message empty or too long"),
  savedProductIds: z.array(z.string().max(80)).max(100),
  spPlus: z.enum(["yes", "no", "unset"]),
});
