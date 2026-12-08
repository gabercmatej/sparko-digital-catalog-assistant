"use client";
import { useCallback, useEffect, useState } from "react";
import { isPersonalizationAvailable } from "@/lib/personalization/flag";
import { showToast } from "@/lib/store/store";
import { Icon } from "../ui/Icon";
import sidebar from "../sidebar/Sidebar.module.css";
import { correctPreference, deleteAllPersonalizationData, fetchProfile, removePreference, setPersonalizationEnabled, stateDietary, type ProfileView } from "./api";
import styles from "./PersonalizationSettings.module.css";

type PrefView = ProfileView["preferences"][number];

const DIETARY: { value: "brez-glutena" | "brez-laktoze" | "vegetarijansko" | "vegansko"; label: string }[] = [
  { value: "brez-glutena", label: "Brez glutena" },
  { value: "brez-laktoze", label: "Brez laktoze" },
  { value: "vegetarijansko", label: "Vegetarijansko" },
  { value: "vegansko", label: "Vegansko" },
];

const DATE = new Intl.DateTimeFormat("sl-SI", { day: "numeric", month: "numeric", year: "numeric", timeZone: "Europe/Ljubljana" });

/**
 * "Priporočila zate" settings: on/off (default off), what Sparko remembers, correct or remove one item, delete all.
 * Hidden entirely while the global switch is off. Everything here is the user's own data and is shown as such.
 */
export function PersonalizationSettings() {
  const available = isPersonalizationAvailable();
  const [view, setView] = useState<ProfileView | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const load = useCallback(async () => {
    try {
      const v = await fetchProfile();
      setView(v);
      setStatus(v ? "ready" : "error");
    } catch {
      setStatus("error");
    }
  }, []);

  useEffect(() => {
    if (!available) return;
    let live = true;
    fetchProfile()
      .then((v) => {
        if (!live) return;
        setView(v);
        setStatus(v ? "ready" : "error");
      })
      .catch(() => live && setStatus("error"));
    return () => {
      live = false;
    };
  }, [available]);

  if (!available) return null;

  const run = async (action: () => Promise<ProfileView | null | void>, done?: string) => {
    setBusy(true);
    try {
      const next = await action();
      if (next) setView(next);
      else await load();
      if (done) showToast(done);
    } catch {
      showToast("Ni uspelo. Poskusi znova.");
    } finally {
      setBusy(false);
    }
  };

  const enabled = !!view?.enabled;
  const prefs = view?.preferences ?? [];
  const dietary = new Set(prefs.filter((p) => p.kind === "dietary").map((p) => p.value));

  return (
    <section className={sidebar.infoBlock} aria-labelledby="pers-title" data-testid="personalization-settings">
      <h3 id="pers-title" className={sidebar.sectionTitle}>
        Priporočila zate
      </h3>
      <p className={sidebar.help}>
        Če vklopiš, si Sparko zapomni, katere kategorije, znamke in vrste izdelkov te zanimajo, in ti iz katalogov predlaga ustreznejše izdelke. Upošteva
        samo dejanja v aplikaciji (shranjevanje v Moj katalog, oglede, primerjave, izbrane izdelke v pogovoru), ne besedila pogovorov. Ne sklepa o zdravju,
        prepričanjih ali družinskih razmerah. Shranjen izdelek ne pomeni nakupa.
      </p>

      {status === "loading" && <p className={sidebar.help}>Nalagam …</p>}
      {status === "error" && <p className={sidebar.help}>Nastavitev trenutno ni mogoče naložiti.</p>}

      {status === "ready" && (
        <>
          <div className={sidebar.segmented} role="radiogroup" aria-label="Priporočila zate">
            {[
              { on: true, label: "Vklopljeno" },
              { on: false, label: "Izklopljeno" },
            ].map((o) => (
              <label key={String(o.on)} className={sidebar.segment} data-checked={enabled === o.on || undefined}>
                <input
                  type="radio"
                  name="personalization"
                  checked={enabled === o.on}
                  disabled={busy}
                  onChange={() => run(() => setPersonalizationEnabled(o.on), o.on ? "Priporočila zate so vklopljena." : "Priporočila zate so izklopljena.")}
                  className="sr-only"
                />
                {o.label}
              </label>
            ))}
          </div>
          <p className={sidebar.help}>
            {enabled
              ? "Kar si Sparko zapomni sam, s časom zbledi. Podatki se izbrišejo po 180 dneh brez uporabe."
              : "Izklopljeno: Sparko se ne uči in priporočila niso prilagojena tebi. Ob izklopu pozabi vse, česar se je naučil sam; tvoje izbire ostanejo, dokler jih ne izbrišeš."}
          </p>

          {enabled && (
            <fieldset className={styles.diet} disabled={busy}>
              <legend className={styles.subTitle}>Prehranske želje (samo če jih izbereš)</legend>
              <div className={styles.chips}>
                {DIETARY.map((d) => {
                  const on = dietary.has(d.value);
                  return (
                    <button
                      key={d.value}
                      type="button"
                      className={styles.chip}
                      aria-pressed={on}
                      onClick={() =>
                        run(() =>
                          on
                            ? removePreference(`dietary:${d.value}`)
                            : stateDietary(d.value),
                        )
                      }
                    >
                      {d.label}
                    </button>
                  );
                })}
              </div>
            </fieldset>
          )}

          {prefs.length > 0 && (
            <div className={styles.prefs}>
              <h4 className={styles.subTitle}>Kaj si Sparko zapomni ({prefs.length})</h4>
              <ul className={styles.list} data-testid="personalization-prefs">
                {prefs.map((p) => (
                  <PreferenceRow key={p.key} pref={p} busy={busy} onCorrect={(pol) => run(() => correctPreference(p.key, pol), "Popravljeno.")} onRemove={() => run(() => removePreference(p.key), "Odstranjeno.")} />
                ))}
              </ul>
            </div>
          )}
          {enabled && prefs.length === 0 && <p className={sidebar.help}>Zaenkrat si Sparko ni zapomnil ničesar. Predlogi so splošni, dokler ne shraniš ali pogledaš nekaj izdelkov.</p>}

          {(enabled || prefs.length > 0 || view?.consentAt) && (
            <div className={sidebar.resetRow}>
              {confirmDelete ? (
                <div className={sidebar.confirm} role="group" aria-label="Potrdi: Izbriši podatke za priporočila">
                  <p className={sidebar.confirmText}>Izbrišem vse, kar si je Sparko zapomnil za priporočila? Tega ni mogoče razveljaviti.</p>
                  <div className={sidebar.confirmActions}>
                    <button
                      type="button"
                      className={`btn btn-sm ${sidebar.dangerBtn}`}
                      disabled={busy}
                      onClick={() => {
                        setConfirmDelete(false);
                        run(() => deleteAllPersonalizationData(), "Podatki za priporočila so izbrisani.");
                      }}
                    >
                      Da, izbriši
                    </button>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmDelete(false)}>
                      Prekliči
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <button type="button" className={`btn btn-sm ${sidebar.resetBtn}`} disabled={busy} onClick={() => setConfirmDelete(true)}>
                    <Icon name="trash" size={16} />
                    Izbriši podatke za priporočila
                  </button>
                  <p className={sidebar.help}>Izklopi priporočila in izbriše vse zapomnjene želje. Moj katalog in pogovori ostanejo.</p>
                </>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function PreferenceRow({ pref, busy, onCorrect, onRemove }: { pref: PrefView; busy: boolean; onCorrect: (p: "like" | "dislike") => void; onRemove: () => void }) {
  const correctable = pref.kind === "category" || pref.kind === "brand";
  const meta = [
    pref.polarity === "dislike" ? "ne zanima te" : "zanima te",
    pref.source === "explicit" ? "tvoja izbira" : pref.term === "long" ? "iz tvojih dejanj, dolgoročno" : "iz tvojih dejanj, nedavno",
    pref.expiresAt ? `velja do ${DATE.format(new Date(pref.expiresAt))}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <li className={styles.row} data-pref-key={pref.key}>
      <span className={styles.rowText}>
        <span className={styles.rowLabel}>{pref.label}</span>
        <span className={styles.rowMeta}>{meta}</span>
      </span>
      <span className={styles.rowActions}>
        {correctable && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={busy}
            onClick={() => onCorrect(pref.polarity === "dislike" ? "like" : "dislike")}
            aria-label={pref.polarity === "dislike" ? `Vseeno me zanima: ${pref.label}` : `Ne zanima me: ${pref.label}`}
          >
            {pref.polarity === "dislike" ? "Zanima me" : "Ne zanima me"}
          </button>
        )}
        <button type="button" className="icon-btn" disabled={busy} onClick={onRemove} aria-label={`Odstrani: ${pref.label}`}>
          <Icon name="trash" size={16} />
        </button>
      </span>
    </li>
  );
}
