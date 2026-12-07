"use client";
import { viewerCatalogs } from "@/lib/catalog";
import { pickerCatalogs } from "@/lib/catalogRetention";
import { catalogValidity } from "@/lib/offerStatus";
import type { ViewerCatalog } from "@/lib/types";
import { CatalogBadge } from "./CatalogBadge";
import styles from "./CatalogPicker.module.css";


/**
 * Leaflet switcher: the user-facing catalogs (Home order, with period and validity line), then earlier ones. While the
 * client-testing retention policy is active, "earlier" holds at most the open catalog (old link); see pickerCatalogs.
 */
export function CatalogPicker({ current: currentId, onPick }: { current: string; onPick: (catalogId: string) => void }) {
  const { current, earlier } = pickerCatalogs(viewerCatalogs, currentId);
  const row = (c: ViewerCatalog) => {
    const selected = c.id === currentId;
    const { period, extra } = catalogValidity(c);
    return (
      <li key={c.id}>
        <button type="button" className={styles.item} aria-current={selected ? "true" : undefined} data-autofocus={selected || undefined} data-picker-catalog={c.id} onClick={() => onPick(c.id)}>
          {/* eslint-disable-next-line @next/next/no-img-element -- small pre-rendered thumbnail of page 1 */}
          <img className={styles.thumb} src={c.pages[0]?.thumb.src ?? c.cover.src} width={c.pages[0]?.thumb.width ?? c.cover.width} height={c.pages[0]?.thumb.height ?? c.cover.height} alt="" loading="lazy" decoding="async" />
          <span className={styles.text}>
            <CatalogBadge category={c.category} size="xs" />
            <span className={styles.title}>{c.title}</span>
            <span className={styles.meta}>
              {period} · {c.pageCount} {c.pageCount === 1 ? "stran" : "strani"}
            </span>
            {c.historical ? <span className={styles.tag}>Za shranjene izdelke</span> : extra && <span className={`${styles.tag} ${styles.extra}`}>{extra}</span>}
          </span>
        </button>
      </li>
    );
  };
  return (
    <div className={styles.root}>
      <h3 className={styles.heading}>Katalogi</h3>
      <ul className={styles.list}>{current.map(row)}</ul>
      {earlier.length > 0 && (
        <>
          <h3 className={styles.heading}>Pretekli katalogi</h3>
          <ul className={styles.list}>{earlier.map(row)}</ul>
        </>
      )}
    </div>
  );
}
