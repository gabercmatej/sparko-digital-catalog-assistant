"use client";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  defaultLeaflet,
  leafletShortTitle,
  formatShortDate,
  formatPrice,
  getViewerCatalog,
  getOffer,
  getViewerPage,
  getPlacementsForProduct,
  getPlacementsOnPage,
  getProduct,
  placements as allPlacements,
  primaryCatalog,
} from "@/lib/catalog";
import { isUserFacingCatalog } from "@/lib/catalogRetention";
import { gateQuery, isDesktopWorkspaceEnabled } from "@/lib/desktopWorkspace";
import { pdfSizeLabel } from "@/config/pdfSizes";
import { catalogValidity } from "@/lib/offerStatus";
import { useStore } from "@/lib/store/store";
import { ProductCard } from "../product/ProductCard";
import { DemoBadge } from "../ui/DemoBadge";
import { Icon } from "../ui/Icon";
import { PageViewer, type OverlayItem, type ViewerControls } from "./PageViewer";
import { CatalogPicker } from "./CatalogPicker";
import { CatalogBadge } from "./CatalogBadge";
import { PagePicker } from "./PagePicker";
import { Sheet } from "./Sheet";
import { adjacentPage, allPageIndexes, leafletQuery, nearestPage, pagesWithProducts, parsePageParam } from "./pages";
import styles from "./LeafletView.module.css";

const EMAIL_PLACEHOLDER = "Pošiljanje PDF-ja na e-pošto bo na voljo v prihodnji različici.";

type Nav = { page: number; token: number; target: string | null };

const productIdForOffer = (offerId: string) => getOffer(offerId)?.productId;

function pageLabelFor(index: number, catalogId: string): string {
  const p = getViewerPage(index, catalogId);
  const base = `PDF-stran ${index + 1}`;
  return p?.printedPageLabel ? `${base} (tiskana stran ${p.printedPageLabel})` : base;
}

/** A leaflet the viewer may open: a known catalog that is user-facing now (never a historical/non-retained one). */
function isOpenable(id: string | undefined): id is string {
  return !!id && !!getViewerCatalog(id) && isUserFacingCatalog(id);
}

/**
 * The catalog a URL asks for when that catalog exists but is no longer offered (historical or not retained: old
 * product/chat links, S6 limitation d-5). The viewer then shows "Katalog ni več na voljo" instead of silently opening
 * another catalog. Unknown ids are not "unavailable": they fall back to the default leaflet as before.
 */
export function unavailableCatalogFromParams(sp: URLSearchParams): string | null {
  const izdelek = sp.get("izdelek");
  const own = izdelek && getProduct(izdelek) ? getPlacementsForProduct(izdelek)[0]?.catalogId : undefined;
  if (own && getViewerCatalog(own)) return isOpenable(own) ? null : own;
  const kat = sp.get("katalog");
  return kat && getViewerCatalog(kat) && !isOpenable(kat) ? kat : null;
}

/**
 * Active catalog from the URL: `katalog` (unknown/missing = the first Home leaflet); a valid `izdelek` wins over it,
 * so a product link always opens the catalog the product is printed in. `moji=1` without `katalog` (links from
 * before V3) opens the primary product catalog: the default leaflet may carry no saved products to filter.
 * Only user-facing catalogs are returned; LeafletView renders the unavailable state for the others first.
 */
function catalogIdFromParams(sp: URLSearchParams): string {
  const izdelek = sp.get("izdelek");
  const own = izdelek && getProduct(izdelek) ? getPlacementsForProduct(izdelek)[0]?.catalogId : undefined;
  if (isOpenable(own)) return own;
  const kat = sp.get("katalog");
  const fallback = sp.get("moji") === "1" && !defaultLeaflet.interactive ? primaryCatalog.id : defaultLeaflet.id;
  return isOpenable(kat ?? undefined) ? kat! : fallback;
}

/** Resolve the initial catalog/page/target from the URL. `pendingMine` = wait for hydration to pick the first saved page. */
function initialFromParams(sp: URLSearchParams): { catalogId: string; nav: Nav; pendingMine: boolean; mine: boolean } {
  const catalogId = catalogIdFromParams(sp);
  const cat = getViewerCatalog(catalogId)!;
  const stran = parsePageParam(sp.get("stran"), cat.pageCount);
  const izdelek = sp.get("izdelek");
  const mine = sp.get("moji") === "1";
  const targetPlacements = izdelek && getProduct(izdelek) ? getPlacementsForProduct(izdelek).filter((pl) => pl.catalogId === catalogId) : [];
  let page = stran;
  if (page === null && targetPlacements.length) page = targetPlacements[0].pdfPageIndex;
  const pendingMine = page === null && mine;
  if (page === null) page = [...cat.pages].sort((a, b) => a.pdfPageIndex - b.pdfPageIndex)[0]?.pdfPageIndex ?? 0;
  const target = izdelek && targetPlacements.some((pl) => pl.pdfPageIndex === page) ? izdelek : null;
  return { catalogId, nav: { page, token: 0, target }, pendingMine, mine };
}

const SWIPE_HINT_KEY = "sparko:swipeHintSeen";
/** Fallback when sessionStorage is unavailable: show at most once per page load. */
let swipeHintClaimedInMemory = false;

/** True exactly once per browser session (first leaflet open); marks the hint as seen. Never on the desktop workspace
 *  (mouse + keyboard: there is nothing to swipe), and the flag stays unclaimed there. */
function claimSwipeHint(): boolean {
  if (isDesktopWorkspaceEnabled() && window.matchMedia(gateQuery()).matches) return false;
  try {
    if (window.sessionStorage.getItem(SWIPE_HINT_KEY)) return false;
    window.sessionStorage.setItem(SWIPE_HINT_KEY, "1");
    return true;
  } catch {
    if (swipeHintClaimedInMemory) return false;
    swipeHintClaimedInMemory = true;
    return true;
  }
}

type HintPhase = "off" | "pre" | "in" | "out" | "leaving";
const HINT_FADE_IN_MS = 300;
const HINT_HOLD_MS = 2700; // fully visible until ~3 s after opening
const HINT_TOTAL_MS = 3500; // incl. the 0.5 s fade-out
const HINT_DISMISS_MS = 150;

/**
 * First-open gesture hint: a semi-transparent grey layer over the whole leaflet with a large centred
 * swipe gesture and copy. Fades in, stays ~3 s and fades out. Purely visual (aria-hidden,
 * pointer-events: none) and dismissed instantly on any interaction with the leaflet (pointer, touch,
 * wheel, keys or a page change).
 */
function SwipeHint({ areaRef, navToken }: { areaRef: RefObject<HTMLDivElement | null>; navToken: number }) {
  const [phase, setPhase] = useState<HintPhase>("off");
  const [startToken] = useState(navToken);
  const active = phase !== "off";
  // Claimed once per mount (a ref survives the dev-mode double effect run).
  const claimed = useRef<boolean | null>(null);

  useEffect(() => {
    if (claimed.current === null) claimed.current = claimSwipeHint();
    if (!claimed.current) return;
    let raf2 = 0;
    // Render at opacity 0 first, then switch to "in" on a later frame so the fade-in transition runs.
    const raf1 = requestAnimationFrame(() => {
      setPhase("pre");
      raf2 = requestAnimationFrame(() => setPhase("in"));
    });
    const tOut = window.setTimeout(() => setPhase((p) => (p === "in" || p === "pre" ? "out" : p)), HINT_FADE_IN_MS + HINT_HOLD_MS);
    const tEnd = window.setTimeout(() => setPhase("off"), HINT_TOTAL_MS);
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      window.clearTimeout(tOut);
      window.clearTimeout(tEnd);
    };
  }, []);

  const dismiss = useCallback(() => {
    setPhase((p) => (p === "off" || p === "leaving" ? p : "leaving"));
  }, []);

  useEffect(() => {
    if (phase !== "leaving") return;
    const t = window.setTimeout(() => setPhase("off"), HINT_DISMISS_MS);
    return () => window.clearTimeout(t);
  }, [phase]);

  // Paging by any means (arrows, swipe, picker, URL) hides it right away.
  if (active && phase !== "leaving" && navToken !== startToken) dismiss();

  useEffect(() => {
    if (!active) return;
    const area = areaRef.current;
    const opts = { capture: true, passive: true } as const;
    area?.addEventListener("pointerdown", dismiss, opts);
    area?.addEventListener("touchstart", dismiss, opts);
    area?.addEventListener("wheel", dismiss, opts);
    window.addEventListener("keydown", dismiss, opts);
    return () => {
      area?.removeEventListener("pointerdown", dismiss, opts);
      area?.removeEventListener("touchstart", dismiss, opts);
      area?.removeEventListener("wheel", dismiss, opts);
      window.removeEventListener("keydown", dismiss, opts);
    };
  }, [active, areaRef, dismiss]);

  if (!active) return null;
  return (
    <div className={styles.swipeHint} data-phase={phase} aria-hidden="true" data-testid="swipe-hint">
      <div className={styles.swipeHintGesture}>
        <Icon name="chevron-left" size={34} strokeWidth={2.6} />
        <span className={styles.swipeHintTrack}>
          <span className={styles.swipeHintDot} />
        </span>
        <Icon name="chevron-right" size={34} strokeWidth={2.6} />
      </div>
      <p className={styles.swipeHintText}>Podrsaj levo ali desno za ogled kataloga</p>
    </div>
  );
}

/**
 * Interactive SPAR leaflet: swipe left/right through the original pages, each fitted whole into the
 * available area (no vertical scrolling). One compact toolbar: "Moj katalog" page filter, page picker,
 * PDF actions. Saved products get a green overlay; tapping a product box opens its card.
 */
export function LeafletView() {
  const sp = useSearchParams();
  const gone = unavailableCatalogFromParams(sp);
  return gone ? <CatalogUnavailable /> : <LeafletViewer />;
}

/** A link to a catalog that is no longer offered (S6 d-5): say so; never open a different catalog in its place. */
function CatalogUnavailable() {
  return (
    <div className={styles.root}>
      <div className={styles.missing} role="status" data-testid="catalog-unavailable">
        <Icon name="leaflet" size={28} />
        <strong>Katalog ni več na voljo</strong>
        <span>Ta katalog ni več med aktualnimi katalogi. Odpri aktualne kataloge na začetni strani.</span>
        <Link href="/letak">Odpri aktualni katalog</Link>
      </div>
    </div>
  );
}

function LeafletViewer() {
  const sp = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const store = useStore();
  const qs = sp.toString();

  const [init] = useState(() => initialFromParams(new URLSearchParams(qs)));
  const [catalogId, setCatalogId] = useState(init.catalogId);
  const catalog = getViewerCatalog(catalogId)!;
  const pdfSize = pdfSizeLabel(catalog.id);
  const pdfLabel = pdfSize ? `Izvirni PDF (${pdfSize})` : "Izvirni PDF";
  const [nav, setNav] = useState<Nav>(init.nav);
  const [pendingMine, setPendingMine] = useState(init.pendingMine);
  const [filterOn, setFilterOn] = useState(init.mine);
  const [filterNotice, setFilterNotice] = useState<string | null>(null);
  const [lastQs, setLastQs] = useState(qs);
  const [issued, setIssued] = useState<string[]>([]);
  const [sheet, setSheet] = useState<{ productId: string; offerId: string } | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [catalogsOpen, setCatalogsOpen] = useState(false);
  const [emailOpen, setEmailOpen] = useState(false);
  // Zoom level reported by the viewer, tagged with the navigation token it belongs to.
  const [zoom, setZoom] = useState({ token: 0, scale: 1 });
  const viewerRef = useRef<ViewerControls>(null);
  const viewerAreaRef = useRef<HTMLDivElement>(null);

  // Handled highlight nonces live here (survive per-page remounts of the viewer). The nonce that
  // was already in the store when the leaflet opened is covered by the page-open pulse.
  const handledNonces = useRef<Set<number>>(new Set(store.highlight ? [store.highlight.nonce] : []));
  const claimNonce = useCallback((n: number) => {
    if (handledNonces.current.has(n)) return false;
    handledNonces.current.add(n);
    return true;
  }, []);

  const savedIds = useMemo(() => store.saved.map((s) => s.productId), [store.saved]);
  const savedSet = useMemo(() => new Set(savedIds), [savedIds]);
  const savedPages = useMemo(
    () =>
      pagesWithProducts(
        savedIds,
        allPlacements.filter((pl) => pl.catalogId === catalogId),
        productIdForOffer,
      ),
    [savedIds, catalogId],
  );
  const hydrated = store.hydrated;

  // ---------------------------------------------------------------- render-time state adjustments

  // moji=1 without a page: once saved state is known, start at the first page with saved products.
  if (pendingMine && hydrated) {
    setPendingMine(false);
    if (savedPages.length) setNav((n) => ({ page: savedPages[0], token: n.token + 1, target: null }));
  }

  // Filter on but nothing saved any more (e.g. the last item was removed on a filtered page):
  // stay on the page, switch the filter off and explain.
  if (hydrated && filterOn && savedPages.length === 0) {
    setFilterOn(false);
    setFilterNotice(
      savedIds.length === 0
        ? "Moj katalog je prazen, zato filter ni več vklopljen. Prikazane so vse strani."
        : `V katalogu ${catalog.title} nimaš izdelkov, zato filter ni vklopljen. Prikazane so vse strani.`,
    );
  }

  // External URL change (not one we issued) → follow it.
  if (qs !== lastQs) {
    setLastQs(qs);
    if (!issued.includes(qs)) {
      const params = new URLSearchParams(qs);
      const kat = catalogIdFromParams(params);
      const p = parsePageParam(params.get("stran"), getViewerCatalog(kat)!.pageCount);
      const iz = params.get("izdelek");
      const target = iz && getPlacementsForProduct(iz).some((pl) => pl.catalogId === kat && pl.pdfPageIndex === (p ?? -1)) ? iz : null;
      if (kat !== catalogId) {
        setCatalogId(kat);
        setNav((n) => ({ page: p ?? 0, token: n.token + 1, target }));
      } else if (p !== null && (p !== nav.page || (iz && iz !== nav.target))) {
        setNav((n) => ({ page: p, token: n.token + 1, target }));
      }
    }
  }

  const filterActive = filterOn && savedPages.length > 0;
  const visible = filterActive ? savedPages : allPageIndexes(catalog.pageCount);
  const page = getViewerPage(nav.page, catalogId);
  const prevPage = adjacentPage(nav.page, visible, -1);
  const nextPage = adjacentPage(nav.page, visible, 1);
  const onFilteredPageWithoutSaved = filterActive && !savedPages.includes(nav.page);

  // ---------------------------------------------------------------- navigation

  const replaceUrl = useCallback(
    (pageIndex: number, mine: boolean) => {
      const q = leafletQuery(pageIndex, { mine, catalogId });
      setIssued((list) => [...list.slice(-19), q.slice(1)]);
      router.replace(`${pathname}${q}`, { scroll: false });
    },
    [router, pathname, catalogId],
  );

  const goTo = useCallback(
    (pageIndex: number, opts: { mine?: boolean } = {}) => {
      setNav((n) => ({ page: pageIndex, token: n.token + 1, target: null }));
      setFilterNotice(null);
      replaceUrl(pageIndex, opts.mine ?? filterActive);
    },
    [replaceUrl, filterActive],
  );

  const goNext = useCallback(() => {
    if (nextPage !== null) goTo(nextPage);
  }, [nextPage, goTo]);
  const goPrev = useCallback(() => {
    if (prevPage !== null) goTo(prevPage);
  }, [prevPage, goTo]);

  // Catalog switch: page 1 of the other catalog (its first saved page when "Moje strani" is on and it has some).
  const switchCatalog = (id: string) => {
    if (id === catalogId) return;
    const pagesThere = pagesWithProducts(
      savedIds,
      allPlacements.filter((pl) => pl.catalogId === id),
      productIdForOffer,
    );
    const mine = filterOn && pagesThere.length > 0;
    const pageIndex = mine ? pagesThere[0] : 0;
    const q = leafletQuery(pageIndex, { mine, catalogId: id });
    setIssued((list) => [...list.slice(-19), q.slice(1)]);
    setCatalogId(id);
    setNav((n) => ({ page: pageIndex, token: n.token + 1, target: null }));
    setFilterNotice(null);
    setSheet(null);
    router.replace(`${pathname}${q}`, { scroll: false });
  };

  const toggleFilter = () => {
    if (!hydrated || savedPages.length === 0) return;
    const next = !filterOn;
    setFilterOn(next);
    setFilterNotice(null);
    if (next && !savedPages.includes(nav.page)) {
      const target = nearestPage(nav.page, savedPages);
      if (target !== null) {
        goTo(target, { mine: true });
        return;
      }
    }
    replaceUrl(nav.page, next);
  };

  // Keyboard paging (←/→) when no dialog is open and focus is not in a text field.
  const anyModal = sheet !== null || pickerOpen || emailOpen || catalogsOpen;
  useEffect(() => {
    if (anyModal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable)) return;
      if (e.key === "ArrowRight") goNext();
      else if (e.key === "ArrowLeft") goPrev();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [anyModal, goNext, goPrev]);

  // Preload only the neighbouring page images.
  useEffect(() => {
    for (const idx of [prevPage, nextPage]) {
      const p = idx === null ? undefined : getViewerPage(idx, catalogId);
      if (p) {
        const img = new Image();
        img.decoding = "async";
        img.src = p.image.src;
      }
    }
  }, [prevPage, nextPage, catalogId]);

  // ---------------------------------------------------------------- page data

  const pagePlacements = useMemo(() => getPlacementsOnPage(nav.page, catalogId), [nav.page, catalogId]);
  const items: OverlayItem[] = pagePlacements.flatMap((pl) => {
    const offer = getOffer(pl.offerId);
    const product = offer && getProduct(offer.productId);
    if (!offer || !product) return [];
    const saved = savedSet.has(product.id);
    return [
      {
        placementId: pl.id,
        productId: product.id,
        bbox: pl.bbox,
        saved,
        label: `${product.name}${product.packSize ? `, ${product.packSize}` : ""}, ${formatPrice(offer.priceCents)} – ${saved ? "v Mojem katalogu" : "ni v Mojem katalogu"}. Odpri podrobnosti.`,
      },
    ];
  });

  const openPlacement = (placementId: string) => {
    const pl = pagePlacements.find((p) => p.id === placementId);
    const offer = pl && getOffer(pl.offerId);
    if (offer) setSheet({ productId: offer.productId, offerId: offer.id });
  };

  const onScaleChange = useCallback((scale: number) => setZoom({ token: nav.token, scale }), [nav.token]);
  const zoomScale = zoom.token === nav.token ? zoom.scale : 1;

  const onSwipe = useCallback((dir: "next" | "prev") => (dir === "next" ? goNext() : goPrev()), [goNext, goPrev]);

  const validityNow = catalogValidity(catalog);
  const catalogExpired = validityNow.state === "expired";
  const pageLabel = pageLabelFor(nav.page, catalogId);
  const position = filterActive && savedPages.includes(nav.page) ? `${savedPages.indexOf(nav.page) + 1}/${savedPages.length}` : null;
  const filterDisabled = !hydrated || savedPages.length === 0;
  // A catalog without placed products simply shows its pages.
  const filterHelp = catalog.interactive ? "Najprej dodaj izdelek v Moj katalog." : "V tem katalogu ni označenih izdelkov; listaš lahko po straneh.";

  return (
    <div className={styles.root}>
      <h1 className="sr-only">{catalog.title}</h1>
      <div className={styles.catalogBar}>
        <button
          type="button"
          className={styles.catalogBtn}
          onClick={() => setCatalogsOpen(true)}
          aria-haspopup="dialog"
          aria-label={`Katalog: ${catalog.title}. Izberi drug katalog`}
          data-testid="catalog-switch"
          data-catalog-id={catalog.id}
        >
          <CatalogBadge category={catalog.category} />
          <span className={styles.catalogTitle} data-testid="catalog-title">
            {leafletShortTitle(catalog)}
          </span>
          <Icon name="chevron-down" size={16} />
        </button>
        <span className={styles.validityWrap}>
          {/* Same wording as the catalog picker: a catalog no longer valid on the real date is marked, never shown as current. */}
          {catalogExpired && (
            <span className={styles.expired} data-testid="catalog-expired">
              {validityNow.retained ? validityNow.extra : "Pretekli katalog"}
            </span>
          )}
          <span className={styles.validity} data-testid="catalog-validity" title={catalog.validityNote ?? undefined}>
            {formatShortDate(catalog.validFrom)} – {formatShortDate(catalog.validTo)}
          </span>
        </span>
      </div>
      <div className={styles.toolbar}>
        <button
          type="button"
          role="switch"
          aria-checked={filterActive}
          aria-label="Samo strani z mojimi izdelki"
          aria-describedby={filterDisabled && hydrated ? "leaflet-filter-helper leaflet-filter-help" : "leaflet-filter-helper"}
          title={filterDisabled && hydrated ? filterHelp : "Samo strani z mojimi izdelki"}
          className={styles.switchBtn}
          onClick={toggleFilter}
          disabled={filterDisabled}
          data-testid="filter-toggle"
        >
          <span className={styles.switchTrack} data-on={filterActive || undefined} aria-hidden="true">
            <span className={styles.switchThumb} />
          </span>
          <span className={styles.switchText}>
            <span className={styles.switchLabel} aria-hidden="true">
              Moje strani
            </span>
            <span id="leaflet-filter-helper" className={styles.switchHelper} data-testid="filter-helper">
              Samo strani s tvojimi izdelki
            </span>
          </span>
        </button>
        {filterDisabled && hydrated && (
          <span id="leaflet-filter-help" className="sr-only">
            {filterHelp}
          </span>
        )}
        <button type="button" className={styles.pickerBtn} onClick={() => setPickerOpen(true)} aria-haspopup="dialog" aria-label={`${pageLabel} od ${catalog.pageCount}. Izberi stran`}>
          <span className={styles.pageIndicator} aria-live="polite" data-testid="page-indicator">
            {nav.page + 1} / {catalog.pageCount}
            {position && <span className={styles.printed}> · moje {position}</span>}
          </span>
          <Icon name="chevron-down" size={16} />
        </button>
        <div className={styles.tools}>
          <a href={catalog.pdfUrl} target="_blank" rel="noopener" className="icon-btn" aria-label={pdfLabel} title={pdfLabel} data-testid="pdf-link">
            <Icon name="external" size={20} />
          </a>
          <button type="button" className="icon-btn" onClick={() => setEmailOpen(true)} aria-haspopup="dialog" aria-label="Pošlji PDF na e-pošto" title="Pošlji PDF na e-pošto">
            <Icon name="mail" size={20} />
          </button>
        </div>
      </div>

      <div className={styles.viewer} ref={viewerAreaRef}>
        {page ? (
          <PageViewer
            key={nav.token}
            page={page}
            pageLabel={pageLabel}
            items={items}
            targetProductId={nav.target}
            hydrated={hydrated}
            highlight={store.highlight}
            claimNonce={claimNonce}
            onOpenPlacement={openPlacement}
            onSwipe={onSwipe}
            canSwipe={{ next: nextPage !== null, prev: prevPage !== null }}
            onScaleChange={onScaleChange}
            ref={viewerRef}
          />
        ) : (
          <div className={styles.missing} role="status">
            <Icon name="leaflet" size={28} />
            <strong>Stran ni na voljo</strong>
            <span>{pageLabel} v tej demo različici še ni pripravljena. Odpri izvirni PDF ali izberi drugo stran.</span>
          </div>
        )}
        {prevPage !== null && (
          <button type="button" className={`${styles.navBtn} ${styles.navPrev}`} onClick={goPrev} aria-label="Prejšnja stran">
            <Icon name="chevron-left" size={22} strokeWidth={2.2} />
          </button>
        )}
        {nextPage !== null && (
          <button type="button" className={`${styles.navBtn} ${styles.navNext}`} onClick={goNext} aria-label="Naslednja stran">
            <Icon name="chevron-right" size={22} strokeWidth={2.2} />
          </button>
        )}
        {zoomScale > 1.01 && (
          <button type="button" className={styles.zoomReset} onClick={() => viewerRef.current?.reset()} aria-label="Pomanjšaj na celo stran">
            <Icon name="zoom-out" size={16} />
            <span>{Math.round(zoomScale * 10) / 10}×</span>
          </button>
        )}
        <SwipeHint areaRef={viewerAreaRef} navToken={nav.token} />
        {(filterNotice || onFilteredPageWithoutSaved) && (
          <p className={styles.notice} role="status">
            {filterNotice ?? "Na tej strani ni več izdelkov iz Mojega kataloga. Puščici vodita na strani z mojimi izdelki."}
          </p>
        )}
      </div>

      <Sheet open={sheet !== null} onClose={() => setSheet(null)} title="Izdelek iz letaka">
        {sheet && <ProductCard productId={sheet.productId} offerId={sheet.offerId} showLeaflet={false} headingLevel={3} />}
      </Sheet>

      <Sheet open={catalogsOpen} onClose={() => setCatalogsOpen(false)} title="Izberi katalog">
        <CatalogPicker
          current={catalogId}
          onPick={(id) => {
            setCatalogsOpen(false);
            switchCatalog(id);
          }}
        />
      </Sheet>

      <Sheet open={pickerOpen} onClose={() => setPickerOpen(false)} title={filterActive ? "Strani z mojimi izdelki" : "Izberi stran"}>
        <PagePicker
          catalogId={catalogId}
          pages={visible}
          current={nav.page}
          savedPages={savedPages}
          onPick={(idx) => {
            setPickerOpen(false);
            if (idx !== nav.page) goTo(idx);
          }}
        />
      </Sheet>

      <Sheet
        open={emailOpen}
        onClose={() => setEmailOpen(false)}
        title="Pošlji PDF na e-pošto"
        variant="dialog"
        hideTitle
        footer={
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setEmailOpen(false)} data-autofocus>
            Zapri
          </button>
        }
      >
        {/* S7 final item 7: the e-mail action is not implemented; the dialog is a labelled demo placeholder (the button
            stays so the toolbar layout is unchanged on every viewport). */}
        <p className={styles.dialogText}>
          <DemoBadge title="Predogled: pošiljanje po e-pošti še ne deluje." /> {EMAIL_PLACEHOLDER}
        </p>
      </Sheet>
    </div>
  );
}
