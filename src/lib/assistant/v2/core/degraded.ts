/**
 * S7 core pipeline: the degraded answer. When no model is configured, or the model failed before anything was changed
 * or calculated, the turn is still answered from the catalog: one deterministic `search_products` call for the user's
 * words, worded by the shared fallback composer (`../fallback`, a pure module). It never changes the list, never
 * claims an action and states no number a tool did not return.
 */
import type { ToolResult } from "../contracts";
import { buildFallback, FALLBACK_NOTICE, type FallbackReason } from "../fallback";
import { contentWords, isSmallTalk } from "../state";
import type { StateV3 } from "./stateV3";

/** Shown when the user already has a shopping list: the limited mode does not edit it. */
export const LIST_UNCHANGED_TEXT = "V omejenem načinu nakupovalnega seznama ne spreminjam; ostaja tak, kot je bil.";

export type DegradedInput = {
  text: string;
  reason: FallbackReason;
  asOf: string;
  /** Archive mode: no catalog is valid on asOf; archived offers are the answer and are never called current. */
  archive: boolean;
  constraints: StateV3["constraints"];
  hasBasket: boolean;
  /** Runs `search_products` through the engine (events, ledger); null when the tool is missing or failed. */
  search: (input: Record<string, unknown>) => Promise<ToolResult<unknown> | null>;
};

export type DegradedAnswer = {
  text: string;
  notice: string;
  /** Offers shown as cards, in search order. */
  offerIds: string[];
  card: boolean;
  /** Offers the answer is about without a card (an expired offer). */
  referentOfferIds: string[];
};

export async function degradedAnswer(input: DegradedInput): Promise<DegradedAnswer> {
  let prefetch: ToolResult<unknown> | null = null;
  let expiredOnly = false;
  // A greeting or a bare follow-up names nothing to look up: searching its literal words would report them "absent".
  if (!isSmallTalk(input.text) && contentWords(input.text).length > 0) {
    const c = input.constraints;
    const base: Record<string, unknown> = {
      query: input.text.trim().slice(0, 200),
      // The session budget is a basket budget, not a per-item cap; a price limit in the text is read by the search.
      max_price_cents: 0,
      diet: (c.diet ?? []).slice(0, 4),
      exclude_terms: (c.excludeTerms ?? []).filter((t) => t.length <= 40).slice(0, 10),
      banner: c.banner ?? "all",
      include_expired: input.archive,
      limit: 5,
      offset: 0,
    };
    prefetch = await input.search(base);
    if (!input.archive && prefetch && !prefetch.ok && prefetch.code === "unavailable") {
      const expired = await input.search({ ...base, include_expired: true });
      if (expired?.ok && expired.offerIds.length) {
        prefetch = expired;
        expiredOnly = true;
      }
    }
  }
  const fb = buildFallback({ reason: input.reason, asOf: input.asOf, prefetch, expiredOnly, archive: input.archive, matchAware: true });
  const block = fb.blocks.find((b) => b.type === "products") as { offerIds: string[]; layout?: string } | undefined;
  return {
    text: input.hasBasket ? `${fb.text}\n\n${LIST_UNCHANGED_TEXT}` : fb.text,
    notice: FALLBACK_NOTICE[input.reason],
    offerIds: block?.offerIds ?? [],
    card: block?.layout === "card",
    referentOfferIds: (fb.referents ?? []).map((r) => r.offerId),
  };
}
