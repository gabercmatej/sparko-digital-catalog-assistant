/**
 * F2 (S7 final QA): a stated diet is a hard, deterministic, fail-closed filter on everything personalization
 * recommends: the rail on every surface and the chat hints. Asserted over the real dataset.
 *
 * What the data cannot classify (no ingredient lists): rennet in cheese, fining agents in wine / beer, milk or eggs
 * in bread and pastry, gelatine in sweets, traces. Those are excluded only where the kind or the wording says so
 * (fail closed for unknown kinds); see src/lib/personalization/diet.ts.
 */
import { describe, expect, it } from "vitest";
import { getProduct, products } from "@/lib/catalog";
import { getKnowledge, valueOf } from "@/lib/catalog/knowledge";
import { kindOf } from "@/lib/search/kinds";
import { fold } from "@/lib/search/normalize";
import { chatHintsFromProfile } from "@/lib/personalization/chatContext";
import { compatibleWithDiet, compatibleWithDiets, printedDietClaim } from "@/lib/personalization/diet";
import { applyEvent, applyStated } from "@/lib/personalization/learn";
import { rankRecommendations, type RecSurface } from "@/lib/personalization/rank";
import { DIETARY_OPTIONS, newProfile, type Profile, type ShoppingEvent } from "@/lib/personalization/schema";
import type { Product } from "@/lib/types";
import { at, chat, currentIn, RELEASE_NOW, save, view } from "./helpers/personalization";

const SURFACES: RecSurface[] = ["home", "collection", "discounts", "new_catalogs", "chat"];
const FLESH_CATEGORIES = ["meso", "perutnina", "mesni-izdelki", "ribe"];
const DAIRY_CATEGORIES = ["mlecni-izdelki", "sir", "jogurti"];
/** Test-side vocabulary, written independently of the classifier: any of these in the name / descriptor is meat or fish. */
const FLESH =
  /\b(meso|mesa|mesom|mesn\w*|piscan\w*|svinj\w*|gove\w*|telec\w*|telet\w*|puran\w*|jagnj\w*|salam\w*|prsut\w*|sunk\w*|slanin\w*|panceta|klobas\w*|hrenov\w*|krvavic\w*|pecenic\w*|cevap\w*|pleskavic\w*|zrez\w*|steak|biftek|rozbif|wagyu|bresaola|mortadel\w*|pastrama|losos\w*|tuna|tune|tuno|tunin\w*|sardel\w*|sardin\w*|skus\w*|bakala\w*|oslic\w*|postrv\w*|orad\w*|brancin\w*|okun\w*|kozic\w*|lignj\w*|hobotnic\w*|klapavic\w*|incun\w*|riba|ribe|ribj\w*|ribic\w*|kaviar|pagar|sarenk\w*|stegn\w*|krac\w*|file|morsk\w* sadez\w*)\b/;
/** Dairy, eggs, honey. */
const ANIMAL =
  /\b(mlek\w*|mlecn\w*|sir|sira|sirom|sirn\w*|smetan\w*|jogurt\w*|skut\w*|maslo|masla|maslen\w*|kefir\w*|skyr|jajc\w*|med|meda|medom|medeni\w*|medenj\w*|cokolad\w*|puding\w*|sladoled\w*|mozzarel\w*|mascarpon\w*|parmez\w*|ricott\w*|edam\w*|gavd\w*|brie|feta|majonez\w*)\b/;
/** Food and drink categories (non-food such as a "salamoreznica" slicer or a yogurt maker is out of scope of a diet). */
const FOOD_CATEGORIES = new Set([
  "sadje", "prigrizki", "pekovsko", "kruh", "meso", "kava", "zelenjava", "prilogi", "sladko", "perutnina", "mesni-izdelki", "ribe",
  "zamrznjeno", "osnovna-zivila", "namazi", "omake", "slascice", "kosilo", "sokovi", "pijace", "sir", "mlecni-izdelki", "sladkarije",
  "jogurti", "zacimbe", "zajtrk", "malica", "zita", "testenine", "vecerja", "otroska-hrana", "grickalke", "voda", "pivo",
  "alkoholne-pijace", "vino", "caj",
]);
const food = products.filter((p) => p.categories.some((c) => FOOD_CATEGORIES.has(c)));
const text = (p: Product) => fold(`${p.name} ${p.descriptor ?? ""}`);
const subTypeOf = (p: Product) => {
  const k = getKnowledge(p.id);
  return k ? valueOf(k.subType) : null;
};

describe("classifier over the real dataset", () => {
  it("every stated diet option has a rule (unknown ids never exclude)", () => {
    for (const d of DIETARY_OPTIONS) expect(products.some((p) => !compatibleWithDiet(p, d))).toBe(true);
    expect(products.every((p) => compatibleWithDiet(p, "ni-dieta"))).toBe(true);
  });

  it("vegetarian: 0 meat / fish products are compatible", () => {
    const leaked = food.filter(
      (p) =>
        compatibleWithDiet(p, "vegetarijansko") &&
        (p.categories.some((c) => FLESH_CATEGORIES.includes(c)) || FLESH.test(text(p)) || kindOf(subTypeOf(p) ?? "")?.group === "meat"),
    );
    expect(leaked.map((p) => p.name)).toEqual([]);
  });

  it("vegan: 0 meat / fish / dairy / egg / honey products are compatible (unless printed vegan)", () => {
    const printedVegan = (p: Product) => /\bvegan\w*/.test(text(p));
    const leaked = food.filter((p) => {
      if (!compatibleWithDiet(p, "vegansko") || printedVegan(p)) return false;
      const group = kindOf(subTypeOf(p) ?? "")?.group;
      return (
        p.categories.some((c) => FLESH_CATEGORIES.includes(c) || DAIRY_CATEGORIES.includes(c)) ||
        FLESH.test(text(p)) ||
        ANIMAL.test(text(p)) ||
        group === "meat" ||
        group === "dairy" ||
        subTypeOf(p) === "med"
      );
    });
    expect(leaked.map((p) => p.name)).toEqual([]);
  });

  it("gluten-free / lactose-free exclude the obvious carriers", () => {
    const gluten = /\b(kruh\w*|moka|moke|psenic\w*|pir\w*|testenin\w*|spaget\w*|pivo|piva|keks\w*|piskot\w*|pica|pizz\w*|torta|panetton\w*)\b/;
    const lactose = /\b(mlek\w*|mlecn\w*|sir|sira|sirom|smetan\w*|jogurt\w*|skut\w*|maslo|maslen\w*|torta|panetton\w*)\b/;
    const printed = (p: Product, re: RegExp) => re.test(text(p));
    expect(food.filter((p) => compatibleWithDiet(p, "brez-glutena") && !printed(p, /brez glutena/) && gluten.test(text(p))).map((p) => p.name)).toEqual([]);
    expect(
      food.filter((p) => compatibleWithDiet(p, "brez-laktoze") && !printed(p, /brez laktoze|vegan/) && (lactose.test(text(p)) || p.categories.some((c) => DAIRY_CATEGORIES.includes(c)))).map((p) => p.name),
    ).toEqual([]);
  });

  it("fails closed: edible products without a known kind are excluded for every diet; non-food stays", () => {
    const unknown = products.filter((p) => {
      const s = subTypeOf(p);
      return p.categories.includes("osnovna-zivila") && (!s || kindOf(s)?.lemma !== s);
    });
    expect(unknown.length).toBeGreaterThan(0);
    for (const d of DIETARY_OPTIONS) expect(unknown.filter((p) => compatibleWithDiet(p, d) && !/vegan|brez glutena|brez laktoze/.test(text(p)))).toEqual([]);
    const nonFood = products.filter((p) => p.categories.length > 0 && p.categories.every((c) => ["kozmetika", "cistila", "dom", "gospodinjstvo", "higiena"].includes(c)));
    for (const p of nonFood) expect(compatibleWithDiets(p, [...DIETARY_OPTIONS])).toBe(true);
  });

  it("the QA repro products are excluded for vegetarians and vegans", () => {
    const repro = products.filter((p) => /svinjski file|sesekljana pecenka|piscancje krace/.test(fold(p.name)));
    expect(repro.length).toBeGreaterThan(0);
    expect(getProduct("piscancje-krace-stegna-ik-p04-4926")).toBeTruthy();
    for (const p of [...repro, getProduct("piscancje-krace-stegna-ik-p04-4926")!]) {
      expect(compatibleWithDiet(p, "vegetarijansko")).toBe(false);
      expect(compatibleWithDiet(p, "vegansko")).toBe(false);
    }
  });

  it("each diet still leaves a usable pool of compatible food", () => {
    for (const d of DIETARY_OPTIONS) {
      const edible = products.filter((p) => compatibleWithDiet(p, d) && p.categories.some((c) => ["sadje", "zelenjava", "pijace", "kava", "kruh", "osnovna-zivila"].includes(c)));
      expect(edible.length, d).toBeGreaterThan(30);
    }
  });
});

/** A user who strongly likes meat (saves, views, chat requests, explicit like) and then states a diet. */
function meatLover(diets: (typeof DIETARY_OPTIONS)[number][]): Profile {
  const meat = [...currentIn("meso"), ...currentIn("perutnina"), ...currentIn("mesni-izdelki"), ...currentIn("ribe")];
  const p: Profile = { ...newProfile("diet", at(-10)), enabled: true };
  applyStated(p, { kind: "category", value: "meso", polarity: "like" }, at(-10));
  applyStated(p, { kind: "category", value: "perutnina", polarity: "like" }, at(-10));
  for (const d of diets) applyStated(p, { kind: "dietary", value: d, polarity: "like" }, at(-10));
  const events: [number, ShoppingEvent][] = meat.slice(0, 8).flatMap((m, i) => [[-i % 5, save(m.id)], [-i % 5, view(m.id)]] as [number, ShoppingEvent][]);
  events.push([-1, chat(["meso", "perutnina", "ribe"], meat.slice(0, 3).map((m) => m.id))]);
  for (const [d, e] of events) applyEvent(p, e, at(d));
  return p;
}

describe("rankRecommendations: the diet is a hard filter on every surface", () => {
  const meatIds = [...currentIn("meso"), ...currentIn("perutnina"), ...currentIn("ribe")].map((p) => p.id);

  for (const diet of DIETARY_OPTIONS) {
    it(`${diet}: every item on every surface is diet-compatible, even when meat is liked, saved and requested`, () => {
      const profile = meatLover([diet]);
      for (const surface of SURFACES) {
        for (const request of [undefined, { categories: ["meso", "perutnina"], productIds: meatIds.slice(0, 4) }]) {
          const recs = rankRecommendations(profile, { now: RELEASE_NOW, surface, limit: 12, request, savedProductIds: meatIds.slice(0, 6) });
          const bad = recs.filter((r) => !compatibleWithDiet(getProduct(r.productId)!, diet)).map((r) => r.productId);
          expect(bad, `${surface}`).toEqual([]);
        }
      }
    });
  }

  it("vegetarian / vegan: 0 meat or fish items on every surface; the QA repro product never appears", () => {
    for (const diets of [["vegetarijansko"], ["vegansko"], ["vegetarijansko", "brez-glutena"]] as (typeof DIETARY_OPTIONS)[number][][]) {
      const profile = meatLover(diets);
      for (const surface of SURFACES) {
        const recs = rankRecommendations(profile, { now: RELEASE_NOW, surface, limit: 12 });
        const meat = recs.map((r) => getProduct(r.productId)!).filter((p) => p.categories.some((c) => FLESH_CATEGORIES.includes(c)) || FLESH.test(text(p)));
        expect(meat.map((p) => p.name), `${diets.join("+")} ${surface}`).toEqual([]);
        expect(recs.some((r) => r.productId === "piscancje-krace-stegna-ik-p04-4926")).toBe(false);
        if (diets.includes("vegansko")) expect(recs.filter((r) => ANIMAL.test(text(getProduct(r.productId)!)) && !/vegan/.test(text(getProduct(r.productId)!)))).toEqual([]);
      }
      // The home rail still fills.
      expect(rankRecommendations(profile, { now: RELEASE_NOW, limit: 12 }).length).toBeGreaterThanOrEqual(6);
    }
  });

  it("is deterministic and leaves profiles without a diet unchanged", () => {
    const veg = meatLover(["vegetarijansko"]);
    expect(rankRecommendations(veg, { now: RELEASE_NOW, limit: 12 })).toEqual(rankRecommendations(meatLover(["vegetarijansko"]), { now: RELEASE_NOW, limit: 12 }));
    const plain = rankRecommendations(meatLover([]), { now: RELEASE_NOW, limit: 12 });
    expect(plain.some((r) => FLESH_CATEGORIES.includes(getProduct(r.productId)!.categories[0]))).toBe(true);
  });
});

describe("chat hints follow the diet", () => {
  it("a vegetarian who liked meat gets no meat category or meat-only brand hint; other hints stay", () => {
    const p = meatLover(["vegetarijansko"]);
    applyStated(p, { kind: "category", value: "kava", polarity: "like" }, at(-10));
    const hints = chatHintsFromProfile(p, RELEASE_NOW, null)!;
    expect(hints.dietary).toEqual(["vegetarijansko"]);
    const slugs = hints.categories.map((c) => c.slug);
    expect(slugs).toContain("kava");
    for (const c of FLESH_CATEGORIES) expect(slugs).not.toContain(c);
    const active = products.filter((x) => hints.brands.some((b) => b.name === x.brand));
    for (const b of hints.brands) expect(active.some((x) => x.brand === b.name && compatibleWithDiet(x, "vegetarijansko")), b.name).toBe(true);
  });

  it("without a diet the meat hints are kept (no behaviour change)", () => {
    const hints = chatHintsFromProfile(meatLover([]), RELEASE_NOW, null)!;
    expect(hints.categories.map((c) => c.slug)).toContain("meso");
  });
});

describe("S8 WP-A: vegan tightening and printed-only dietary reasons (live dataset)", () => {
  it("the QA R2 products are never compatible for vegans", () => {
    for (const id of ["instant-bela-kava-benquick-300g-p15-4926", "bozicni-kruh-z-brusnicami-340g-p11-spec2026", "proteinski-kruh-zito-350g-p08-4926", "testenine-pujsa-pepa-500g-p13-4926"]) {
      const p = getProduct(id);
      expect(p, id).toBeTruthy();
      expect(compatibleWithDiet(p!, "vegansko"), id).toBe(false);
    }
  });

  it("a dietary reason on any surface names a diet the user stated and is printed on the product", () => {
    const labels: Record<string, string> = { vegetarijansko: "vegetarijansko", vegansko: "vegansko", "brez laktoze": "brez-laktoze", "brez glutena": "brez-glutena" };
    for (const diets of [["vegansko"], ["vegansko", "vegetarijansko"], ["vegetarijansko", "brez-laktoze", "brez-glutena"]] as (typeof DIETARY_OPTIONS)[number][][]) {
      const profile = meatLover(diets);
      for (const surface of SURFACES) {
        for (const r of rankRecommendations(profile, { now: RELEASE_NOW, surface, limit: 12 })) {
          const m = /^Po tvoji nastavitvi: (vegetarijansko|vegansko|brez laktoze|brez glutena)\.$/.exec(r.reasonText);
          if (!m) continue;
          expect(diets).toContain(labels[m[1]]);
          expect(printedDietClaim(getProduct(r.productId)!, labels[m[1]]), `${r.productId}: ${r.reasonText}`).toBe(true);
        }
      }
    }
  });
});
