"use client";
import Link from "next/link";
import { useMemo, useState } from "react";
import { usePathname } from "next/navigation";
import { DEMO_LABEL, getProduct } from "@/lib/catalog";
import { collectionTotals, excludedCount } from "@/lib/savings";
import { removeProduct, useStore } from "@/lib/store/store";
import { CollectionSummary } from "../collection/CollectionSummary";
import { ProductSheet } from "../collection/ProductSheet";
import { SavedRow } from "../collection/SavedRow";
import { ProductCard } from "../product/ProductCard";
import { Icon } from "../ui/Icon";
import styles from "./SavedPanel.module.css";

/**
 * Desktop workspace, right column: the saved products ("Moj katalog") next to the chat. Reads the same store as the
 * full /moj-katalog page, so saving or removing anywhere (chat card, leaflet, Domov) shows up here at once and back.
 * Totals are the existing collection summary; nothing beyond what the full page already offers.
 */
export function SavedPanel() {
  const { saved, hydrated } = useStore();
  const pathname = usePathname();
  const items = useMemo(
    () => [...saved].filter((i) => getProduct(i.productId)).sort((a, b) => b.savedAt - a.savedAt || a.productId.localeCompare(b.productId)),
    [saved],
  );
  const key = items.map((i) => i.productId).join("|");
  const ids = useMemo(() => (key ? key.split("|") : []), [key]);
  const totals = useMemo(() => collectionTotals(ids), [ids]);
  const excluded = useMemo(() => excludedCount(ids), [ids]);
  const count = items.length;

  const [editing, setEditing] = useState(false);
  const [sheetId, setSheetId] = useState<string | null>(null);
  // Navigating elsewhere (e.g. "Poglej v SPAR katalogu" in the sheet) closes the sheet so the new page is visible.
  const [seenPath, setSeenPath] = useState(pathname);
  if (seenPath !== pathname) {
    setSeenPath(pathname);
    setSheetId(null);
  }
  if (editing && hydrated && count === 0) setEditing(false);
  const sheetProduct = sheetId ? getProduct(sheetId) : undefined;

  return (
    <div className={styles.root} data-saved-panel>
      <div className={styles.tools}>
        <Link href="/moj-katalog" className={styles.open}>
          Odpri Moj katalog
          <Icon name="arrow-right" size={16} strokeWidth={2.2} />
        </Link>
        <button
          type="button"
          className={`btn btn-secondary btn-sm ${styles.edit}`}
          onClick={() => setEditing((e) => !e)}
          disabled={!hydrated || count === 0}
          aria-pressed={editing}
        >
          {editing ? "Končano" : "Uredi"}
        </button>
      </div>
      <div className={styles.scroll}>
        {!hydrated ? null : count === 0 ? (
          <div className={styles.empty} data-saved-empty>
            <Icon name="list" size={28} />
            <p className={styles.emptyTitle}>Tvoj katalog je še prazen</p>
            <p className={styles.emptyHint}>Izdelke iz pogovora, kataloga ali Domov shraniš sem z gumbom za dodajanje.</p>
          </div>
        ) : (
          <>
            {editing && <p className={styles.hint}>Klikni rdeči minus ob izdelku, ki ga želiš odstraniti.</p>}
            <ul className={styles.rows}>
              {items.map((it) => (
                <SavedRow
                  key={it.productId}
                  productId={it.productId}
                  id={`ws-saved-${it.productId}`}
                  flash={false}
                  editing={editing}
                  onOpen={() => setSheetId(it.productId)}
                  onRemove={() => removeProduct(it.productId)}
                />
              ))}
            </ul>
            <p className={`demo-label ${styles.demo}`}>{DEMO_LABEL}</p>
          </>
        )}
      </div>
      {(count > 0 || !hydrated) && (
        <div className={styles.summary}>
          <CollectionSummary totals={totals} hydrated={hydrated} excluded={excluded} />
        </div>
      )}
      <ProductSheet open={!!sheetProduct} onClose={() => setSheetId(null)} label={sheetProduct ? `${sheetProduct.name}, ${sheetProduct.packSize}` : ""}>
        {sheetProduct && <ProductCard productId={sheetProduct.id} headingLevel={2} />}
      </ProductSheet>
    </div>
  );
}
