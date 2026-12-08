/**
 * S7 final (Lead 2): catalog-level lifecycle and saved-product re-resolution. Pure and data-free like offerPhase.ts:
 * callers supply `today` (Europe/Ljubljana ISO day from src/lib/clock.ts) and the retention decision.
 *
 * Catalog states (printed dates are never altered; offer-level phases stay in offerPhase.ts):
 *  - upcoming    today is before the first printed day (cover, page rules and offer dates together);
 *  - active      within the printed validity;
 *  - superseded  still printed-valid, but a NEWER edition of the same series and store scope has started
 *                (or an explicit corrected re-issue names it): shown after the newer one, prices still printed-valid;
 *  - expired     past the last printed day but kept by the ACTIVE retention policy (offers are expired-retained:
 *                listed with their printed validity and the one retention notice, never called "current");
 *  - archived    past the last printed day and not retained (or a historical catalog): saved products and old
 *                chats only, never priced as current.
 * Page-specific validity exceptions and store-specific editions are reported alongside the state.
 */
import { earliestValidFrom, latestValidTo, type IsoDate, isIsoDate, type ValidityWindow } from "./offerPhase";

export type CatalogState = "upcoming" | "active" | "superseded" | "expired" | "archived";

export type LifecycleCatalog = {
  id: string;
  validFrom: IsoDate;
  validTo: IsoDate;
  pageRules?: readonly { pdfPages: readonly number[]; from: IsoDate; to: IsoDate }[] | null;
  /** Catalog-wide store restriction as printed ("Samo v trgovini DESPAR Koper."), or null. */
  availability?: string | null;
  historical?: boolean;
};

export type CatalogLifecycle = {
  id: string;
  state: CatalogState;
  /** Series the edition belongs to: the id without its trailing issue number ("spar-4926" → "spar"). */
  series: string;
  /** Printed store restriction (store-specific edition), else null. */
  storeScope: string | null;
  /** First and last printed day over the cover window and every page rule. */
  firstDay: IsoDate;
  lastDay: IsoDate;
  /** Page rules whose window differs from the cover window. */
  pageExceptions: { pdfPages: number[]; from: IsoDate; to: IsoDate }[];
  /** The newer edition that supersedes this one, when state is superseded. */
  supersededBy: string | null;
  retained: boolean;
};

export type LifecycleOptions = {
  /** Catalog ids kept by the ACTIVE retention policy (catalogRetention.isRetained decides; passed in here). */
  retained?: ReadonlySet<string> | readonly string[];
  /** Explicit corrected re-issues: new id → the id it replaces (e.g. from an ingest `--catalog-id` run). */
  reissues?: Readonly<Record<string, string>>;
};

/** "spar-4926" → "spar", "despar-koper-1926" → "despar-koper", "specialitete-2026" → "specialitete". */
export function seriesOf(id: string): string {
  return id.replace(/-\d{4}$/, "");
}

function windows(c: LifecycleCatalog): ValidityWindow[] {
  return [{ from: c.validFrom, to: c.validTo }, ...(c.pageRules ?? []).map((r) => ({ from: r.from, to: r.to }))];
}

/** Lifecycle of every catalog on `today`. Order of the input is kept. */
export function catalogLifecycles(all: readonly LifecycleCatalog[], today: IsoDate, opts: LifecycleOptions = {}): CatalogLifecycle[] {
  if (!isIsoDate(today)) throw new RangeError("today must be a real YYYY-MM-DD date");
  const retained = new Set(opts.retained ?? []);
  const explicit = new Map<string, string>(); // replaced id → newer id
  for (const [newer, older] of Object.entries(opts.reissues ?? {})) explicit.set(older, newer);
  const scopeOf = (c: LifecycleCatalog) => (c.availability ?? "").trim().toLowerCase();
  return all.map((c) => {
    const ws = windows(c);
    const firstDay = earliestValidFrom(ws) ?? c.validFrom;
    const lastDay = latestValidTo(ws) ?? c.validTo;
    const isRetained = retained.has(c.id);
    const pageExceptions = (c.pageRules ?? [])
      .filter((r) => r.from !== c.validFrom || r.to !== c.validTo)
      .map((r) => ({ pdfPages: [...r.pdfPages], from: r.from, to: r.to }));
    const base = { id: c.id, series: seriesOf(c.id), storeScope: c.availability?.trim() || null, firstDay, lastDay, pageExceptions, retained: isRetained };
    if (c.historical || today > lastDay) return { ...base, state: isRetained && !c.historical ? "expired" : "archived", supersededBy: null };
    if (today < firstDay) return { ...base, state: "upcoming", supersededBy: null };
    let newer: LifecycleCatalog | null = null;
    const reissue = explicit.get(c.id);
    const byReissue = reissue ? all.find((x) => x.id === reissue && !x.historical && x.validFrom <= today) : undefined;
    if (byReissue) newer = byReissue;
    else
      for (const x of all)
        if (x.id !== c.id && !x.historical && seriesOf(x.id) === base.series && scopeOf(x) === scopeOf(c) && x.validFrom > c.validFrom && x.validFrom <= today)
          if (!newer || x.validFrom > newer.validFrom) newer = x;
    return { ...base, state: newer ? "superseded" : "active", supersededBy: newer?.id ?? null };
  }) as CatalogLifecycle[];
}

/** The identity facts a genuine re-resolution compares. */
export type ProductIdentity = {
  identityKey: string;
  brand: string | null;
  descriptor: string | null;
  quantity: { amount: number; unit: string } | null;
};

const norm = (s: string | null) => (s ?? "").normalize("NFC").toLowerCase().replace(/[.,;:]/g, " ").replace(/\s+/g, " ").trim();

function grams(q: { amount: number; unit: string }): string {
  const u = q.unit.toLowerCase();
  if (u === "kg") return `${Math.round(q.amount * 1000)}g`;
  if (u === "l") return `${Math.round(q.amount * 1000)}ml`;
  return `${Math.round(q.amount * 1000) / 1000}${u}`;
}

/**
 * True only when `candidate` is the SAME article as the saved product: same identityKey, same brand, same variant
 * descriptor (punctuation/case ignored) and, when both pack sizes are known, the same size (1 kg = 1000 g).
 * A different size, flavour or brand is never substituted; a missing fact on one side is not guessed into a match
 * except the pack size of a counter product ("postrežno", priced per kg), whose identityKey already carries it.
 */
export function isGenuineMatch(saved: ProductIdentity, candidate: ProductIdentity): boolean {
  if (saved.identityKey !== candidate.identityKey) return false;
  if (norm(saved.brand) !== norm(candidate.brand)) return false;
  if (norm(saved.descriptor) !== norm(candidate.descriptor)) return false;
  if (saved.quantity && candidate.quantity && grams(saved.quantity) !== grams(candidate.quantity)) return false;
  return true;
}

/**
 * Re-resolve a saved product: its own record always stays (identity survives the offer's expiry); `match` is a
 * genuinely matching product with a priceable offer today, else null. `priceable` is decided by the caller
 * (catalogRetention.isOfferPriceable on the candidate's primary offer).
 */
export function reresolveSaved<P extends ProductIdentity & { id: string }>(
  saved: P,
  candidates: readonly P[],
  priceable: (p: P) => boolean,
): { saved: P; match: P | null } {
  const match = candidates.find((c) => c.id !== saved.id && isGenuineMatch(saved, c) && priceable(c)) ?? null;
  return { saved, match };
}
