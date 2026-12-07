/**
 * Product identity (CONTRACTS §2): normalised brand, identityKey, familyKey, match confidence and deterministic id
 * minting for new records. Pure and data-free (no dataset import, no clock, no crypto import), so the ingestion CLI,
 * the validator and the app use the same rules.
 *
 *  identityKey = brandKey -- name -- variant -- pack   (no page number, no catalog suffix)
 *  familyKey   = brandKey -- name
 *
 * Conservative by design: two products share an identityKey only when brand, name, variant (printed descriptor)
 * and printed pack all normalise to the same text. Anything looser is at most "probable" and never merges
 * automatically. GTIN / article numbers are never derived here.
 */

export type IdentityInput = {
  brand: string | null;
  name: string;
  descriptor: string | null;
  packSize: string;
};

export type MatchConfidence = "exact" | "probable" | "none";

/** Placeholder for an absent part, so the key always has four parts. */
const NONE = "x";

/** Full fold for names / variants / packs: lowercase, no diacritics, apostrophes dropped. */
export function fold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[´'’`*]/g, "");
}

/** kebab slug of folded text; "," between digits becomes "." (1,5 l = 1.5 l). */
export function slug(text: string): string {
  return fold(text)
    .replace(/(\d),(\d)/g, "$1.$2")
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/(^|-)\.+|\.+(-|$)/g, "$1$2")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Brand comparison key. Unlike `fold`, Slovenian/Croatian caron letters stay distinct (Kras ≠ Kraš), accents do
 * not (Nestlé = Nestle), and spacing / punctuation never matter (Head&Shoulders = Head & Shoulders).
 */
function compactBrand(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/š/g, "sh")
    .replace(/č/g, "ch")
    .replace(/ž/g, "zh")
    .replace(/ć/g, "cj")
    .replace(/đ/g, "dj")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]/g, "");
}

/**
 * Canonical display spelling for brands printed inconsistently across catalogs (R3 W2), keyed by compact key.
 * Equivalences (two keys → one brand) are listed explicitly and only where the brand is the same label:
 * "Natur pur" is SPAR's organic private label "SPAR Natur*pur".
 */
const BRAND_CANON: Record<string, string> = {
  alecoq: "A. Le Coq",
  ave: "AVE",
  barcaffe: "Barcaffè",
  benquick: "BenQuick",
  despar: "DESPAR",
  desparpremium: "DESPAR Premium",
  headshoulders: "Head & Shoulders",
  langelica: "L'Angelica",
  naturpur: "SPAR Natur*pur",
  nestle: "Nestlé",
  pombar: "Pom-Bär",
  president: "Président",
  radgonskegorice: "Radgonske gorice",
  riomare: "Rio Mare",
  sbudget: "S-BUDGET",
  simpex: "Simpex",
  sparnaturpur: "SPAR Natur*pur",
  spartogo: "SPAR to go",
  zbregov: "'z bregov",
  zdezhele: "Z'dežele",
  zelenedoline: "Zelene doline",
  zlatopolje: "Zlato polje",
};

/** Canonical display brand (trimmed); null for an empty / missing brand. */
export function canonicalBrand(brand: string | null | undefined): string | null {
  const t = (brand ?? "").trim();
  if (!t) return null;
  return BRAND_CANON[compactBrand(t)] ?? t;
}

/** Brand part of the identity key ("x" when no brand is printed). */
export function brandKey(brand: string | null | undefined): string {
  const c = canonicalBrand(brand);
  return c ? compactBrand(c) || NONE : NONE;
}

/** Name slug without the brand's own words (the leaflet prints "Šampon Head & Shoulders" and "Šampon" alike). */
export function nameKey(name: string, brand: string | null | undefined): string {
  const tokens = slug(name).split("-").filter(Boolean);
  const brandTokens = new Set<string>();
  for (const b of [brand, canonicalBrand(brand)]) for (const t of slug(b ?? "").split("-")) if (t) brandTokens.add(t);
  const rest = tokens.filter((t) => !brandTokens.has(t));
  return (rest.length ? rest : tokens).join("-") || NONE;
}

export function variantKey(descriptor: string | null | undefined): string {
  return slug(descriptor ?? "") || NONE;
}

export function packKey(packSize: string | null | undefined): string {
  return slug(packSize ?? "").replace(/-/g, "") || NONE;
}

export function identityKeyOf(p: IdentityInput): string {
  return [brandKey(p.brand), nameKey(p.name, p.brand), variantKey(p.descriptor), packKey(p.packSize)].join("--");
}

export function familyKeyOf(p: Pick<IdentityInput, "brand" | "name">): string {
  return [brandKey(p.brand), nameKey(p.name, p.brand)].join("--");
}

/**
 * exact    = same identityKey (only this merges automatically);
 * probable = same family (brand + name) with a different variant or pack, or same name + variant + pack where only
 *            one side prints a brand;
 * none     = anything else.
 */
export function matchConfidence(a: IdentityInput, b: IdentityInput): MatchConfidence {
  if (identityKeyOf(a) === identityKeyOf(b)) return "exact";
  if (familyKeyOf(a) === familyKeyOf(b)) return "probable";
  const ba = brandKey(a.brand);
  const bb = brandKey(b.brand);
  if ((ba === NONE) !== (bb === NONE)) {
    const same =
      nameKey(a.name, a.brand) === nameKey(b.name, b.brand) && variantKey(a.descriptor) === variantKey(b.descriptor) && packKey(a.packSize) === packKey(b.packSize);
    if (same) return "probable";
  }
  return "none";
}

/** 32-bit FNV-1a as 8 hex chars: a stable, dependency-free fingerprint (not a security hash). */
export function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * Deterministic product id for a NEW record (CONTRACTS §2.5): readable name/pack stem, the catalog id, a short
 * fingerprint of the identityKey, and an ordinal (> 1 only) when the same identity appears again in the same
 * catalog (ordinal by reading order: page, y, x). Published ids are never re-minted.
 */
export function mintProductId(catalogId: string, identityKey: string, ordinal = 1): string {
  const [, name = NONE, , pack = NONE] = identityKey.split("--");
  const stem = [name, pack === NONE ? "" : pack].filter(Boolean).join("-").slice(0, 60).replace(/-+$/, "");
  const base = `${stem}-${slug(catalogId)}-${fnv1a(identityKey).slice(0, 6)}`;
  return ordinal > 1 ? `${base}-${ordinal}` : base;
}

export type MintInput = { catalogId: string; identityKey: string; page: number; y: number; x: number };

/**
 * Mints ids for a batch of new records in reading order. An id already taken (any published id or an earlier
 * record in the batch) bumps the ordinal, so minting never collides and is stable for the same input.
 */
export function mintProductIds(records: readonly MintInput[], taken: ReadonlySet<string> = new Set()): string[] {
  const order = records.map((r, i) => ({ r, i })).sort((a, b) => a.r.catalogId.localeCompare(b.r.catalogId) || a.r.page - b.r.page || a.r.y - b.r.y || a.r.x - b.r.x || a.i - b.i);
  const used = new Set(taken);
  const out: string[] = new Array(records.length);
  for (const { r, i } of order) {
    let n = 1;
    let id = mintProductId(r.catalogId, r.identityKey, n);
    while (used.has(id)) id = mintProductId(r.catalogId, r.identityKey, ++n);
    used.add(id);
    out[i] = id;
  }
  return out;
}
