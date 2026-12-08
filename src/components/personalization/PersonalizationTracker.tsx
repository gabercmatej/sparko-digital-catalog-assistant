"use client";
import { useEffect, useRef } from "react";
import { isPersonalizationAvailable } from "@/lib/personalization/flag";
import type { ShoppingEvent } from "@/lib/personalization/schema";
import { useStore } from "@/lib/store/store";
import type { SavedItem } from "@/lib/types";
import { resetPersonalizationClient, trackEvents } from "./api";

/**
 * Turns changes of Moj katalog into save / unsave signals. Renders nothing.
 *
 * Only differences after the store is loaded are sent (the initial list is the baseline), so loading the page or
 * switching accounts never replays old saves. Event ids are derived from the product and the time it was saved,
 * which makes a repeated send a no-op on the server (idempotent by eventId). A saved product is only "saved":
 * it is never reported or described as a purchase. Nothing is sent unless the user opted in (see api.ts).
 */
export function PersonalizationTracker({ scope }: { scope: string }) {
  const { saved, hydrated } = useStore();
  const baseline = useRef<Map<string, SavedItem> | null>(null);

  useEffect(() => {
    // Account switch: forget the previous account's baseline, queue and cached setting.
    baseline.current = null;
    resetPersonalizationClient();
  }, [scope]);

  useEffect(() => {
    if (!isPersonalizationAvailable() || !hydrated) return;
    const now = new Map(saved.map((s) => [s.productId, s]));
    const before = baseline.current;
    baseline.current = now;
    if (!before) return;
    const events: ShoppingEvent[] = [];
    for (const [id, item] of now) {
      if (!before.has(id)) events.push({ type: "save", eventId: eventId("save", id, item.savedAt), productId: id });
    }
    for (const [id, item] of before) {
      if (!now.has(id)) events.push({ type: "unsave", eventId: eventId("unsave", id, item.savedAt), productId: id });
    }
    trackEvents(events);
  }, [saved, hydrated]);

  return null;
}

/** eventId alphabet is [\w:.\-|]; product ids are catalog ids, but sanitize anyway. */
function eventId(kind: string, productId: string, savedAt: number): string {
  return `${kind}:${productId.replace(/[^\w.\-]/g, "_").slice(0, 120)}:${Math.round(savedAt) || 0}`;
}
