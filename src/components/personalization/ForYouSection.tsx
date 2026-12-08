"use client";
import { useId } from "react";
import { saveProduct } from "@/lib/store/store";
import { ProductMiniCard } from "../product/ProductMiniCard";
import { trackRecommendationAccepted, type Surface } from "./api";
import { usePersonalRecommendations } from "./usePersonalRecommendations";
import styles from "./ForYouSection.module.css";

/**
 * Compact "Priporočila zate" band for a user who opted in. Renders nothing otherwise (switch off, not opted in,
 * signed out, error, nothing to show), so the surrounding view behaves exactly as before.
 * Every item carries its server-verified Slovenian reason; prices come from the client catalog (ProductMiniCard),
 * and nothing claims stock or that a product was bought.
 */
export function ForYouSection({
  surface,
  savedIds,
  excludeIds,
  onSelect,
  limit = 6,
}: {
  surface: Surface;
  savedIds: readonly string[];
  excludeIds?: readonly string[];
  onSelect: (productId: string) => void;
  limit?: number;
}) {
  const uid = useId();
  const items = usePersonalRecommendations(surface, savedIds, { limit, excludeIds });
  if (!items || items.length === 0) return null;

  const accept = (productId: string) => {
    saveProduct(productId);
    trackRecommendationAccepted(surface, productId);
  };

  return (
    <section className={styles.section} aria-labelledby={`${uid}-for-you`} data-testid="for-you" data-surface={surface}>
      <h2 id={`${uid}-for-you`} className={styles.title}>
        Priporočila zate
      </h2>
      <ul className={styles.list}>
        {items.map((r) => (
          <li key={r.productId} className={styles.item} data-product-id={r.productId} data-reason={r.reasonCode}>
            <ProductMiniCard rail productId={r.productId} onSelect={() => onSelect(r.productId)} onAdd={() => accept(r.productId)} />
            <p className={styles.reason}>{r.reasonText}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
