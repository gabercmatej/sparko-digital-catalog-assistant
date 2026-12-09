"use client";
import { useId } from "react";
import { isPersonalizationAvailable } from "@/lib/personalization/flag";
import { saveProduct, useStore } from "@/lib/store/store";
import { ProductMiniCard } from "../product/ProductMiniCard";
import { trackRecommendationAccepted, type RecItem } from "./api";
import { DESKTOP_DEFAULT_LIMIT, DESKTOP_SURFACE, useDesktopRecommendations } from "./useDesktopRecommendations";
import styles from "./DesktopRecommendations.module.css";

export type DesktopRecommendationsProps = {
  /** Opens the product (the shell's product sheet / detail). */
  onSelect: (productId: string) => void;
  /** Most items shown (1..12, default 4). */
  limit?: number;
  className?: string;
};

/**
 * Self-contained "Priporočila zate" section for the desktop left panel (S8 Lead 4). Drop-in: it reads the saved
 * products itself and fetches through its own hook.
 *
 * Renders nothing at all (null: no element, no layout space, no request) when the switch
 * NEXT_PUBLIC_SPARKO_PERSONALIZATION is OFF: the switch is checked before the panel (and so its data hook) mounts.
 * With the switch ON it still renders nothing until the user has opted in and the server returned items, and nothing
 * on any error. Prices come from the client catalog (ProductMiniCard); every item shows its server-written reason.
 */
export function DesktopRecommendations(props: DesktopRecommendationsProps) {
  if (!isPersonalizationAvailable()) return null;
  return <DesktopRecommendationsPanel {...props} />;
}

function DesktopRecommendationsPanel({ onSelect, limit = DESKTOP_DEFAULT_LIMIT, className }: DesktopRecommendationsProps) {
  const savedIds = useStore().saved.map((s) => s.productId);
  const items = useDesktopRecommendations(savedIds, Math.max(1, Math.min(12, limit)));
  if (!items || items.length === 0) return null;
  return <DesktopRecommendationsList items={items} onSelect={onSelect} className={className} />;
}

/** The presentational list (exported for tests). Null for an empty list. */
export function DesktopRecommendationsList({ items, onSelect, className }: { items: readonly RecItem[]; onSelect: (productId: string) => void; className?: string }) {
  const uid = useId();
  if (items.length === 0) return null;
  const accept = (productId: string) => {
    saveProduct(productId);
    trackRecommendationAccepted(DESKTOP_SURFACE, productId);
  };
  return (
    <section className={[styles.section, className].filter(Boolean).join(" ")} aria-labelledby={`${uid}-desk-recs`} data-testid="desktop-recommendations">
      <h2 id={`${uid}-desk-recs`} className={styles.title}>
        Priporočila zate
      </h2>
      <ul className={styles.list}>
        {items.map((r) => (
          <li key={r.productId} className={styles.item} data-product-id={r.productId} data-reason={r.reasonCode}>
            <ProductMiniCard productId={r.productId} onSelect={() => onSelect(r.productId)} onAdd={() => accept(r.productId)} />
            <p className={styles.reason}>{r.reasonText}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
