"use client";
import { useState } from "react";
import { getProduct } from "@/lib/catalog";
import { isPersonalizationAvailable } from "@/lib/personalization/flag";
import { ProductSheet } from "../collection/ProductSheet";
import { DesktopRecommendations } from "../personalization/DesktopRecommendations";
import { ProductCard } from "../product/ProductCard";
import styles from "./RecommendationsSlot.module.css";

/**
 * Desktop workspace, left column: bounded place for Lead 4's personalised recommendations. Renders nothing at all
 * while personalization is OFF (the default): the switch is checked before anything mounts or fetches.
 */
export function RecommendationsSlot() {
  if (!isPersonalizationAvailable()) return null;
  return <Recommendations />;
}

function Recommendations() {
  const [sheetId, setSheetId] = useState<string | null>(null);
  const product = sheetId ? getProduct(sheetId) : undefined;
  return (
    <>
      <DesktopRecommendations onSelect={setSheetId} className={styles.slot} />
      <ProductSheet open={!!product} onClose={() => setSheetId(null)} label={product ? `${product.name}, ${product.packSize}` : ""}>
        {product && <ProductCard productId={product.id} headingLevel={2} />}
      </ProductSheet>
    </>
  );
}
