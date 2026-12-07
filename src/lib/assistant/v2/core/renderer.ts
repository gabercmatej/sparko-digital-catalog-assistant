/**
 * S7 core pipeline: the generic fallback renderer. Deterministic Slovenian text built only from this turn's tool
 * results: applied list receipts, `calculate` results (their exact `eur` strings) and the number of products shown.
 * Used when no model is configured, when the model's answer is empty after validation, and when a commit conflict
 * changed the receipts. It never states anything a tool did not return.
 */
import type { ListReceipt } from "../contracts";
import type { CalcData } from "./calculate";
import { formatEur } from "@/lib/pricing";

export const GENERIC_APOLOGY = "Tega zdaj ne morem zanesljivo odgovoriti. Prosim, zapiši vprašanje še enkrat, morda nekoliko drugače.";
export const COMMIT_FAILED_TEXT = "Sprememb seznama tokrat nisem mogel zapisati, ker se je pogovor medtem spremenil v drugem oknu. Prosim, poskusi znova.";
/** Review L4: the new state failed its own schema check, so nothing was written (not a conflict with another window). */
export const STATE_INVALID_TEXT = "Spremembe tokrat nisem mogel shraniti zaradi notranje napake, zato seznam in nastavitve ostajajo nespremenjeni. Prosim, poskusi znova.";
/** Review H1: the turn hit its deadline before it could finish; nothing was committed. */
export const TURN_DEADLINE_TEXT = "Odgovor je tokrat trajal predolgo, zato sem ga prekinil. Ničesar nisem spremenil – ne seznama ne nastavitev. Prosim, poskusi znova.";

export type RenderInput = {
  receipts: readonly ListReceipt[];
  names: ReadonlyMap<string, string>;
  calcs: readonly CalcData[];
  shownCount: number;
  saveNames: readonly string[];
};

const RESULT_LABEL: Record<string, string> = {
  total: "Skupaj",
  budget: "Proračun",
  remaining: "Ostane",
  per_person: "Na osebo",
  total_before: "Skupaj zdaj",
  total_after: "Skupaj po zamenjavi",
  delta: "Sprememba",
  difference: "Razlika",
  used_portion: "Strošek porabljenega dela",
};

function sideText(side: string | null): string {
  return side === "with_card" ? " (s kartico SPAR plus)" : side === "without_card" ? " (brez kartice SPAR plus)" : "";
}

function receiptSentence(r: ListReceipt, names: ReadonlyMap<string, string>): string | null {
  if (!r.applied) return null;
  const changed = r.lines.map((l) => `${names.get(l.productId) ?? l.productId} (${l.packs}×)`);
  switch (r.op) {
    case "add":
      return "Seznam sem dopolnil.";
    case "remove":
      return "Izdelek sem odstranil s seznama.";
    case "replace":
      return "Izdelek na seznamu sem zamenjal.";
    case "set_quantity":
      return "Količino na seznamu sem nastavil.";
    case "mark_have":
      return "Izdelek sem označil, da ga že imaš doma.";
    case "clear":
      return "Seznam sem izpraznil.";
    case "undo":
      return changed.length ? "Zadnjo spremembo seznama sem razveljavil." : "Zadnjo spremembo sem razveljavil; seznam je zdaj prazen.";
  }
}

export function renderFallback(input: RenderInput): string {
  const out: string[] = [];
  const applied = input.receipts.filter((r) => r.applied);
  const seen = new Set<string>();
  for (const r of applied) {
    const s = receiptSentence(r, input.names);
    if (s && !seen.has(s)) {
      out.push(s);
      seen.add(s);
    }
  }
  const last = applied.at(-1);
  if (last) {
    const list = last.lines.map((l) => `${input.names.get(l.productId) ?? l.productId} (${l.packs}×)`);
    out.push(list.length ? `Na seznamu za nakup: ${list.join(", ")}.` : "Seznam za nakup je prazen.");
  }
  for (const c of input.calcs) {
    for (const r of c.results) {
      if (r.cents === undefined) continue;
      const base = r.name.split(":")[0];
      if (base === "line") continue;
      if (base === "unit") {
        const pid = r.name.split(":")[1] ?? "";
        out.push(`Cena na enoto za ${input.names.get(pid) ?? pid}${sideText(r.side)}: ${r.eur}.`);
        continue;
      }
      if (base === "remaining" && r.cents < 0) {
        out.push(`Proračun je presežen za ${formatEur(-r.cents)}${sideText(r.side)}.`);
        continue;
      }
      const label = RESULT_LABEL[base];
      if (label) out.push(`${label}${sideText(r.side)}: ${r.eur}.`);
    }
    if (c.unpriced.length) out.push("Za nekatere izdelke cene v priloženih katalogih ni, zato niso všteti.");
  }
  if (input.shownCount > 0 && !out.length) out.push("V priloženih katalogih sem našel te izdelke:");
  const save = saveRequestedText(input.saveNames);
  if (save) out.push(save);
  return out.length ? out.join(" ") : GENERIC_APOLOGY;
}

/** The sentence added when the model asks to save a product to Moj katalog (never claims the save as done). */
export function saveRequestedText(names: readonly string[]): string {
  return names.length ? `Za Moj katalog sem pripravil: ${names.join(", ")} (dodajanje še čaka na potrditev v aplikaciji).` : "";
}
