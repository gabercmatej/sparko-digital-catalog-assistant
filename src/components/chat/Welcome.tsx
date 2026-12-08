"use client";
import { useState } from "react";
import { STARTER_PROMPTS } from "@/lib/assistant/starters";
import { isDemoFeatureEnabled, isStoreFinderEnabled } from "@/lib/features";
import { useHasCurrentOffers } from "@/lib/useReferenceDay";
import { Icon, type IconName } from "../ui/Icon";
import styles from "./Welcome.module.css";

const STARTER_ICONS: IconName[] = ["search", "percent", "pin", "history"];

/**
 * Compact, catalog-oriented starters in a 2×2 grid (no hard-coded product). The nearest-store (2) and timing (3)
 * starters are left out when their demo feature is switched off (features.ts; build-time flags).
 */
export const SUGGESTIONS: { icon: IconName; text: string }[] = STARTER_PROMPTS.map((s, i) => ({ icon: STARTER_ICONS[i], text: s.message })).filter(
  (_, i) => (i === 2 ? isDemoFeatureEnabled("stores") || isStoreFinderEnabled() : i === 3 ? isDemoFeatureEnabled("forecast") : true),
);

export const WELCOME_CURRENT = "Poznam aktualne SPAR kataloge. Vprašaj me o izdelkih, cenah in akcijah.";
export const WELCOME_PAST = "Poznam SPAR kataloge in njihove natisnjene cene. Vprašaj me o izdelkih, cenah in akcijah.";

export function Welcome({
  onSuggestion,
  disabled,
}: {
  onSuggestion: (text: string) => void;
  disabled?: boolean;
}) {
  const [mascotOk, setMascotOk] = useState(true);
  // S6 d-2: "aktualne" only while some offer is current; after every printed validity has passed the text is neutral.
  const current = useHasCurrentOffers() !== false;
  return (
    <section className={styles.welcome} aria-labelledby="welcome-title">
      <div className={styles.inner}>
        <div className={styles.hero}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/brand/sparko-mascot.webp"
            alt="Sparko, nakupovalna košarica s telefonom"
            width={110}
            height={110}
            className={styles.mascot}
            style={mascotOk ? undefined : { visibility: "hidden" }}
            onError={() => setMascotOk(false)}
            decoding="async"
          />
          <h1 id="welcome-title" className={styles.title}>
            Tvoj pomočnik Sparko
          </h1>
          <p className={styles.subtitle} data-testid="welcome-subtitle">
            {current ? WELCOME_CURRENT : WELCOME_PAST}
          </p>
        </div>
        <ul className={styles.suggestions} aria-label="Predlogi vprašanj">
          {SUGGESTIONS.map((s) => (
            <li key={s.text}>
              <button
                type="button"
                className={styles.suggestion}
                onClick={() => onSuggestion(s.text)}
                disabled={disabled}
              >
                <span className={styles.sIconWrap}>
                  <Icon
                    name={s.icon}
                    size={17}
                    strokeWidth={2}
                    className={styles.sIcon}
                  />
                </span>
                <span className={styles.sText}>{s.text}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
