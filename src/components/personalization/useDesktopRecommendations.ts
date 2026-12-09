"use client";
import { useEffect, useState } from "react";
import { isPersonalizationAvailable } from "@/lib/personalization/flag";
import { fetchRecommendations, onPersonalizationChanged, type RecItem } from "./api";

/** The desktop panel asks the server as the home surface (same verified ranking, same consent check). */
export const DESKTOP_SURFACE = "home" as const;
export const DESKTOP_DEFAULT_LIMIT = 4;

/**
 * One load for the desktop panel. Null (render nothing) while the switch is OFF, when the user has not opted in,
 * on any failure or when the server returns nothing usable. With the switch OFF this returns before any network
 * call; it never reads or writes browser storage. The consent check (a GET without product ids) runs before any
 * product id leaves the browser (fetchRecommendations, F3).
 */
export async function loadDesktopRecommendations(savedIds: readonly string[], limit = DESKTOP_DEFAULT_LIMIT): Promise<RecItem[] | null> {
  if (!isPersonalizationAvailable()) return null;
  try {
    const r = await fetchRecommendations({ surface: DESKTOP_SURFACE, savedProductIds: [...savedIds], limit });
    if (!r || !r.enabled) return null;
    // Only items with a server-written reason are shown (reasons come from evidence the profile holds).
    const items = r.items.filter((i) => i.reasonText.trim().length > 0).slice(0, limit);
    return items.length ? items : null;
  } catch {
    return null;
  }
}

/**
 * Data hook of the desktop recommendations section. Only mounted when the switch is ON (DesktopRecommendations
 * returns before rendering the panel otherwise), but it re-checks the switch so it is safe on its own.
 * Refetches (debounced) when the saved products change and after a change in the personalization settings.
 */
export function useDesktopRecommendations(savedIds: readonly string[], limit = DESKTOP_DEFAULT_LIMIT): RecItem[] | null {
  const [items, setItems] = useState<RecItem[] | null>(null);
  const [version, setVersion] = useState(0);
  const savedKey = savedIds.join("|");

  useEffect(() => {
    if (!isPersonalizationAvailable()) return;
    return onPersonalizationChanged(() => setVersion((v) => v + 1));
  }, []);

  useEffect(() => {
    if (!isPersonalizationAvailable()) return;
    let live = true;
    const t = setTimeout(() => {
      loadDesktopRecommendations(savedKey ? savedKey.split("|") : [], limit).then((r) => {
        if (live) setItems(r);
      });
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [savedKey, limit, version]);

  return items;
}
