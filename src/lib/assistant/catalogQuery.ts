/**
 * Questions about one catalog ("Pokaži izdelke iz INTERSPAR kataloga", "Kaj je v DESPAR Koper?") and about what is
 * new ("Kaj je novega v katalogu?"). Deterministic: the answer lists current offers of that catalog, or says
 * plainly that its offers have expired (with the printed dates), never presenting expired prices as current.
 */
import { activeProducts, activeProductsInCatalog } from "@/lib/activeCatalog";
import { formatDate, formatShortDate, getPrimaryOffer, hasPrintedNewBadge } from "@/lib/catalog";
import { userFacingCatalogs } from "@/lib/catalogRetention";
import { catalogValidity } from "@/lib/offerStatus";
import { printedStatus } from "@/lib/offerPhase";
import { referenceDate } from "@/lib/promoCalendar";
import type { Catalog, Product } from "@/lib/types";
import { catalogShortTitle } from "./placeholders";

/** Distinctive catalog vocabulary (word stems); a catalog "has" a group when its title/id/retailer contains a stem. */
const CATALOG_WORDS: readonly (readonly string[])[] = [["despar", "koper"], ["interspar"], ["mega"], ["online", "spletn"], ["specialitet"], ["prihrank"]];

const foldText = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const hasStem = (text: string, stem: string) => new RegExp(`(^|[^a-z0-9])${stem}`).test(text);

/**
 * User-facing catalog named in a folded query, or undefined ("spar" alone names no single catalog). Data-driven
 * (no ids): distinctive words ("despar", "interspar", "specialitete", …) and the issue number ("49/26") are matched
 * against each catalog's title/id/retailer; a bare issue number prefers the plain SPAR catalog of that issue.
 */
export function detectCatalog(folded: string): Catalog | undefined {
  const groups = CATALOG_WORDS.filter((g) => g.some((stem) => hasStem(folded, stem)));
  const known = new Set(userFacingCatalogs().map((c) => c.issueLabel));
  const issueLabel = [...folded.matchAll(/\b(\d{1,2}) ?\/? ?(\d{2})\b/g)].map((m) => `${m[1].padStart(2, "0")}/${m[2]}`).find((l) => known.has(l)) ?? null;
  if (!groups.length && !issueLabel) return undefined;
  const text = (c: Catalog) => foldText(`${c.title} ${c.id} ${c.retailer}`);
  const own = (c: Catalog) => CATALOG_WORDS.filter((g) => g.some((stem) => hasStem(text(c), stem))).length;
  const hits = userFacingCatalogs()
    .filter((c) => groups.every((g) => g.some((stem) => hasStem(text(c), stem))))
    .filter((c) => !issueLabel || c.issueLabel === issueLabel)
    .sort((a, b) => (groups.length ? 0 : own(a) - own(b)));
  return hits[0];
}

/** True when the query asks for a catalog's products in general (no product words beyond catalog vocabulary). */
export function isGeneralCatalogQuestion(folded: string, contentTokens: string[]): boolean {
  const generic = /^(izdelk|katalog|ponudb|akcij|letak|pokaz|kaj|vse|spar|interspar|despar|koper|mega|online|spletn|trgovin|prihrank|imate|ima|je|so|iz|v|na|\d)/;
  return contentTokens.every((t) => generic.test(t)) && /\b(izdelk\w*|katalog\w*|ponudb\w*|akcij\w*|letak\w*|pokazi|kaj je|kaj imate)\b/.test(folded);
}

/** ["3","4","5","6","7"] -> "3–7"; ["3","23"] -> "3 in 23". */
function pageList(pages: string[]): string {
  const n = pages.map(Number);
  if (n.length > 2 && n.every((x, i) => i === 0 || x === n[i - 1] + 1)) return `${n[0]}–${n[n.length - 1]}`;
  return n.length > 1 ? `${pages.slice(0, -1).join(", ")} in ${pages[pages.length - 1]}` : pages.join("");
}

export type CatalogAnswer = { text: string; productIds: string[] };

/** Current offers of one catalog, or an honest expiry note (dates written out by the server). */
export function catalogAnswer(c: Catalog, now?: Date): CatalogAnswer {
  const name = catalogShortTitle(c);
  const items = activeProductsInCatalog(c.id, now);
  const v = catalogValidity(c, now);
  const restriction = c.availability ? ` (${c.availability.charAt(0).toLowerCase()}${c.availability.slice(1).replace(/\.$/, "")})` : "";
  if (items.length) {
    const ref = referenceDate(now);
    const running = c.pageRules.filter((r) => printedStatus(r, ref) === "current");
    const pages = running.flatMap((r) => r.printedLabels.map((l, i) => l ?? String(r.pdfPages[i])));
    const partial =
      v.state === "partial" && running.length
        ? `Splošna ponudba kataloga ${name} je veljala ${v.period}, ponudba na ${pages.length > 1 ? "straneh" : "strani"} ${pageList(pages)} pa velja do ${formatDate(running[0].to)}. `
        : "";
    return { text: `${partial}Iz kataloga ${name}${restriction} so v aktualni ponudbi:`, productIds: items.map((p) => p.id) };
  }
  const ref = referenceDate(now);
  if (printedStatus({ from: c.validFrom, to: c.validTo }, ref) === "upcoming") return { text: `Katalog ${name} velja šele od ${formatDate(c.validFrom)}.`, productIds: [] };
  return {
    text: `Ponudba kataloga ${name} (${v.period}) je potekla, zato njegovih cen ne prikazujem kot aktualnih. Katalog si lahko še vedno ogledaš v letaku.`,
    productIds: [],
  };
}

/**
 * "Kaj je novega v katalogu?": current offers with a printed NOVO badge; when there are none, the offers that
 * started with the newest catalogs (their validFrom is the latest start date). Never a made-up "new" flag.
 */
export function newInCatalog(now?: Date): { text: string; products: Product[] } {
  const list = activeProducts(now);
  const printed = list.filter(hasPrintedNewBadge);
  if (printed.length) return { text: "Novo v aktualni ponudbi (z oznako NOVO v katalogu):", products: printed };
  const starts = list.map((p) => getPrimaryOffer(p.id)!.validity.from ?? "").sort().reverse();
  const newest = starts[0];
  const fresh = list.filter((p) => getPrimaryOffer(p.id)!.validity.from === newest);
  return { text: `Nova ponudba, ki velja od ${newest ? formatShortDate(newest) : "začetka novih katalogov"}:`, products: fresh };
}
