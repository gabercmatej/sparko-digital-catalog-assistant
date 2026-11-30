import { DEMO_LABEL } from "@/lib/features";
import styles from "./DemoBadge.module.css";

/**
 * The one "Demo" badge for simulated data. `title` explains what is simulated (also read by screen readers),
 * `label` overrides the visible text (e.g. "Demo napoved", "Demo datum: 28. 10. 2026").
 */
export function DemoBadge({ title = "Simulirani demo podatki, niso preverjeni.", label = DEMO_LABEL, className }: { title?: string; label?: string; className?: string }) {
  return (
    <span className={className ? `${styles.badge} ${className}` : styles.badge} title={title} data-demo-badge>
      {label}
      <span className="sr-only"> – {title}</span>
    </span>
  );
}
