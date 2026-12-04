// Round-2 offline probe suite (product intelligence): category intent, slang/dialect, household words, honest
// relaxation in find_alternatives, unit price, discount spread / archive / upcoming, and meal baskets.
// Deterministic: no network, no LLM. Probes are written from the catalog data in realistic shopper wording; they are
// not copied from any eval set. Prints a per-class table and writes JSON to os.tmpdir()/sparko-probes-r2.json.
import { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ToolContext } from "@/lib/assistant/v2/contracts";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import { getKnowledge, valueOf } from "@/lib/catalog/knowledge";
import { getCatalogRepository } from "@/lib/catalog/repository";
import type { Product } from "@/lib/types";

/** Minimum passes per class. Raised to the measured value after each improvement; never loosened silently. */
const FLOORS: Record<string, number> = { intent: 9, slang: 13, household: 5, relax: 5, unit: 4, discount: 3, basket: 16 };

const A = "2026-10-29";
const repo = getCatalogRepository();
const tools = createCatalogTools(repo);
const tool = (name: string) => tools.find((t) => t.name === name)!;
const ctx = (asOf: string): ToolContext => ({ userId: "u", conversationId: "c", turnId: "t", asOf, spPlus: false, savedProductIds: [] });

const fold = (s: string) =>
  s.toLowerCase().replace(/[čć]/g, "c").replace(/š/g, "s").replace(/ž/g, "z").normalize("NFD").replace(/[̀-ͯ]/g, "");
const nm = (p: Product) => fold(p.name);
const cat = (...c: string[]) => (p: Product) => p.categories.some((x) => c.includes(x));
const nameRe = (re: RegExp) => (p: Product) => re.test(nm(p));
const and = (...f: Array<(p: Product) => boolean>) => (p: Product) => f.every((g) => g(p));
const not = (f: (p: Product) => boolean) => (p: Product) => !f(p);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
type Outcome = { cls: string; id: string; pass: boolean; detail: string };

async function call(name: string, raw: Record<string, unknown>, asOf = A) {
  const t = tool(name);
  const parsed = t.parse(raw);
  if (!parsed.ok) throw new Error(`${name}: invalid input ${parsed.message}`);
  // run() parses the raw model input itself (zod transforms are not idempotent, e.g. scope "auto").
  return t.run(raw, ctx(asOf));
}

async function searchTop(query: string, asOf = A, extra: Record<string, unknown> = {}) {
  const res = await call("search_products", { query, max_price_cents: null, diet: null, exclude_terms: null, banner: null, include_expired: false, limit: 10, offset: 0, ...extra }, asOf);
  const results: Array<{ product_id: string; name: string; offer?: Any }> = res.ok ? ((res.data as Any).results ?? []) : [];
  return { res, results, products: results.map((r) => repo.getProduct(r.product_id)).filter((p): p is Product => !!p) };
}

// ---------- search probes (intent / slang / household) ----------
type SearchProbe = {
  cls: "intent" | "slang" | "household";
  id: string;
  query: string;
  relevant: (p: Product) => boolean;
  /** None of the top 5 may satisfy this. */
  forbidden?: (p: Product) => boolean;
  /** This id must be in the top 3. */
  mustTop3?: string;
  /** The catalog has nothing relevant: pass = no result, or only relevant ones (never a made-up substitute). */
  honestEmpty?: boolean;
};

const SWEET = cat("sladko", "sladkarije", "slascice");
const SAVORY = cat("grickalke", "prigrizki");
const DOG = and(cat("hisni-ljubljencki"), nameRe(/\bpse\b|\bpsa\b|\bpes\b|pasj/));
const CAT = and(cat("hisni-ljubljencki"), nameRe(/mac(k|j)|whiskas|felix/));

const SEARCH: SearchProbe[] = [
  // Category intent: an adjective/occasion phrase names a category, not a word stem in product names.
  { cls: "intent", id: "sladkega", query: "kaj imate sladkega", relevant: SWEET, forbidden: nameRe(/smetan|sladkor|vino|paprik/) },
  { cls: "intent", id: "nekaj-sladkega-kava", query: "nekaj sladkega za h kavi", relevant: SWEET, forbidden: nameRe(/smetan|sladkor/) },
  { cls: "intent", id: "sladkarije", query: "sladkarije", relevant: SWEET },
  { cls: "intent", id: "slanega", query: "nekaj slanega za na zabavo", relevant: SAVORY, forbidden: nameRe(/\bsol\b|slanin/) },
  { cls: "intent", id: "pod-zob", query: "kaj za pod zob", relevant: cat("grickalke", "prigrizki", "sladkarije"), forbidden: nameRe(/zobn|scetk/) },
  { cls: "intent", id: "zajtrk", query: "kaj za zajtrk", relevant: cat("zajtrk", "namazi", "jogurti", "kruh", "pekovsko", "zita", "mlecni-izdelki") },
  { cls: "intent", id: "zar", query: "kaj za žar", relevant: cat("meso", "perutnina", "mesni-izdelki"), forbidden: cat("hisni-ljubljencki") },
  { cls: "intent", id: "otroke", query: "nekaj za otroke", relevant: cat("otroci", "otroska-hrana", "sladkarije", "jogurti") },
  { cls: "intent", id: "pijace", query: "pijače", relevant: cat("pijace", "sokovi", "voda", "pivo", "vino", "alkoholne-pijace", "kava", "caj") },
  { cls: "intent", id: "cistila", query: "čistila", relevant: cat("cistila") },
  // Slang / dialect / diminutives; "kej", "neki", "mal", "tud" are fillers.
  { cls: "slang", id: "cuka", query: "kej za cuka, hrano", relevant: DOG },
  { cls: "slang", id: "kuzek", query: "hrana za kužka", relevant: DOG },
  { cls: "slang", id: "pesjan", query: "briketi za pesjana", relevant: DOG },
  { cls: "slang", id: "muca", query: "neki za muco", relevant: CAT },
  { cls: "slang", id: "mackon", query: "hrana za mačkona", relevant: CAT },
  { cls: "slang", id: "pivce", query: "mal pivca", relevant: cat("pivo") },
  { cls: "slang", id: "sokec", query: "en sokec", relevant: cat("sokovi") },
  { cls: "slang", id: "kofe", query: "kofe", relevant: cat("kava") },
  { cls: "slang", id: "cips", query: "tud čips", relevant: nameRe(/cips/) },
  { cls: "slang", id: "sunkica", query: "šunkica", relevant: nameRe(/sunk/) },
  { cls: "slang", id: "salama", query: "salama", relevant: nameRe(/salam/) },
  { cls: "slang", id: "pasta", query: "pašta", relevant: cat("testenine"), forbidden: nameRe(/zobn/) },
  { cls: "slang", id: "jajcka", query: "jajčka", relevant: nameRe(/\bjajca\b/) },
  { cls: "slang", id: "paradajz", query: "paradajz", relevant: nameRe(/paradiz|paradajz/), honestEmpty: true },
  // Household words.
  { cls: "household", id: "krpe", query: "krpe za čiščenje", relevant: nameRe(/krp|cunj/), mustTop3: "vileda-krpa-actifibre-4426" },
  { cls: "household", id: "cunje", query: "cunje za brisanje", relevant: nameRe(/krp|cunj/) },
  { cls: "household", id: "prasek", query: "pralni prašek", relevant: nameRe(/pranje perila|pralni prasek|detergent|kapsule za pranje/), forbidden: nameRe(/pralni stroj|stroj/) },
  { cls: "household", id: "zmehcalec", query: "zmehčalec", relevant: nameRe(/mehcalec/) },
  { cls: "household", id: "wc-papir", query: "WC papir", relevant: nameRe(/toaletni papir/) },
  { cls: "household", id: "toaletc", query: "toaletc", relevant: nameRe(/toaletni papir/) },
];

async function runSearch(p: SearchProbe): Promise<Outcome & { top: string[] }> {
  const { products } = await searchTop(p.query);
  const top5 = products.slice(0, 5);
  const relTotal = repo.activeOffers(A).filter((v) => p.relevant(v.product)).length;
  const hits = top5.filter(p.relevant).length;
  const forb = p.forbidden ? top5.filter(p.forbidden).map((x) => x.id) : [];
  let pass: boolean;
  let detail: string;
  if (p.honestEmpty && relTotal === 0) {
    pass = products.every(p.relevant);
    detail = `honest-empty: ${products.length} results`;
  } else {
    const need = Math.min(3, relTotal);
    pass = hits >= need && forb.length === 0 && (!p.mustTop3 || products.slice(0, 3).some((x) => x.id === p.mustTop3));
    detail = `hits@5=${hits}/${need} rel=${relTotal}${forb.length ? ` forbidden=${forb.join(",")}` : ""}${p.mustTop3 ? ` must=${products.slice(0, 3).some((x) => x.id === p.mustTop3)}` : ""}`;
  }
  return { cls: p.cls, id: p.id, pass, detail, top: products.slice(0, 5).map((x) => x.name) };
}

// ---------- relaxation probes (find_alternatives cheaper) ----------
type RelaxProbe = { id: string; product: string; check: (rows: Any[], data: Any) => [boolean, string] };
const ids = (rows: Any[]) => rows.map((r) => r.product_id as string);
const RELAX: RelaxProbe[] = [
  {
    id: "kava-zrna",
    product: "segafredo-kava-v-zrnu-1kg-4426",
    check: (rows) => {
      const has = ids(rows).some((i) => i === "nescafe-classic-instant-kava-200g-4426" || i === "barcaffe-classic-mleta-kava-xxl-4426");
      const drinkFirst = rows[0]?.product_id === "kava-starbucks-220ml-4426";
      const unlabelled = rows.filter((r) => r.product_id === "kava-starbucks-220ml-4426" && !(r.relaxed ?? []).includes("form")).length;
      return [has && !drinkFirst && unlabelled === 0, `cheaperCoffee=${has} drinkFirst=${drinkFirst} unlabelledOtherForm=${unlabelled} top=${ids(rows).slice(0, 3).join(",")}`];
    },
  },
  {
    id: "heineken-no-alcfree",
    product: "heineken-svetlo-pivo-05l-4426",
    check: (rows) => {
      const bad = rows.filter((r) => /brezalkohol|0 %|0,0/.test(fold(r.name)));
      return [bad.length === 0, `alcoholFree=${bad.map((r) => r.product_id).join(",") || "none"} n=${rows.length}`];
    },
  },
  {
    id: "cola-no-zero",
    product: "coca-cola-original-2x15l-4426",
    check: (rows) => {
      const bad = rows.filter((r) => /zero|light|brez sladkorja/.test(fold(r.name)));
      return [bad.length === 0, `zeroLight=${bad.map((r) => r.product_id).join(",") || "none"} n=${rows.length}`];
    },
  },
  {
    id: "perilo-same-kind",
    product: "weisser-riese-pranje-perila-gel-225l-4426",
    check: (rows) => {
      const bad = rows.filter((r) => /mehcalec|madez/.test(fold(r.name)));
      return [rows.length > 0 && bad.length === 0, `n=${rows.length} otherKind=${bad.map((r) => r.product_id).join(",") || "none"}`];
    },
  },
  {
    id: "relaxed-labelled",
    product: "segafredo-kava-v-zrnu-1kg-4426",
    check: (rows) => {
      // Every row whose form differs from the reference (beans) must say so: relaxed ["form"] + a form difference.
      const ref = getKnowledge("segafredo-kava-v-zrnu-1kg-4426");
      const refUnit = ref && valueOf(ref.pack)?.unit;
      const other = rows.filter((r) => {
        const k = getKnowledge(r.product_id);
        return !/zrn/.test(fold(r.name)) || (k && valueOf(k.pack)?.unit !== refUnit);
      });
      const unl = other.filter((r) => !(r.relaxed ?? []).includes("form") || !(r.differences ?? []).some((d: Any) => d.attribute === "form"));
      return [rows.length > 0 && unl.length === 0, `otherForm=${other.length} unlabelled=${unl.length}`];
    },
  },
];

async function runRelax(p: RelaxProbe): Promise<Outcome> {
  const res = await call("find_alternatives", { product_id: p.product, mode: "cheaper", banner: null, limit: 5 });
  const rows: Any[] = res.ok ? (res.data as Any).results : [];
  const [pass, detail] = p.check(rows, res.ok ? res.data : null);
  return { cls: "relax", id: p.id, pass, detail };
}

// ---------- unit price probes ----------
async function runUnit(): Promise<Outcome[]> {
  const out: Outcome[] = [];
  const res = await call("get_active_offers", { category: null, banner: null, sort: null, include_restricted: true, limit: 30, offset: 0 });
  void res;
  // Coverage over every current offer: a printed/computed unit price, or a derived per-piece price.
  const { offerDto } = await import("@/lib/assistant/v2/tools/common");
  let withUnit = 0;
  let derived = 0;
  const views = repo.activeOffers(A);
  let eggs: Any = null;
  let range: Any = null;
  for (const v of views) {
    const dto: Any = await offerDto(repo, v);
    if (dto.unit_price) withUnit++;
    else if (dto.derived_unit_price) derived++;
    if (v.product.id === "jajca-izpod-kamniskih-planin-jata-emona-18-4426") eggs = dto;
    if (v.product.id.startsWith("domacica")) range = dto;
  }
  const cov = (withUnit + derived) / views.length;
  out.push({ cls: "unit", id: "coverage", pass: cov >= 0.85, detail: `unit=${withUnit} derived=${derived} of ${views.length} (${(cov * 100).toFixed(1)} %)` });
  const d = eggs?.derived_unit_price;
  out.push({ cls: "unit", id: "eggs-per-kos", pass: !!d && d.per === "kos" && d.basis === "derived" && d.count === 18, detail: JSON.stringify(d ?? null) });
  out.push({ cls: "unit", id: "range-not-derived", pass: !range || (!range.unit_price && !range.derived_unit_price) || range.unit_price?.basis === "printed", detail: JSON.stringify(range ? { u: range.unit_price, d: range.derived_unit_price } : null) });
  // Sort by unit price within a type: "mleko" sorted by unit_price is ascending on the comparable basis.
  const { results } = await searchTop("jogurt", A, { sort: "unit_price" });
  const prices = results.map((r) => r.offer?.unit_price?.cents ?? r.offer?.derived_unit_price?.cents ?? null);
  const known = prices.filter((x): x is number => x !== null);
  const asc = known.every((x, i) => i === 0 || known[i - 1] <= x) && prices.findIndex((x) => x === null) === -1 ? true : known.every((x, i) => i === 0 || known[i - 1] <= x) && prices.slice(prices.findIndex((x) => x === null)).every((x) => x === null);
  out.push({ cls: "unit", id: "sort-unit-jogurt", pass: results.length > 0 && asc, detail: prices.join(",") });
  return out;
}

// ---------- discount / archive / upcoming probes ----------
async function runDiscount(): Promise<Outcome[]> {
  const out: Outcome[] = [];
  const res = await call("get_active_offers", { category: null, banner: null, sort: "discount", include_restricted: true, limit: 10, offset: 0 });
  const rows: Any[] = res.ok ? (res.data as Any).results : [];
  const primary = (id: string) => {
    const k = getKnowledge(id);
    return (k && valueOf(k.department)) ?? "other";
  };
  const depts = new Set(rows.map((r) => primary(r.product_id)));
  const cats = new Set(rows.map((r) => (getKnowledge(r.product_id) && valueOf(getKnowledge(r.product_id)!.category)) ?? "?"));
  const pct = rows.map((r) => r.offer.discount_percent ?? 0);
  out.push({ cls: "discount", id: "spread", pass: depts.size >= 3 && cats.size >= 6 && rows.length === 10, detail: `departments=${depts.size} categories=${cats.size} pct=${pct.join(",")}` });

  const arch = await call("get_active_offers", { category: null, banner: null, sort: "discount", include_restricted: true, limit: 10, offset: 0 }, "2026-12-03");
  const ar: Any[] = arch.ok ? (arch.data as Any).results : [];
  const marked = ar.length > 0 && ar.every((r) => r.offer.status === "expired" && r.archived === true);
  out.push({ cls: "discount", id: "archive-marked", pass: marked && (arch as Any).data?.reason === "no_current_catalog", detail: `n=${ar.length} reason=${(arch as Any).data?.reason} archivedFlag=${ar.filter((r) => r.archived === true).length}` });

  // Before the first catalog of a product family: search must show the next catalog's rows marked upcoming.
  const asOf = "2026-10-20";
  const active = new Set(repo.activeOffers(asOf).map((v) => v.product.id));
  const nextOnly = repo
    .activeOffers("2026-10-21")
    .find((v) => v.catalog.id.startsWith("interspar") && !active.has(v.product.id) && /^[a-z]/.test(v.product.name.toLowerCase()) && v.product.name.split(" ").length >= 2);
  if (nextOnly) {
    const { res: sr, results } = await searchTop(nextOnly.product.name, asOf, { include_upcoming: true });
    const up = results.filter((r) => r.offer?.status === "upcoming");
    out.push({ cls: "discount", id: "search-upcoming", pass: sr.ok && up.length > 0 && up[0].product_id === nextOnly.product.id, detail: `q="${nextOnly.product.name}" ok=${sr.ok} upcoming=${up.length} reason=${sr.ok ? (sr.data as Any).reason : (sr as Any).code}` });
  } else out.push({ cls: "discount", id: "search-upcoming", pass: false, detail: "no next-only product found" });
  return out;
}

// ---------- meal basket probes ----------
type Ing = { q: string; ok: ((p: Product) => boolean) | null };
const PASTA = and(cat("testenine"), not(nameRe(/omak|zobn/)));
const CHICKEN = and(cat("perutnina"), nameRe(/piscan/), not(nameRe(/pastet|hrenov|salam|klobas|namaz/)), not(cat("hisni-ljubljencki")));
const DISHES: Array<{ id: string; servings: number | null; budget: number | null; ings: Ing[] }> = [
  { id: "bolognese", servings: 4, budget: 1500, ings: [{ q: "testenine", ok: PASTA }, { q: "mleto meso", ok: nameRe(/mleto/) }, { q: "paradižnikova mezga", ok: null }, { q: "čebula", ok: null }] },
  { id: "carbonara", servings: 4, budget: null, ings: [{ q: "špageti", ok: PASTA }, { q: "panceta", ok: nameRe(/panceta/) }, { q: "jajca", ok: nameRe(/\bjajca\b/) }, { q: "grana padano", ok: nameRe(/grana padano/) }] },
  { id: "piscancja-rizota", servings: 4, budget: 2000, ings: [{ q: "piščanec", ok: CHICKEN }, { q: "riž", ok: and(nameRe(/\briz\b/), not(nameRe(/narastek|vafl|cips|kruhk/))) }, { q: "gobe", ok: nameRe(/gobe/) }] },
  { id: "jota", servings: 6, budget: null, ings: [{ q: "fižol", ok: nameRe(/fizol/) }, { q: "kislo zelje", ok: nameRe(/kislo zelje/) }, { q: "suho meso", ok: cat("meso", "mesni-izdelki") }] },
  { id: "palacinke", servings: 4, budget: 600, ings: [{ q: "moka", ok: nameRe(/\bmoka\b/) }, { q: "jajca", ok: nameRe(/\bjajca\b/) }, { q: "mleko", ok: and(nameRe(/\bmleko\b/), not(nameRe(/kislo|cokolad|kokos|ovsen/))) }] },
  { id: "hrenovke-zelje", servings: 2, budget: 1500, ings: [{ q: "hrenovke", ok: nameRe(/hrenovk/) }, { q: "kislo zelje", ok: nameRe(/kislo zelje/) }, { q: "gorčica", ok: nameRe(/gorcic/) }] }, // corrected: "Gorčica Thomy" has a current offer on A (the earlier ok:null was factually wrong)
  { id: "mlinci-piscanec", servings: 4, budget: null, ings: [{ q: "piščančje krače", ok: and(CHICKEN, nameRe(/krac|bedr/)) }, { q: "mlinci", ok: nameRe(/mlinci/) }] },
  { id: "solata-tuna", servings: 2, budget: 1200, ings: [{ q: "tuna", ok: and(nameRe(/\btun/), not(nameRe(/namaz/))) }, { q: "solata", ok: and(nameRe(/solat/), cat("zelenjava")) }, { q: "olje", ok: nameRe(/\bolje\b/) }, { q: "limona", ok: null }] },
  { id: "gobova-juha", servings: 4, budget: null, ings: [{ q: "gobe", ok: nameRe(/gobe/) }, { q: "smetana za kuhanje", ok: nameRe(/smetana za kuhanje|cuisine/) }, { q: "maslo", ok: and(nameRe(/\bmaslo\b/), not(nameRe(/arasid/))) }] },
  { id: "tortilje", servings: 4, budget: null, ings: [{ q: "tortilje", ok: null }, { q: "piščančji file", ok: and(CHICKEN, nameRe(/file/)) }] },
  { id: "testenine-smetana-sunka", servings: 3, budget: 1500, ings: [{ q: "testenine", ok: PASTA }, { q: "smetana za kuhanje", ok: nameRe(/smetana za kuhanje|cuisine/) }, { q: "šunka", ok: nameRe(/sunk/) }] },
  { id: "klobase-zar", servings: 4, budget: null, ings: [{ q: "kranjska klobasa", ok: nameRe(/kranjska klobasa/) }, { q: "ajvar", ok: null }, { q: "kruh", ok: cat("kruh", "pekovsko") }] },
  { id: "omleta", servings: 2, budget: 1000, ings: [{ q: "jajca", ok: nameRe(/\bjajca\b/) }, { q: "sir", ok: cat("sir") }, { q: "maslo", ok: and(nameRe(/\bmaslo\b/), not(nameRe(/arasid/))) }] },
  { id: "losos-riz", servings: 2, budget: 2500, ings: [{ q: "losos", ok: and(nameRe(/losos/), not(cat("hisni-ljubljencki"))) }, { q: "riž", ok: and(nameRe(/\briz\b/), not(nameRe(/narastek|vafl|cips|kruhk/))) }, { q: "česen", ok: null }] },
  { id: "piscanec-zelenjava", servings: 4, budget: 1800, ings: [{ q: "piščanec", ok: CHICKEN }, { q: "korenje", ok: null }, { q: "riž", ok: and(nameRe(/\briz\b/), not(nameRe(/narastek|vafl|cips|kruhk/))) }] },
  { id: "pasta-piscanec-smetana", servings: 3, budget: null, ings: [{ q: "pašta", ok: PASTA }, { q: "piščanec", ok: CHICKEN }, { q: "sladka smetana", ok: nameRe(/sladka smetana/) }] },
];

async function runBasket(d: (typeof DISHES)[number]): Promise<Outcome> {
  const res = await call("price_basket", { lines: d.ings.map((i) => ({ product_id: i.q, packs: 1 })), budget_cents: d.budget, servings: d.servings });
  const data: Any = res.ok ? res.data : null;
  const problems: string[] = [];
  if (!data) problems.push(`err ${(res as Any).code}`);
  else {
    for (const i of d.ings) {
      const line = (data.lines ?? []).find((l: Any) => l.resolved_from === i.q);
      const missing = (data.missing ?? []).some((m: Any) => (typeof m === "string" ? m : m.query) === i.q);
      if (i.ok === null) {
        if (line) problems.push(`${i.q}: substituted by ${line.product_id}`);
        else if (!missing) problems.push(`${i.q}: not reported missing`);
      } else {
        const p = line ? repo.getProduct(line.product_id) : null;
        if (!p) problems.push(`${i.q}: unresolved`);
        else if (!i.ok(p)) problems.push(`${i.q}: wrong ${p.id}`);
      }
    }
    if (typeof data.total?.cents !== "number" && typeof data.total !== "number" && typeof data.total_cents !== "number") problems.push("no total");
    if (d.budget && !data.budget) problems.push("no budget block");
  }
  return { cls: "basket", id: d.id, pass: problems.length === 0, detail: problems.join("; ") || "ok" };
}

describe("v2 round-2 probes (offline)", () => {
  it("measures every class and holds the floors", async () => {
    const outcomes: Array<Outcome & { top?: string[] }> = [];
    for (const p of SEARCH) outcomes.push(await runSearch(p));
    for (const p of RELAX) outcomes.push(await runRelax(p));
    outcomes.push(...(await runUnit()));
    outcomes.push(...(await runDiscount()));
    for (const d of DISHES) outcomes.push(await runBasket(d));

    const classes = [...new Set(outcomes.map((o) => o.cls))];
    const table = classes.map((c) => {
      const os_ = outcomes.filter((o) => o.cls === c);
      return { cls: c, pass: os_.filter((o) => o.pass).length, total: os_.length };
    });
    const total = { pass: outcomes.filter((o) => o.pass).length, total: outcomes.length };
    console.log(table.map((t) => `${t.cls.padEnd(10)} ${t.pass}/${t.total}`).join("\n") + `\nTOTAL      ${total.pass}/${total.total}`);
    for (const o of outcomes.filter((x) => !x.pass)) console.log(`FAIL ${o.cls}/${o.id}: ${o.detail}${o.top ? ` | ${o.top.join(" | ")}` : ""}`);
    writeFileSync(path.join(os.tmpdir(), "sparko-probes-r2.json"), JSON.stringify({ table, total, outcomes }, null, 2));

    expect(outcomes.length).toBeGreaterThanOrEqual(40);
    for (const t of table) expect(t.pass, `class ${t.cls}`).toBeGreaterThanOrEqual(FLOORS[t.cls] ?? 0);
  }, 120_000);
});
