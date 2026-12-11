"use client";
import { useCallback, useId, useReducer, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { getProduct } from "@/lib/catalog";
import { isDemoFeatureEnabled, isStoreFinderEnabled } from "@/lib/features";
import { useHasCurrentOffers } from "@/lib/useHasCurrentOffers";
import { useRetentionNotice, useTestClockLabel } from "@/lib/useReferenceDay";
import { DemoBadge } from "../ui/DemoBadge";
import { ProductSheet } from "../collection/ProductSheet";
import { NearestStoreCard } from "../chat/demo/NearestStoreCard";
import { ProductCard } from "../product/ProductCard";
import { ProductMiniCard } from "../product/ProductMiniCard";
import { ForYouSection } from "../personalization/ForYouSection";
import { useStore } from "@/lib/store/store";
import { useWorkspace } from "@/lib/useDesktopWorkspace";
import { useCarouselArrows } from "@/lib/useCarouselArrows";
import { CarouselArrow } from "../ui/CarouselArrow";
import { Icon, type IconName } from "../ui/Icon";
import { CatalogCarousel } from "./CatalogCarousel";
import { CategorySheet } from "./CategorySheet";
import { ItemPanel } from "./ItemPanel";
import { homeReducer, initialHomeState, railItems, railTitle, topItems, type CategoryKey, type TopMode } from "./homeState";
import styles from "./HomeView.module.css";
import { HomeComposer } from "./HomeComposer";

const SEGMENTS: { mode: TopMode; label: string; icon: IconName }[] = [
  { mode: "catalogs", label: "Katalogi", icon: "leaflet" },
  { mode: "products", label: "Izdelki", icon: "grid" },
];

/**
 * `/domov`: three fixed zones. TOP (one bounded box shared by the catalog carousel and the product list,
 * with the vertical Katalogi / Izdelki control rail on its right), MIDDLE (chat input + four actions) and BOTTOM (product rail).
 * Content changes never change any zone's size, so the middle and bottom never move.
 * What the list and the rail show is derived from one `homeReducer` state (see homeState.ts).
 */
export function HomeView() {
  const [state, dispatch] = useReducer(homeReducer, initialHomeState);
  const [sheetId, setSheetId] = useState<string | null>(null);
  const [storeOpen, setStoreOpen] = useState(false);
  const [categoriesOpen, setCategoriesOpen] = useState(false);
  // S8 desktop workspace keeps Domov mounted in its side panel across routes: leaving the page (e.g. "Poglej v SPAR
  // katalogu" in a sheet) closes its sheets. On phones Domov unmounts on navigation, so this never fires there.
  const pathname = usePathname();
  const [seenPath, setSeenPath] = useState(pathname);
  if (seenPath !== pathname) {
    setSeenPath(pathname);
    setSheetId(null);
    setStoreOpen(false);
    setCategoriesOpen(false);
  }
  const topRef = useRef<HTMLElement>(null);
  const uid = useId();
  const tabId = (mode: TopMode) => `${uid}-tab-${mode}`;
  const panelId = `${uid}-panel`;
  // S9: in the docked desktop workspace's Domov pane (>= 1280 px) the product rail gets the same prev/next arrows as the
  // chat carousel (shared hook + button). Phones, tablets (the `/domov` page) and the 1024-1279 overlay panel render the
  // rail exactly as before.
  const { docked: railArrowsOn } = useWorkspace();
  const railArrows = useCarouselArrows(railArrowsOn);
  const railId = `${uid}-rail-list`;

  const rail = railItems(state);
  const sheetProduct = sheetId ? getProduct(sheetId) : undefined;
  const closeSheet = useCallback(() => setSheetId(null), []);
  const closeStore = useCallback(() => setStoreOpen(false), []);
  const closeCategories = useCallback(() => setCategoriesOpen(false), []);
  const products = state.topMode === "products";
  // S7 clock: "today" is the server day handed down by the shell (ServerDayProvider), identical in SSR and hydration.
  // When no catalog offer is shoppable today, say so instead of showing expired prices as current.
  const noOffers = useHasCurrentOffers() === false;
  // Catalog retention (client-testing policy): one discreet notice once retained catalogs are past their printed validity.
  const retention = useRetentionNotice();
  const demoDate = useTestClockLabel();
  const storesOn = isDemoFeatureEnabled("stores") || isStoreFinderEnabled();
  const savedIds = useStore().saved.map((s) => s.productId);

  const setMode = (mode: TopMode) => dispatch({ type: "setTopMode", mode });
  const pickCategory = (category: CategoryKey) => {
    setCategoriesOpen(false);
    dispatch({ type: "selectCategory", category });
  };

  const onTabKey = (e: React.KeyboardEvent) => {
    if (!["ArrowUp", "ArrowDown", "ArrowRight", "ArrowLeft"].includes(e.key)) return;
    e.preventDefault();
    const next: TopMode = state.topMode === "catalogs" ? "products" : "catalogs";
    setMode(next);
    document.getElementById(tabId(next))?.focus();
  };

  const viewAll = () => {
    dispatch({ type: "viewAll" });
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    window.requestAnimationFrame(() => topRef.current?.scrollIntoView({ block: "nearest", behavior: reduced ? "auto" : "smooth" }));
  };

  return (
    <div className={styles.home} data-home-root>
      <div className={styles.column}>
        {demoDate && (
          <p className={styles.demoDate} data-testid="demo-date">
            <DemoBadge label={demoDate} title="Testni način: strežnik uporablja nastavljen datum namesto današnjega." />
          </p>
        )}
        <section ref={topRef} className={styles.top} aria-label="Katalogi in izdelki" data-home-zone="top">
          {/* One box, one height, for both modes. */}
          <div id={panelId} role="tabpanel" aria-labelledby={tabId(state.topMode)} className={styles.topBox}>
            {products ? (
              <ItemPanel state={state} ids={topItems(state)} onCategory={pickCategory} onSelect={setSheetId} />
            ) : (
              <div className={styles.fade}>
                <CatalogCarousel />
              </div>
            )}
          </div>

          {/* Narrow icon-only control rail on the far right, same position in both modes. */}
          <div className={styles.segments} role="tablist" aria-label="Prikaz" aria-orientation="vertical" onKeyDown={onTabKey}>
            {SEGMENTS.map((s) => {
              const selected = state.topMode === s.mode;
              return (
                <button
                  key={s.mode}
                  id={tabId(s.mode)}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-controls={panelId}
                  tabIndex={selected ? 0 : -1}
                  aria-label={s.label}
                  title={s.label}
                  className={styles.segment}
                  onClick={() => setMode(s.mode)}
                >
                  <Icon name={s.icon} size={18} strokeWidth={2} />
                </button>
              );
            })}
          </div>
        </section>

        <section className={styles.sparko} aria-label="Vprašaj Sparka">
          <div className={styles.composerRow} data-home-zone="composer">
            <HomeComposer />
          </div>
          <div className={styles.actions} data-home-zone="actions">
            <ActionButton icon="percent" label="Kaj je najbolj znižano" pressed={products && state.activeDiscovery === "discounts"} onClick={() => dispatch({ type: "discover", discovery: "discounts" })} />
            <ActionButton icon="list" label="Poglej izdelke po kategoriji" pressed={products && state.activeDiscovery === "category"} haspopup onClick={() => setCategoriesOpen(true)} />
            <ActionButton icon="star" label="Kaj je novega v katalogu" pressed={products && state.activeDiscovery === "new"} onClick={() => dispatch({ type: "discover", discovery: "new" })} />
            {storesOn && <ActionButton icon="pin" label="Kje je najbližji SPAR" haspopup onClick={() => setStoreOpen(true)} />}
          </div>
        </section>

        <section className={styles.railSection} aria-labelledby={`${uid}-rail`} data-home-zone="bottom">
          <div className={styles.railHead}>
            <h2 id={`${uid}-rail`} className={styles.railTitle}>
              {railTitle(state)}
            </h2>
            <button type="button" className={styles.viewAll} onClick={viewAll}>
              Poglej vse
              <Icon name="arrow-right" size={16} strokeWidth={2.2} />
            </button>
          </div>
          {noOffers && (
            <p className={styles.railEmpty} data-testid="home-no-offers" role="status">
              Trenutno ni aktivnih ponudb. Pretekle kataloge si lahko še vedno ogledaš med katalogi zgoraj.
            </p>
          )}
          {!noOffers && retention && (
            <p className={styles.railEmpty} data-testid="retention-notice" role="note">
              {retention}
            </p>
          )}
          {/* S9: docked workspace only, the prev/next arrows sit beside the cards (left and right, vertically centred),
              like the chat carousel; elsewhere the wrapper is a plain block and the rail scrolls as before. */}
          <div className={styles.railTrack} data-arrows={railArrowsOn || undefined}>
            {railArrowsOn && <CarouselArrow dir="prev" state={railArrows.state} onPage={railArrows.page} controls={railId} />}
            <ul
              ref={railArrowsOn ? railArrows.ref : undefined}
              id={railArrowsOn ? railId : undefined}
              className={styles.rail}
              key={`${railTitle(state)}|${rail.length}|${rail[0]}`}
              data-testid="home-rail"
            >
              {rail.map((id) => (
                <li key={id} className={styles.railItem}>
                  <ProductMiniCard rail productId={id} onSelect={() => setSheetId(id)} />
                </li>
              ))}
            </ul>
            {railArrowsOn && <CarouselArrow dir="next" state={railArrows.state} onPage={railArrows.page} controls={railId} />}
          </div>
        </section>

        {/* S7 personalization: renders nothing unless the switch is on AND this user opted in. */}
        <ForYouSection
          surface={products && state.activeDiscovery === "discounts" ? "discounts" : products && state.activeDiscovery === "new" ? "new_catalogs" : "home"}
          savedIds={savedIds}
          excludeIds={rail}
          onSelect={setSheetId}
        />
      </div>

      <ProductSheet open={!!sheetProduct} onClose={closeSheet} label={sheetProduct ? `${sheetProduct.name}, ${sheetProduct.packSize}` : ""}>
        {sheetProduct && <ProductCard productId={sheetProduct.id} headingLevel={2} />}
      </ProductSheet>
      {storesOn && (
        <ProductSheet open={storeOpen} onClose={closeStore} label="Najbližji SPAR">
          <NearestStoreCard />
        </ProductSheet>
      )}
      <CategorySheet open={categoriesOpen} onClose={closeCategories} selected={products && state.activeDiscovery === "category" ? state.activeCategory : null} onPick={pickCategory} />
    </div>
  );
}

function ActionButton({ icon, label, pressed, haspopup, onClick }: { icon: IconName; label: string; pressed?: boolean; haspopup?: boolean; onClick: () => void }) {
  return (
    <button type="button" className={styles.action} aria-pressed={pressed} aria-haspopup={haspopup ? "dialog" : undefined} onClick={onClick}>
      <span className={styles.actionIcon}>
        <Icon name={icon} size={20} strokeWidth={2.2} />
      </span>
      <span className={styles.actionLabel}>{label}</span>
      <Icon name="chevron-right" size={18} className={styles.chevron} />
    </button>
  );
}
