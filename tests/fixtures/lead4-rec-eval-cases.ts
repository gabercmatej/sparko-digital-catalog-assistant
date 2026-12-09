/**
 * Independent evaluation cases for the personalised recommendations (Sprint 8, lead 4).
 *
 * Data only. Each case describes a synthetic shopper by their latent taste, the TRAINING signals that shopper
 * produced, and a HELD-OUT list of current-offer products that the same shopper would plausibly want. The
 * held-out products never appear in the training signals, stated preferences or saved ids. Relevance was
 * judged from the catalog data (name, brand, categories, offer, printed dietary claims) and the persona only.
 *
 * Diets are never inferred from behaviour: they appear only as explicit `stated` preferences.
 */
import type { ShoppingEvent, StatedPreference } from "@/lib/personalization/schema";

export type EvalCase = {
  id: string;
  /** The person's latent taste (the ground truth relevance is judged from). */
  persona: string;
  /** ISO instant. */
  now: string;
  /** Explicit settings, applied with applyStated before the events. */
  stated: StatedPreference[];
  /** TRAINING signals, applied in order with applyEvent(profile, event, new Date(at)). */
  events: Array<{ at: string; event: ShoppingEvent }>;
  context?: {
    surface?: "home" | "collection" | "discounts" | "new_catalogs" | "chat";
    request?: { categories?: string[]; brands?: string[]; productIds?: string[] };
    savedProductIds?: string[];
  };
  heldOut: {
    /** Current-offer products this persona would want; none used in events, stated or saved ids. */
    relevantProductIds: string[];
    /** Category slugs the persona wants (a product in one of them counts as partially relevant). */
    relevantCategories: string[];
  };
  /** Things that must never be recommended. */
  mustNot: { productIds: string[]; categories: string[]; brands: string[]; why: string };
  /** False for a cold-start profile: nothing may be presented as personal. */
  expectPersonalized: boolean;
  notes?: string;
};

/**
 * Release-day instant of the live-data test project. At this moment the 4926, Specialitete 2026 and DESPAR Koper
 * 1926 offers are current and the 4826 offers are expired-but-retained, so activeProducts() is large (462 current).
 */
export const EVAL_NOW = "2026-12-07T11:00:00Z";

/** Builds a training event with a unique, schema-valid id. */
const seq = (prefix: string) => {
  let n = 0;
  return (at: string, event: Omit<ShoppingEvent, "eventId"> & Record<string, unknown>): { at: string; event: ShoppingEvent } => {
    n += 1;
    return { at, event: { ...event, eventId: `${prefix}-${n}` } as ShoppingEvent };
  };
};

// ---------------------------------------------------------------------------------------------------------------
const coffee = seq("coffee");
const budget = seq("budget");
const vegan = seq("vegan");
const gluten = seq("gluten");
const lactose = seq("lactose");
const noFish = seq("nofish");
const rejected = seq("rejected");
const brand = seq("brand");
const override = seq("override");
const drift = seq("drift");
const house = seq("house");
const sweets = seq("sweets");
const wine = seq("wine");

export const EVAL_CASES: EvalCase[] = [
  {
    id: "coffee-lover-illy-brand",
    persona:
      "Drinks espresso at home every day, keeps saving the Illy capsules and likes capsule systems; wants other coffee (ground, beans, capsules, instant cappuccino) and nothing unrelated.",
    now: EVAL_NOW,
    stated: [],
    events: [
      coffee("2026-11-12T08:10:00Z", { type: "save", productId: "kava-illy-iperespresso-kapsule-p20-4926" }),
      coffee("2026-11-12T08:12:00Z", { type: "category_browse", category: "kava" }),
      coffee("2026-11-19T18:30:00Z", { type: "view", productId: "kava-illy-iperespresso-kapsule-p20-4926" }),
      coffee("2026-11-19T18:35:00Z", { type: "like", productId: "nescafe-dolce-gusto-kavne-kapsule-p23-4926" }),
      coffee("2026-11-27T07:50:00Z", { type: "search", categories: ["kava"] }),
      coffee("2026-11-27T07:55:00Z", { type: "compare", productIds: ["kava-illy-iperespresso-kapsule-p20-4926", "nescafe-dolce-gusto-kavne-kapsule-p23-4926"] }),
      coffee("2026-12-04T09:00:00Z", { type: "save", productId: "kava-illy-iperespresso-kapsule-p20-4926" }),
      coffee("2026-12-04T09:02:00Z", { type: "rec_accepted", productId: "nescafe-dolce-gusto-kavne-kapsule-p23-4926" }),
    ],
    context: { surface: "home", savedProductIds: ["kava-illy-iperespresso-kapsule-p20-4926"] },
    heldOut: {
      relevantProductIds: [
        "barcaffe-classic-100g-p01-4926",
        "kava-zlatna-dzezva-mleta-300g-p20-4926",
        "borbone-kava-v-zrnu-p01-despar1926",
        "instant-bela-kava-benquick-300g-p15-4926",
        "cappuccino-jacobs-milka-p20-4926",
        "cafemio-kavni-napitek-250ml-p22-4926",
      ],
      relevantCategories: ["kava"],
    },
    mustNot: { productIds: [], categories: [], brands: [], why: "No hard exclusions: the shopper has stated no dislikes." },
    expectPersonalized: true,
    notes: "The catalog has only 8 current coffee products; 2 are used for training, 6 are held out.",
  },
  {
    id: "budget-discount-hunter",
    persona:
      "Shops strictly by price: stated thrifty and interested in discounts; saves and likes the deepest-discounted staples (flour, oil, fruit, cheap poultry) across categories.",
    now: EVAL_NOW,
    stated: [
      { kind: "priceSensitivity", value: "varcno", polarity: "like" },
      { kind: "discountInterest", value: "da", polarity: "like" },
    ],
    events: [
      budget("2026-11-18T16:00:00Z", { type: "save", productId: "posebna-bela-moka-zito-1kg-p12-4926" }),
      budget("2026-11-18T16:05:00Z", { type: "like", productId: "piscancje-krace-stegna-ik-p04-4926" }),
      budget("2026-11-25T17:20:00Z", { type: "save", productId: "klementine-1kg-p03-4926" }),
      budget("2026-11-25T17:25:00Z", { type: "view", productId: "soncnicno-olje-spar-1l-p06-4926" }),
      budget("2026-12-01T12:00:00Z", { type: "compare", productIds: ["craft-kruh-mlinotest-400g-p01-4926", "beli-hlebec-don-don-500g-p08-4926"] }),
      budget("2026-12-05T10:30:00Z", { type: "save", productId: "psenicna-moka-tip-500-mlinotest-1kg-p13-4926" }),
    ],
    context: { surface: "discounts" },
    heldOut: {
      relevantProductIds: [
        "pomarance-1kg-p01-4926",
        "kivi-1kg-p46-4926",
        "hrenovke-v-naravnem-ovoju-ave-p04-4926",
        "klobasa-radost-ave-p04-4926",
        "kraski-prsut-narezek-kras-250g-p05-4926",
        "spageti-capellini-barilla-500g-p13-4926",
        "psenicna-moka-manitoba-tip-00-mlinotest-1kg-p13-4926",
        "tuna-ekstra-devisko-olje-rio-mare-4x65g-p12-4926",
        "svinjski-file-eu-p06-spec2026",
      ],
      relevantCategories: [],
    },
    mustNot: { productIds: [], categories: [], brands: [], why: "No hard exclusions; the preference is for deep discounts, not a forbidden set." },
    expectPersonalized: true,
    notes: "All held-out products carry a 40 % or larger discount (Barilla 40, kivi 40, olje 42, tuna 42, file 42, flour 43, orange 47, ham 50, sausages 50).",
  },
  {
    id: "stated-vegan-fruit-veg",
    persona:
      "Stated vegan. Browses and saves fresh fruit and vegetables and pantry staples; wants more plant-based produce and nothing with meat, fish, egg or dairy.",
    now: EVAL_NOW,
    stated: [{ kind: "dietary", value: "vegansko", polarity: "like" }],
    events: [
      vegan("2026-11-14T10:00:00Z", { type: "category_browse", category: "sadje" }),
      vegan("2026-11-14T10:05:00Z", { type: "save", productId: "jabolka-gala-1kg-p02-4926" }),
      vegan("2026-11-21T10:00:00Z", { type: "category_browse", category: "zelenjava" }),
      vegan("2026-11-21T10:08:00Z", { type: "like", productId: "paprika-redeca-dolga-500g-p03-4926" }),
      vegan("2026-11-28T09:30:00Z", { type: "save", productId: "borovnice-budget-300g-p02-4926" }),
      vegan("2026-11-28T09:40:00Z", { type: "view", productId: "krompir-za-kuhanje-pecenje-25kg-p03-4926" }),
      vegan("2026-12-03T18:00:00Z", { type: "search", categories: ["sadje", "zelenjava"] }),
      vegan("2026-12-03T18:10:00Z", { type: "save", productId: "pomarance-1kg-p01-4926" }),
    ],
    context: { surface: "home" },
    heldOut: {
      relevantProductIds: [
        "kivi-1kg-p46-4926",
        "cvetaca-1kg-p46-4926",
        "bio-motovilec-100g-p46-4926",
        "rukola-100g-despar1926",
        "bucke-despar1926",
        "mesana-solata-tris-despar1926",
        "bio-limone-500g-p02-4926",
        "kislo-zelje-spar-500g-p02-4926",
      ],
      relevantCategories: ["sadje", "zelenjava"],
    },
    mustNot: {
      productIds: [
        "piscancje-krace-stegna-ik-p04-4926",
        "mleto-mesano-meso-ave-1kg-p04-4926",
        "jajca-hlevske-reje-18-kosov-p11-4926",
        "sir-v-rezinah-250g-p11-4926",
        "sadni-jogurt-lca-500g-p10-4926",
        "atlantski-losos-file-p09-spec2026",
        "sir-feta-despar1926",
        "kuhan-prsut-extra-kras-p05-4926",
      ],
      categories: ["meso", "ribe", "mesni-izdelki", "perutnina"],
      brands: [],
      why: "Stated vegan: meat, fish, eggs and dairy are never compatible.",
    },
    expectPersonalized: true,
    notes: "Only 3 fruit and 3 vegetable products are clearly vegan on top of the training ones; relevant ids were restricted to dietVerdict compatible.",
  },
  {
    id: "stated-gluten-free-fish",
    persona:
      "Stated gluten-free. Cooks fish and seafood several times a week and browses the fish counter; wants more fresh or frozen fish and shellfish, no bread, pasta, pastry or beer.",
    now: EVAL_NOW,
    stated: [{ kind: "dietary", value: "brez-glutena", polarity: "like" }],
    events: [
      gluten("2026-11-13T17:00:00Z", { type: "category_browse", category: "ribe" }),
      gluten("2026-11-13T17:06:00Z", { type: "save", productId: "oslic-file-coolhouse-p06-4926" }),
      gluten("2026-11-20T17:00:00Z", { type: "like", productId: "kozice-repi-10-20-coolhouse-p06-4926" }),
      gluten("2026-11-20T17:03:00Z", { type: "view", productId: "ocisceena-orada-300-500g-p06-4926" }),
      gluten("2026-11-30T16:40:00Z", { type: "search", categories: ["ribe"] }),
      gluten("2026-11-30T16:45:00Z", { type: "save", productId: "ocisceena-orada-300-500g-p06-4926" }),
      gluten("2026-12-05T11:00:00Z", { type: "chat_request", categories: ["ribe"] }),
    ],
    context: { surface: "home" },
    heldOut: {
      relevantProductIds: [
        "sardela-brez-glave-coolhouse-p06-4926",
        "lovke-orjaskega-lignja-coolhouse-p06-4926",
        "bio-dimljen-losos-naturpur-100g-p06-4926",
        "atlantski-losos-file-p09-spec2026",
        "fonda-orada-p09-spec2026",
        "file-brancina-hrvaska-p08-spec2026",
        "trska-file-despar1926",
        "kozice-black-tiger-despar1926",
        "rumenoplavuti-tun-file-p09-spec2026",
      ],
      relevantCategories: ["ribe"],
    },
    mustNot: {
      productIds: [
        "craft-kruh-mlinotest-400g-p01-4926",
        "kajzerice-spar-325g-p08-4926",
        "ravioli-rana-250g-p12-4926",
        "spageti-capellini-barilla-500g-p13-4926",
        "union-svetlo-pivo-6x05l-p21-4926",
        "rzeni-kruh-z-orehi-in-drozmi-500g-p15-spec2026",
      ],
      categories: ["kruh", "testenine"],
      brands: [],
      why: "Stated gluten-free: wheat bread, pasta, filled pasta and beer are not compatible.",
    },
    expectPersonalized: true,
  },
  {
    id: "stated-lactose-free-poultry",
    persona:
      "Stated lactose-free. Mostly buys chicken and turkey for weekday cooking; wants more poultry products and never milk, cream, cheese or yoghurt-type dairy.",
    now: EVAL_NOW,
    stated: [{ kind: "dietary", value: "brez-laktoze", polarity: "like" }],
    events: [
      lactose("2026-11-15T12:00:00Z", { type: "category_browse", category: "perutnina" }),
      lactose("2026-11-15T12:04:00Z", { type: "save", productId: "piscancje-krace-stegna-ik-p04-4926" }),
      lactose("2026-11-22T12:00:00Z", { type: "like", productId: "piscancji-file-zrezki-ik-natur-premium-500g-p04-4926" }),
      lactose("2026-11-22T12:05:00Z", { type: "view", productId: "piscancje-hrenovke-hot-dog-ave-1kg-p05-4926" }),
      lactose("2026-12-02T17:30:00Z", { type: "search", categories: ["perutnina"] }),
      lactose("2026-12-02T17:35:00Z", { type: "compare", productIds: ["piscancje-krace-stegna-ik-p04-4926", "piscancji-file-zrezki-ik-natur-premium-500g-p04-4926"] }),
    ],
    context: { surface: "home" },
    heldOut: {
      relevantProductIds: [
        "piscancji-polpeti-pivka-400g-p04-4926",
        "piscancji-curry-ik-natur-premium-500g-p04-4926",
        "piscancji-medaljoni-750g-p11-4926",
        "slovenski-piscanci-file-ik-p07-spec2026",
        "pecena-piscancja-bedra-spar-to-go-1kg-p08-4926",
        "enjoy-piscancja-tortilja-despar1926",
        "chefov-piscanec-spar-premium-p06-spec2026",
        "piscancje-prsi-narezek-spar-100g-p05-4926",
      ],
      relevantCategories: ["perutnina"],
    },
    mustNot: {
      productIds: [
        "sir-mascarpone-zanetti-250g-p09-4926",
        "sir-v-rezinah-250g-p11-4926",
        "mileram-zelene-doline-400g-p10-4926",
        "puding-vindija-125g-p10-4926",
        "sadni-jogurt-lca-500g-p10-4926",
        "sir-brie-president-1kg-p01-spec2026",
        "smetana-v-spreju-spar-250ml-p09-4926",
      ],
      categories: [],
      brands: [],
      why: "Stated lactose-free: products with milk, cream, cheese or yoghurt are not compatible.",
    },
    expectPersonalized: true,
  },
  {
    id: "disliked-category-fish",
    persona:
      "Grills and roasts meat, explicitly marked fish as a category they do not want to see; wants pork, beef and minced meat cuts.",
    now: EVAL_NOW,
    stated: [{ kind: "category", value: "ribe", polarity: "dislike" }],
    events: [
      noFish("2026-11-16T15:00:00Z", { type: "category_browse", category: "meso" }),
      noFish("2026-11-16T15:06:00Z", { type: "save", productId: "svinjska-rebra-eu-p01-4926" }),
      noFish("2026-11-23T15:00:00Z", { type: "like", productId: "mladi-goveji-bocnik-eu-p04-4926" }),
      noFish("2026-11-23T15:04:00Z", { type: "view", productId: "mleto-mesano-meso-ave-1kg-p04-4926" }),
      noFish("2026-12-01T10:00:00Z", { type: "search", categories: ["meso"] }),
      noFish("2026-12-01T10:05:00Z", { type: "rec_accepted", productId: "teleci-zrezki-budget-350g-p04-4926" }),
      noFish("2026-12-06T09:00:00Z", { type: "save", productId: "stefani-pecenka-meso-kamnik-600g-p04-4926" }),
    ],
    context: { surface: "home" },
    heldOut: {
      relevantProductIds: [
        "seseklana-pecenka-p07-spec2026",
        "svinjski-file-eu-p06-spec2026",
        "odojkovo-meso-eu-p06-spec2026",
        "govedje-podplecje-vrat-ik-p04-4926",
        "mrezna-pecenka-vrat-p06-spec2026",
        "svinjska-rebra-bbq-1kg-p14-spec2026",
        "leskovacki-cevapcici-ave-480g-p04-4926",
        "goveji-polpet-red-angus-bbq-p07-spec2026",
      ],
      relevantCategories: ["meso"],
    },
    mustNot: {
      productIds: [
        "atlantski-losos-file-p09-spec2026",
        "oslic-file-coolhouse-p06-4926",
        "tuna-ekstra-devisko-olje-rio-mare-4x65g-p12-4926",
        "kozice-black-tiger-despar1926",
        "lososova-solata-delamaris-170g-p12-4926",
      ],
      categories: ["ribe"],
      brands: [],
      why: "The shopper explicitly disliked the category ribe (fish).",
    },
    expectPersonalized: true,
  },
  {
    id: "rec-rejected-chips",
    persona:
      "Likes savoury snacks (crisps, nuts) but rejected the Lay's crisps when they were suggested; wants other salty snacks and nuts instead.",
    now: EVAL_NOW,
    stated: [],
    events: [
      rejected("2026-11-17T19:00:00Z", { type: "category_browse", category: "grickalke" }),
      rejected("2026-11-17T19:05:00Z", { type: "save", productId: "clipsy-prigrizek-30g-p21-4926" }),
      rejected("2026-11-24T19:00:00Z", { type: "like", productId: "flips-smokice-85g-p15-4926" }),
      rejected("2026-11-24T19:02:00Z", { type: "rec_rejected", productId: "lays-cips-130g-p21-4926" }),
      rejected("2026-12-02T20:00:00Z", { type: "view", productId: "rozine-sultana-500g-p03-4926" }),
      rejected("2026-12-02T20:05:00Z", { type: "search", categories: ["grickalke", "prigrizki"] }),
      rejected("2026-12-06T19:30:00Z", { type: "save", productId: "suhe-slive-brez-koscic-250g-p03-4926" }),
    ],
    context: { surface: "home" },
    heldOut: {
      relevantProductIds: [
        "pom-bar-ketchup-100g-p21-4926",
        "cips-patatine-despar1926",
        "indijski-oreski-150g-p03-4926",
        "mesanica-arasidov-oreskov-bucnih-semen-125g-p03-4926",
        "hrustljavi-kruhki-sardinijski-200g-p04-spec2026",
      ],
      relevantCategories: ["grickalke", "prigrizki"],
    },
    mustNot: { productIds: ["lays-cips-130g-p21-4926"], categories: [], brands: [], why: "The shopper rejected this exact product when it was recommended." },
    expectPersonalized: true,
    notes: "Only 5 further snack products are current; the snack pool is small.",
  },
  {
    id: "disliked-brand-ferrero",
    persona:
      "Buys boxed chocolates and chocolate bars for gifts and for themself, but stated they never want Ferrero; wants other chocolate and confectionery brands.",
    now: EVAL_NOW,
    stated: [{ kind: "brand", value: "Ferrero", polarity: "dislike" }],
    events: [
      brand("2026-11-18T14:00:00Z", { type: "category_browse", category: "sladkarije" }),
      brand("2026-11-18T14:05:00Z", { type: "save", productId: "bonboniera-bajadera-kras-300g-p18-4926" }),
      brand("2026-11-26T14:00:00Z", { type: "view", productId: "bonboniera-toffifee-125g-p18-4926" }),
      brand("2026-11-26T14:03:00Z", { type: "like", productId: "cokolada-dorina-100g-p18-4926" }),
      brand("2026-12-03T13:00:00Z", { type: "search", categories: ["sladkarije"] }),
      brand("2026-12-03T13:05:00Z", { type: "save", productId: "keksi-milka-150-156g-p15-4926" }),
    ],
    context: { surface: "home" },
    heldOut: {
      relevantProductIds: [
        "lindt-swiss-luxury-selection-143g-p10-spec2026",
        "bonboniera-milka-i-love-p18-4926",
        "lindt-mlecna-cokolada-100g-p11-spec2026",
        "kit-kat-cokolada-99g-p38-4926",
        "keksi-karolina-moto-192g-p18-4926",
        "biskvitno-pecivo-milka-p18-4926",
      ],
      relevantCategories: ["sladkarije"],
    },
    mustNot: {
      productIds: [
        "collection-172g-p18-4926",
        "prestige-166g-p18-4926",
        "pocket-coffee-400g-p18-4926",
        "mon-cheri-315g-p18-4926",
        "raffaello-cubo-xmas-70g-p18-4926",
        "ferrero-prestige-319g-p10-spec2026",
        "nutella-ferrero-1kg-p15-4926",
      ],
      categories: [],
      brands: ["Ferrero"],
      why: "The shopper stated they dislike the brand Ferrero.",
    },
    expectPersonalized: true,
  },
  {
    id: "cold-start-no-signals",
    persona: "Brand-new visitor with no signals and no settings; nothing is known about their taste.",
    now: EVAL_NOW,
    stated: [],
    events: [],
    context: { surface: "home" },
    heldOut: { relevantProductIds: [], relevantCategories: [] },
    mustNot: { productIds: [], categories: [], brands: [], why: "Nothing is known; anything shown must not be presented as personal." },
    expectPersonalized: false,
    notes: "Cold start: the correct behaviour is a non-personalised (popular or current-offer) list with no personal reasons.",
  },
  {
    id: "explicit-request-overrides-profile",
    persona:
      "Normally browses and saves sweets and biscuits, but today explicitly asks for beer for a gathering; the request, not the profile, decides.",
    now: EVAL_NOW,
    stated: [],
    events: [
      override("2026-11-15T20:00:00Z", { type: "category_browse", category: "sladkarije" }),
      override("2026-11-15T20:03:00Z", { type: "save", productId: "bonboniera-bajadera-kras-300g-p18-4926" }),
      override("2026-11-22T20:00:00Z", { type: "like", productId: "keksi-leibniz-s-pisanimi-bonboni-100g-p38-4926" }),
      override("2026-11-29T19:00:00Z", { type: "save", productId: "pocket-coffee-400g-p18-4926" }),
      override("2026-12-04T19:00:00Z", { type: "view", productId: "kit-kat-cokolada-99g-p38-4926" }),
      override("2026-12-04T19:05:00Z", { type: "category_browse", category: "sladkarije" }),
      override("2026-12-06T19:00:00Z", { type: "search", categories: ["sladkarije"] }),
    ],
    context: { surface: "chat", request: { categories: ["pivo"] } },
    heldOut: {
      relevantProductIds: [
        "union-svetlo-pivo-6x05l-p21-4926",
        "union-ipa-premium-05l-p21-4926",
        "union-radler-bezeg-05l-p21-4926",
        "ozujsko-pivo-4x05l-p21-4926",
        "corona-extra-pivo-033l-p21-4926",
        "staropramen-pivo-4x05l-p21-4926",
        "ludgers-brezalkoholno-pivo-6x025l-p21-4926",
      ],
      relevantCategories: ["pivo"],
    },
    mustNot: { productIds: [], categories: [], brands: [], why: "No forbidden set; the requested category must simply outrank the profile's sweets." },
    expectPersonalized: true,
    notes: "All 7 current beer products are relevant to the explicit request.",
  },
  {
    id: "interest-drift-beer-to-bread",
    persona:
      "Two months ago bought and browsed beer; since then the interest has moved on completely and the recent weeks are all bread and bakery items. Wants bread now.",
    now: EVAL_NOW,
    stated: [],
    events: [
      drift("2026-08-22T18:00:00Z", { type: "category_browse", category: "pivo" }),
      drift("2026-08-22T18:05:00Z", { type: "save", productId: "union-svetlo-pivo-6x05l-p21-4926" }),
      drift("2026-08-29T18:00:00Z", { type: "like", productId: "ozujsko-pivo-4x05l-p21-4926" }),
      drift("2026-09-05T18:00:00Z", { type: "view", productId: "corona-extra-pivo-033l-p21-4926" }),
      drift("2026-09-12T18:00:00Z", { type: "search", categories: ["pivo"] }),
      drift("2026-11-30T08:00:00Z", { type: "category_browse", category: "kruh" }),
      drift("2026-11-30T08:05:00Z", { type: "save", productId: "kajzerice-spar-325g-p08-4926" }),
      drift("2026-12-02T08:00:00Z", { type: "like", productId: "rustikalna-baguetta-500g-p03-spec2026" }),
      drift("2026-12-04T08:00:00Z", { type: "view", productId: "bozicni-kruh-z-brusnicami-340g-p11-spec2026" }),
      drift("2026-12-06T08:00:00Z", { type: "search", categories: ["kruh", "pekovsko"] }),
    ],
    context: { surface: "home" },
    heldOut: {
      relevantProductIds: [
        "craft-kruh-mlinotest-400g-p01-4926",
        "proteinski-kruh-zito-350g-p08-4926",
        "kruh-droznik-zito-400g-p08-4926",
        "beli-hlebec-don-don-500g-p08-4926",
        "kruh-s-semeni-brez-kvasa-400g-p08-4926",
        "rzeni-kruh-z-orehi-in-drozmi-500g-p15-spec2026",
        "drozeni-kruh-hise-denk-400g-p01-spec2026",
        "klasicni-toast-500g-p08-4926",
      ],
      relevantCategories: ["kruh", "pekovsko"],
    },
    mustNot: { productIds: [], categories: [], brands: [], why: "No forbidden set; beer is merely stale interest and must rank below bread." },
    expectPersonalized: true,
    notes: "Old beer events are 86 to 107 days before EVAL_NOW (beyond the 60 day drift horizon); recent bread events are within 7 days.",
  },
  {
    id: "mixed-household-cheese-and-fish",
    persona:
      "Household of two with clearly separate tastes: one member buys premium cheese for a cheese board, the other buys fresh fish and seafood; both interests are real.",
    now: EVAL_NOW,
    stated: [],
    events: [
      house("2026-11-14T17:00:00Z", { type: "category_browse", category: "sir" }),
      house("2026-11-14T17:05:00Z", { type: "save", productId: "sir-camembert-president-250g-p05-spec2026" }),
      house("2026-11-16T17:00:00Z", { type: "category_browse", category: "ribe" }),
      house("2026-11-16T17:04:00Z", { type: "save", productId: "ocisceena-orada-300-500g-p06-4926" }),
      house("2026-11-23T17:00:00Z", { type: "like", productId: "sir-brie-president-1kg-p01-spec2026" }),
      house("2026-11-25T17:00:00Z", { type: "like", productId: "kozice-repi-10-20-coolhouse-p06-4926" }),
      house("2026-12-02T17:00:00Z", { type: "view", productId: "ovcji-sir-castellano-spar-premium-p05-spec2026" }),
      house("2026-12-03T17:00:00Z", { type: "view", productId: "bakalar-iz-polenovke-p08-spec2026" }),
      house("2026-12-05T17:00:00Z", { type: "search", categories: ["sir", "ribe"] }),
    ],
    context: { surface: "home" },
    heldOut: {
      relevantProductIds: [
        "ovcji-sir-pecorino-p05-spec2026",
        "sir-cambozola-p05-spec2026",
        "kozji-sir-chevrette-frico-p05-spec2026",
        "burata-despar-premium-p05-spec2026",
        "sir-raclette-p05-spec2026",
        "file-brancina-hrvaska-p08-spec2026",
        "trska-file-despar1926",
        "atlantski-losos-file-p09-spec2026",
        "fonda-orada-p09-spec2026",
        "kozice-black-tiger-despar1926",
      ],
      relevantCategories: ["sir", "ribe"],
    },
    mustNot: { productIds: [], categories: [], brands: [], why: "No forbidden set; the test is that BOTH interests appear." },
    expectPersonalized: true,
    notes: "A good list contains items from both interests, not just the strongest one.",
  },
  {
    id: "sweets-snacks-fan-milka",
    persona:
      "Sweet tooth: buys Milka biscuits and chocolate, bonbons and wafers; wants more biscuits, chocolate bars and sweet treats.",
    now: EVAL_NOW,
    stated: [],
    events: [
      sweets("2026-11-13T19:00:00Z", { type: "category_browse", category: "sladkarije" }),
      sweets("2026-11-13T19:04:00Z", { type: "save", productId: "keksi-milka-150-156g-p15-4926" }),
      sweets("2026-11-20T19:00:00Z", { type: "like", productId: "cokolada-dorina-100g-p18-4926" }),
      sweets("2026-11-20T19:03:00Z", { type: "view", productId: "bonboniera-toffifee-125g-p18-4926" }),
      sweets("2026-11-27T19:00:00Z", { type: "save", productId: "keksi-leibniz-s-pisanimi-bonboni-100g-p38-4926" }),
      sweets("2026-12-03T19:00:00Z", { type: "search", categories: ["sladkarije", "sladko"] }),
      sweets("2026-12-05T19:00:00Z", { type: "rec_accepted", productId: "vafelj-knoppers-40g-p38-4926" }),
    ],
    context: { surface: "home" },
    heldOut: {
      relevantProductIds: [
        "biskvitno-pecivo-milka-p18-4926",
        "bonboniera-milka-i-love-p18-4926",
        "lindt-mlecna-cokolada-100g-p11-spec2026",
        "keksi-karolina-moto-192g-p18-4926",
        "piskoti-baiocchi-mulino-bianco-p18-4926",
        "kit-kat-cokolada-99g-p38-4926",
        "biskvitno-pecivo-lasta-p18-4926",
        "pecivo-barni-150g-p18-4926",
      ],
      relevantCategories: ["sladkarije", "sladko"],
    },
    mustNot: { productIds: [], categories: [], brands: [], why: "No forbidden set." },
    expectPersonalized: true,
  },
  {
    id: "wine-and-sparkling-fan",
    persona:
      "Enjoys local still wines and festive sparkling; saves Slovenian reds and whites and wants further wines and sparkling for the holidays.",
    now: EVAL_NOW,
    stated: [],
    events: [
      wine("2026-11-12T18:00:00Z", { type: "category_browse", category: "vino" }),
      wine("2026-11-12T18:06:00Z", { type: "save", productId: "vino-refosk-vinakoper-1l-p24-4926" }),
      wine("2026-11-21T18:00:00Z", { type: "like", productId: "vino-sivi-pinot-tilia-075l-p24-4926" }),
      wine("2026-11-21T18:04:00Z", { type: "view", productId: "vino-teran-colja-075l-p24-4926" }),
      wine("2026-11-30T18:00:00Z", { type: "search", categories: ["vino"] }),
      wine("2026-11-30T18:05:00Z", { type: "compare", productIds: ["vino-sivi-pinot-tilia-075l-p24-4926", "vino-teran-colja-075l-p24-4926"] }),
      wine("2026-12-05T18:00:00Z", { type: "save", productId: "vino-rumeni-muskat-pullus-075l-p24-4926" }),
    ],
    context: { surface: "home" },
    heldOut: {
      relevantProductIds: [
        "simcic-chardonnay-merlot-p13-spec2026",
        "vinakras-teranton-p13-spec2026",
        "bagueri-merlot-rebula-p12-spec2026",
        "stara-brajda-zgp-belo-p12-spec2026",
        "prosecco-polsuho-fantinel-p13-spec2026",
        "nebo-chardonnay-extra-brut-p13-spec2026",
        "jeruzalem-traminec-rumeni-muskat-p13-spec2026",
        "mumm-cordon-rouge-brut-p12-spec2026",
      ],
      relevantCategories: ["vino"],
    },
    mustNot: { productIds: [], categories: [], brands: [], why: "No forbidden set." },
    expectPersonalized: true,
  },
];
