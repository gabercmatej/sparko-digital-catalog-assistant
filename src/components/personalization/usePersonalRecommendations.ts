"use client";
import { useEffect, useState } from "react";
import { isPersonalizationAvailable } from "@/lib/personalization/flag";
import type { Recommendation } from "@/lib/recommendations";
import { fetchRecommendations, onPersonalizationChanged, type RecItem, type Surface } from "./api";

/**
 * Server recommendations for an opted-in user, or null (switch off, user not opted in, signed out, error, or still
 * loading). Callers keep their existing non-personalized behaviour on null, so nothing changes for anyone else.
 * Refetches (debounced) when the inputs change and after a change in the settings.
 */
export function usePersonalRecommendations(surface: Surface, savedIds: readonly string[], opts: { limit?: number; excludeIds?: readonly string[] } = {}): RecItem[] | null {
  const [items, setItems] = useState<RecItem[] | null>(null);
  const [version, setVersion] = useState(0);
  const savedKey = savedIds.join("|");
  const excludeKey = (opts.excludeIds ?? []).join("|");
  const limit = opts.limit ?? 6;

  useEffect(() => {
    if (!isPersonalizationAvailable()) return;
    return onPersonalizationChanged(() => setVersion((v) => v + 1));
  }, []);

  useEffect(() => {
    if (!isPersonalizationAvailable()) return;
    let live = true;
    const t = setTimeout(() => {
      fetchRecommendations({
        surface,
        savedProductIds: savedKey ? savedKey.split("|") : [],
        excludeIds: excludeKey ? excludeKey.split("|") : [],
        limit,
      })
        .then((r) => {
          if (live) setItems(r && r.enabled ? r.items : null);
        })
        .catch(() => {
          if (live) setItems(null);
        });
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [surface, savedKey, excludeKey, limit, version]);

  return items;
}

/** A server item in the shape of the existing local Recommendation (used by Moj katalog). */
export function toRecommendation(r: RecItem): Recommendation {
  return { productId: r.productId, offerId: r.offerId, score: 0, signals: [], reason: r.reasonText, editorial: !r.personalized };
}

/** Server items first, then the local list fills the remaining places; deduplicated by productId. */
export function mergeRecommendations(server: RecItem[] | null, local: Recommendation[], limit: number): Recommendation[] {
  if (!server) return local;
  const out: Recommendation[] = [];
  const seen = new Set<string>();
  for (const r of [...server.map(toRecommendation), ...local]) {
    if (out.length >= limit) break;
    if (seen.has(r.productId)) continue;
    seen.add(r.productId);
    out.push(r);
  }
  return out;
}
