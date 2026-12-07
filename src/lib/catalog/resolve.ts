/**
 * Id resolution (CONTRACTS §2): every id ever published — product id, offer id, or a retired id listed in the
 * append-only `idAliases` — resolves to a product id that exists in the dataset, or to null. Unknown ids are
 * reported (never silently dropped) so callers can show "izdelek ni več na voljo" and count `unknown_saved_item`.
 *
 * Offer ids are mapped through the offer table, never by string prefix: 164 published offer ids do not follow
 * "offer-" + productId (e.g. offer-nutella-1kg-4126 → nutella-1kg).
 *
 * `createIdResolver` is pure (no dataset import); `resolveProductId` / `resolveSavedIds` use the committed
 * dataset (src/data catalog + historical + id-aliases).
 */
import aliasesRaw from "@/data/id-aliases.json";
import { data, historical } from "@/lib/catalog";

export type IdAliases = Readonly<Record<string, string>>;

export type IdResolverInput = {
  productIds: Iterable<string>;
  offers: Iterable<{ id: string; productId: string }>;
  /** Retired id → replacement id (a product id, an offer id or another alias). Append-only. */
  aliases?: IdAliases;
};

export type SavedIdsResolution = {
  /** Input id → resolved product id, in input order (duplicates kept once). */
  resolved: { id: string; productId: string; via: "product" | "offer" | "alias" }[];
  /** Ids that resolve to nothing; never dropped silently. */
  unknown: string[];
};

export type IdResolver = {
  resolveProductId(id: string): string | null;
  /** The offer ids of the resolved product (empty when unknown). */
  offerIdsFor(id: string): string[];
  resolveSavedIds(ids: Iterable<string>): SavedIdsResolution;
};

export type AliasProblem = { alias: string; problem: "shadows_live_id" | "dangling_target" | "cycle" | "self" };

/** Structural checks for an alias table against the ids it must resolve into. */
export function validateAliases(aliases: IdAliases, productIds: ReadonlySet<string>, offerIds: ReadonlySet<string>): AliasProblem[] {
  const problems: AliasProblem[] = [];
  const live = (id: string) => productIds.has(id) || offerIds.has(id);
  for (const [from, to] of Object.entries(aliases)) {
    if (from === to) {
      problems.push({ alias: from, problem: "self" });
      continue;
    }
    if (live(from)) problems.push({ alias: from, problem: "shadows_live_id" });
    const seen = new Set<string>([from]);
    let cur = to;
    let ok = false;
    for (;;) {
      if (live(cur)) {
        ok = true;
        break;
      }
      if (seen.has(cur)) {
        problems.push({ alias: from, problem: "cycle" });
        break;
      }
      seen.add(cur);
      const next = aliases[cur];
      if (next === undefined) break;
      cur = next;
    }
    if (!ok && !problems.some((p) => p.alias === from && p.problem === "cycle")) problems.push({ alias: from, problem: "dangling_target" });
  }
  return problems;
}

export function createIdResolver(input: IdResolverInput): IdResolver {
  const products = new Set(input.productIds);
  const offerToProduct = new Map<string, string>();
  const offersByProduct = new Map<string, string[]>();
  for (const o of input.offers) {
    offerToProduct.set(o.id, o.productId);
    const list = offersByProduct.get(o.productId) ?? [];
    list.push(o.id);
    offersByProduct.set(o.productId, list);
  }
  const aliases = input.aliases ?? {};

  function resolveVia(id: string): { productId: string; via: "product" | "offer" | "alias" } | null {
    if (typeof id !== "string" || !id) return null;
    let cur = id;
    const seen = new Set<string>();
    for (;;) {
      if (products.has(cur)) return { productId: cur, via: cur === id ? "product" : "alias" };
      const viaOffer = offerToProduct.get(cur);
      if (viaOffer !== undefined && products.has(viaOffer)) return { productId: viaOffer, via: cur === id ? "offer" : "alias" };
      if (seen.has(cur)) return null; // alias cycle: unknown, never an infinite loop
      seen.add(cur);
      const next = aliases[cur];
      if (next === undefined) return null;
      cur = next;
    }
  }

  return {
    resolveProductId: (id) => resolveVia(id)?.productId ?? null,
    offerIdsFor: (id) => {
      const p = resolveVia(id)?.productId;
      return p ? [...(offersByProduct.get(p) ?? [])] : [];
    },
    resolveSavedIds(ids) {
      const resolved: SavedIdsResolution["resolved"] = [];
      const unknown: string[] = [];
      const done = new Set<string>();
      for (const id of ids) {
        if (done.has(id)) continue;
        done.add(id);
        const r = resolveVia(id);
        if (r) resolved.push({ id, ...r });
        else unknown.push(id);
      }
      return { resolved, unknown };
    },
  };
}

/** The committed alias table (append-only; mirrored into each dataset manifest's `idAliases`). */
export const ID_ALIASES: IdAliases = (aliasesRaw as { aliases: Record<string, string> }).aliases;

let defaultResolver: IdResolver | null = null;

function resolver(): IdResolver {
  defaultResolver ??= createIdResolver({
    productIds: [...data.products, ...historical.products].map((p) => p.id),
    offers: [...data.offers, ...historical.offers],
    aliases: ID_ALIASES,
  });
  return defaultResolver;
}

/** Product id for any published product id, offer id or alias; null when unknown. */
export function resolveProductId(id: string): string | null {
  return resolver().resolveProductId(id);
}

/** Resolves saved / history ids against the committed dataset; unknown ids are returned, not dropped. */
export function resolveSavedIds(ids: Iterable<string>): SavedIdsResolution {
  return resolver().resolveSavedIds(ids);
}
