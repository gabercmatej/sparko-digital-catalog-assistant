"use client";
/**
 * Real "Najbližji SPAR" finder over the verified store repository (CONTRACTS C3). Shown only with
 * NEXT_PUBLIC_SPARKO_STORE_FINDER on (default OFF, C5).
 *
 * Truthfulness rules:
 *  - location is requested ONLY from the button's click handler, never on mount;
 *  - the position stays in this component (never stored, never sent: navigation links carry no origin);
 *  - distance is straight-line ("zračna razdalja"), there is no travel time;
 *  - when the dataset is incomplete the coverage disclosure and the official locator link are always visible,
 *    and the heading says "najbližja med znanimi preverjenimi lokacijami";
 *  - "odprto" only when hoursStatus() says so; otherwise the official page is linked.
 *
 * Imports the client-safe submodules directly: "@/lib/stores" (index) is a server barrel.
 */
import { useEffect, useId, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { Icon } from "@/components/ui/Icon";
import { formatDistance, matchesFilter, type RankedStore, type StoreFilter } from "@/lib/stores/geo";
import { geoMessage, geoReducer, initialGeoState, requestBrowserPosition } from "@/lib/stores/geolocation";
import { formatRanges, hoursStatus, hoursStatusText, WEEKDAY_LABEL, WEEKDAYS } from "@/lib/stores/hours";
import { appleMapsDirectionsUrl, googleMapsDirectionsUrl, navigatesByAddress } from "@/lib/stores/navigation";
import { getStore, nearestLabel, nearestStores, storeCities, storeCoverage, storesInCity } from "@/lib/stores/repository";
import {
  STORE_FORMAT_LABEL,
  STORE_FORMATS,
  STORE_SERVICE_LABEL,
  STORE_SERVICES,
  type StoreFormat,
  type StoreRecord,
  type StoreService,
} from "@/lib/stores/types";
import styles from "./StoreFinder.module.css";

const RESULT_LIMIT = 5;

/* ------------------------------------------------------------------ clock (client only, minute resolution) */

function subscribeMinute(cb: () => void) {
  const t = setInterval(cb, 30_000);
  return () => clearInterval(t);
}
const minuteSnapshot = () => Math.floor(Date.now() / 60_000);
const serverMinute = () => null;

/** Current minute on the client, null during SSR/hydration (so no "open now" is rendered on the server). */
function useNowMinute(): Date | null {
  const m = useSyncExternalStore(subscribeMinute, minuteSnapshot, serverMinute);
  return m === null ? null : new Date(m * 60_000);
}

/* ------------------------------------------------------------------ preferred store (GET/PUT /api/stores/preferred) */

type PrefState =
  | { status: "loading" }
  | { status: "ready"; storeId: string | null; saving: boolean; error: string | null }
  | { status: "signed_out" }
  | { status: "unavailable" };

function usePreferredStore() {
  const [state, setState] = useState<PrefState>({ status: "loading" });

  useEffect(() => {
    let alive = true;
    fetch("/api/stores/preferred", { cache: "no-store" })
      .then(async (r) => {
        if (!alive) return;
        if (r.status === 401) return setState({ status: "signed_out" });
        if (!r.ok) return setState({ status: "unavailable" });
        const body = (await r.json()) as { storeId?: unknown };
        const id = typeof body.storeId === "string" && getStore(body.storeId) ? body.storeId : null;
        if (alive) setState({ status: "ready", storeId: id, saving: false, error: null });
      })
      .catch(() => alive && setState({ status: "unavailable" }));
    return () => {
      alive = false;
    };
  }, []);

  async function save(storeId: string | null) {
    if (state.status !== "ready") return;
    const previous = state.storeId;
    setState({ status: "ready", storeId: previous, saving: true, error: null });
    try {
      const r = await fetch("/api/stores/preferred", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ storeId }),
      });
      if (!r.ok) throw new Error(String(r.status));
      setState({ status: "ready", storeId, saving: false, error: null });
    } catch {
      // Never pretend it was saved.
      setState({ status: "ready", storeId: previous, saving: false, error: "Izbire ni bilo mogoče shraniti. Poskusi znova." });
    }
  }

  return { state, save };
}

/* ------------------------------------------------------------------ helpers */

function formatDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return `${d}. ${m}. ${y}`;
}

function toggle<T>(list: readonly T[], v: T): T[] {
  return list.includes(v) ? list.filter((x) => x !== v) : [...list, v];
}

/* ------------------------------------------------------------------ store details */

function StoreHoursBlock({ store, now, locatorUrl }: { store: StoreRecord; now: Date | null; locatorUrl: string }) {
  const officialUrl = store.officialUrl ?? locatorUrl;
  const status = now ? hoursStatus(store.hours, now) : null;
  const regular = store.hours?.regular ?? null;
  return (
    <div className={styles.hours}>
      {status && (
        <p className={status.state === "open" ? styles.open : status.state === "closed" ? styles.closed : styles.unknown} data-testid="store-hours-status">
          {hoursStatusText(status)}
          {status.state === "unknown" && (
            <>
              {" · "}
              <a href={officialUrl} target="_blank" rel="noopener noreferrer">
                Preveri na uradni strani
              </a>
            </>
          )}
        </p>
      )}
      {regular ? (
        <details className={styles.week}>
          <summary>Redni delovni čas</summary>
          <dl>
            {WEEKDAYS.map((d) => (
              <div key={d} className={styles.weekRow}>
                <dt>{WEEKDAY_LABEL[d]}</dt>
                <dd>{formatRanges(regular[d])}</dd>
              </div>
            ))}
          </dl>
        </details>
      ) : (
        <p className={styles.muted}>Delovni čas: ni preverjenega podatka.</p>
      )}
    </div>
  );
}

function NavLinks({ store }: { store: StoreRecord }) {
  const google = googleMapsDirectionsUrl(store);
  const apple = appleMapsDirectionsUrl(store);
  if (!google && !apple) return <p className={styles.muted}>Za navigacijo ni dovolj podatkov o naslovu.</p>;
  return (
    <div className={styles.nav}>
      {google && (
        <a className={`btn btn-primary ${styles.navBtn}`} href={google} target="_blank" rel="noopener noreferrer" data-testid="store-nav-google">
          <Icon name="navigation" size={18} strokeWidth={2} />
          <span>Google Zemljevidi</span>
        </a>
      )}
      {apple && (
        <a className={`btn ${styles.navBtn}`} href={apple} target="_blank" rel="noopener noreferrer" data-testid="store-nav-apple">
          <Icon name="map" size={18} strokeWidth={2} />
          <span>Apple Zemljevidi</span>
        </a>
      )}
      {navigatesByAddress(store) && <p className={styles.muted}>Navigacija po naslovu: koordinate trgovine niso preverjene.</p>}
    </div>
  );
}

function StoreItem({
  store,
  distanceM,
  now,
  locatorUrl,
  pref,
  onPrefer,
}: {
  store: StoreRecord;
  distanceM: number | null;
  now: Date | null;
  locatorUrl: string;
  pref: PrefState;
  onPrefer: (id: string | null) => void;
}) {
  const isPreferred = pref.status === "ready" && pref.storeId === store.storeId;
  return (
    <li className={styles.item} data-testid="store-item" data-store-id={store.storeId}>
      <div className={styles.itemHead}>
        <span className={styles.format}>{STORE_FORMAT_LABEL[store.format]}</span>
        <strong className={styles.name}>{store.name}</strong>
        {isPreferred && <span className={styles.badge}>Moja trgovina</span>}
      </div>
      <p className={styles.address}>
        {store.street}, {[store.postalCode, store.city].filter(Boolean).join(" ")}
      </p>
      {distanceM !== null && (
        <p className={styles.distance} data-testid="store-distance">
          Zračna razdalja: {formatDistance(distanceM)}
        </p>
      )}
      <StoreHoursBlock store={store} now={now} locatorUrl={locatorUrl} />
      <p className={styles.services}>
        Storitve:{" "}
        {store.services === null
          ? "ni podatka"
          : store.services.length === 0
            ? "brez navedenih storitev"
            : store.services.map((s) => STORE_SERVICE_LABEL[s]).join(", ")}
      </p>
      <NavLinks store={store} />
      {pref.status === "ready" && (
        <button
          type="button"
          className={`btn ${styles.prefBtn}`}
          disabled={pref.saving}
          aria-pressed={isPreferred}
          onClick={() => onPrefer(isPreferred ? null : store.storeId)}
          data-testid="store-prefer"
        >
          <Icon name="star" size={16} strokeWidth={2} />
          <span>{isPreferred ? "Odstrani kot mojo trgovino" : "Nastavi kot mojo trgovino"}</span>
        </button>
      )}
      <p className={styles.source}>
        Vir: {store.source.note ?? store.source.kind} · preverjeno {formatDate(store.verifiedAt)}
      </p>
    </li>
  );
}

/* ------------------------------------------------------------------ finder */

export function StoreFinder() {
  const uid = useId();
  const coverage = storeCoverage();
  const cities = storeCities();
  const now = useNowMinute();
  const { state: pref, save: savePreferred } = usePreferredStore();

  const [geo, dispatch] = useReducer(geoReducer, initialGeoState);
  const requestSeq = useRef(0);
  const cancelRef = useRef<(() => void) | null>(null);
  const [city, setCity] = useState("");
  const [mode, setMode] = useState<"none" | "location" | "city">("none");
  const [formats, setFormats] = useState<StoreFormat[]>([]);
  const [services, setServices] = useState<StoreService[]>([]);

  useEffect(() => () => cancelRef.current?.(), []);

  const filter: StoreFilter = { formats: formats.length ? formats : undefined, services: services.length ? services : undefined };
  const filtersActive = formats.length > 0 || services.length > 0;

  function locate() {
    cancelRef.current?.();
    setMode("location");
    const id = ++requestSeq.current;
    const geolocation = typeof navigator !== "undefined" && "geolocation" in navigator ? navigator.geolocation : undefined;
    cancelRef.current = requestBrowserPosition(dispatch, id, { geolocation, secure: typeof window !== "undefined" && window.isSecureContext });
  }

  function chooseCity(value: string) {
    cancelRef.current?.();
    dispatch({ type: "RESET" });
    setCity(value);
    setMode(value ? "city" : "none");
  }

  const message = geoMessage(geo);
  let results: RankedStore[] | StoreRecord[] = [];
  let heading: string | null = null;
  let emptyText: string | null = null;

  if (mode === "location" && geo.status === "success") {
    results = nearestStores(geo.point, { ...filter, limit: RESULT_LIMIT });
    heading = nearestLabel();
    if (results.length === 0) {
      emptyText =
        coverage.withCoordinates === 0
          ? "Za nobeno preverjeno lokacijo še nimamo potrjenih koordinat, zato razdalje ne moremo izračunati. Izberi kraj ročno ali uporabi uradni iskalnik."
          : filtersActive
            ? "Nobena znana preverjena lokacija ne ustreza izbranim filtrom."
            : "Ni znanih preverjenih lokacij s koordinatami.";
    }
  } else if (mode === "city" && city) {
    results = storesInCity(city).filter((s) => matchesFilter(s, filter));
    heading = `Znane preverjene lokacije: ${city}`;
    if (results.length === 0) emptyText = "Nobena znana preverjena lokacija v tem kraju ne ustreza izbranim filtrom.";
  }

  const preferredStore = pref.status === "ready" ? getStore(pref.storeId) : null;

  return (
    <section className={styles.finder} data-testid="store-finder" aria-labelledby={`${uid}-title`}>
      <h3 id={`${uid}-title`} className={styles.title}>
        <Icon name="store" size={20} strokeWidth={2} />
        Najbližji SPAR
      </h3>

      <p className={styles.coverage} data-testid="store-coverage">
        {coverage.disclosure}{" "}
        <a href={coverage.officialLocatorUrl} target="_blank" rel="noopener noreferrer" data-testid="store-official-locator">
          Uradni iskalnik trgovin
          <Icon name="external" size={14} strokeWidth={2} />
        </a>
      </p>

      {preferredStore && (
        <p className={styles.preferred} data-testid="store-preferred">
          <Icon name="star" size={16} strokeWidth={2} /> Moja trgovina: <strong>{preferredStore.name}</strong>
        </p>
      )}

      <div className={styles.controls}>
        <button type="button" className={`btn btn-primary ${styles.locate}`} onClick={locate} disabled={geo.status === "requesting"} data-testid="store-locate">
          <Icon name="pin" size={18} strokeWidth={2} />
          <span>{geo.status === "requesting" ? "Iščem lokacijo …" : "Uporabi mojo lokacijo"}</span>
        </button>
        <p className={styles.privacy}>Lokacije ne shranjujemo in je ne pošiljamo na strežnik; razdalja se izračuna v tvojem brskalniku.</p>

        <label className={styles.cityLabel} htmlFor={`${uid}-city`}>
          Ali izberi kraj
        </label>
        <select id={`${uid}-city`} className={styles.select} value={city} onChange={(e) => chooseCity(e.target.value)} data-testid="store-city">
          <option value="">{cities.length ? "Izberi kraj …" : "Ni znanih krajev"}</option>
          {cities.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>

        <details className={styles.filters}>
          <summary>
            <Icon name="filter" size={16} strokeWidth={2} /> Filtri{filtersActive ? ` (${formats.length + services.length})` : ""}
          </summary>
          <fieldset className={styles.fieldset}>
            <legend>Vrsta trgovine</legend>
            {STORE_FORMATS.map((f) => (
              <label key={f} className={styles.check}>
                <input type="checkbox" checked={formats.includes(f)} onChange={() => setFormats((l) => toggle(l, f))} />
                {STORE_FORMAT_LABEL[f]}
              </label>
            ))}
          </fieldset>
          <fieldset className={styles.fieldset}>
            <legend>Storitve</legend>
            {STORE_SERVICES.map((s) => (
              <label key={s} className={styles.check}>
                <input type="checkbox" checked={services.includes(s)} onChange={() => setServices((l) => toggle(l, s))} />
                {STORE_SERVICE_LABEL[s]}
              </label>
            ))}
          </fieldset>
          <p className={styles.muted}>Trgovine brez podatka o storitvah se pri filtru storitev ne prikažejo.</p>
        </details>
      </div>

      <div role="status" aria-live="polite" className={styles.status} data-testid="store-geo-status">
        {mode === "location" ? message : null}
      </div>

      {heading && (
        <div className={styles.results}>
          <h4 className={styles.resultsTitle}>{heading}</h4>
          {emptyText ? (
            <p className={styles.empty} data-testid="store-empty">
              {emptyText}
            </p>
          ) : (
            <ul className={styles.list}>
              {results.map((r) => {
                const store = "store" in r ? r.store : r;
                const distanceM = "store" in r ? r.distanceM : null;
                return (
                  <StoreItem
                    key={store.storeId}
                    store={store}
                    distanceM={distanceM}
                    now={now}
                    locatorUrl={coverage.officialLocatorUrl}
                    pref={pref}
                    onPrefer={savePreferred}
                  />
                );
              })}
            </ul>
          )}
          {mode === "location" && results.length > 0 && <p className={styles.muted}>Razdalja je zračna (ravna črta), ne pot po cesti; časa vožnje ne računamo.</p>}
        </div>
      )}

      {pref.status === "ready" && pref.error && (
        <p className={styles.error} role="alert">
          {pref.error}
        </p>
      )}
    </section>
  );
}
