/**
 * C4 — block directives. The model never writes product cards as prose; it writes a directive that the server turns
 * into an existing MessageBlock / ChatAction, and only for ids a tool surfaced this turn (ledger):
 *
 *   ⟦products:<id>,<id>|card⟧   product cards (id = productId or offerId; layout card|list, default list)
 *   ⟦choices:Možnost A;Možnost B⟧   quick-reply chips (label = message)
 *   ⟦save:<productId>⟧ ⟦remove:<productId>⟧ ⟦leaflet:<productId>⟧   client actions
 *
 * Unknown ids are dropped silently; a directive with nothing valid left is dropped entirely.
 */
import { getProduct } from "@/lib/catalog";
import type { ChatAction, MessageBlock } from "@/lib/types";
import type { TurnLedger } from "./ledger";

export const DIRECTIVE_OPEN = "⟦";
export const DIRECTIVE_CLOSE = "⟧";
export const MAX_PRODUCTS_PER_BLOCK = 8;
const MAX_CHOICES = 4;

export type DirectiveOutcome =
  | { kind: "block"; block: MessageBlock; shown: { productId: string; offerId: string }[] }
  | { kind: "action"; action: ChatAction }
  | { kind: "dropped"; reason: string; action?: "save" | "remove" | "leaflet" };

/** Does the text name the product (any significant word of its name, inflected)? */
function namesProduct(text: string, productId: string): boolean {
  const tokens = nameTokens(getProduct(productId)?.name ?? "").filter((t) => t.length >= 4);
  if (!tokens.length) return false;
  const words = foldWords(text);
  return tokens.some((t) => words.some((w) => wordMatches(w, t)));
}

/**
 * Parse one directive body (text between ⟦ and ⟧) against the ledger. `before` is the answer text released ahead of
 * the directive: a product of an earlier answer that this turn's searches did not find gets a card only when the
 * answer names it (»Drugo vprašanje: kaj je za mačke?« never shows the coffee of the turn before).
 */
export function resolveDirective(body: string, ledger: TurnLedger, before = ""): DirectiveOutcome {
  const m = /^\s*([a-z_]+)\s*:\s*([\s\S]*)$/i.exec(body);
  if (!m) return { kind: "dropped", reason: "malformed" };
  const name = m[1].toLowerCase();
  const arg = m[2].trim();

  if (name === "products") {
    const [idsPart, layoutPart] = arg.split("|");
    const layout = layoutPart?.trim().toLowerCase() === "card" ? "card" : "list";
    const shown: { productId: string; offerId: string }[] = [];
    let stale = false;
    for (const raw of idsPart.split(/[,\s]+/)) {
      const id = raw.trim();
      if (!id) continue;
      const r = ledger.resolve(id);
      if (r && ledger.staleContext(r.productId) && !namesProduct(before, r.productId)) {
        stale = true;
        continue;
      }
      if (r && ledger.displayable(r.productId, r.offerId) && !shown.some((s) => s.productId === r.productId)) shown.push(r);
      if (shown.length >= MAX_PRODUCTS_PER_BLOCK) break;
    }
    if (!shown.length) return { kind: "dropped", reason: stale ? "earlier topic" : "no known ids" };
    return { kind: "block", block: { type: "products", offerIds: shown.map((s) => s.offerId), layout }, shown };
  }

  if (name === "choices") {
    const options = arg
      .split(";")
      .map((s) => s.trim().replace(/\s+/g, " "))
      .filter((s) => s.length > 0 && s.length <= 60 && !/\d/.test(s)) // chips carry no unverified numbers
      .slice(0, MAX_CHOICES)
      .map((s) => ({ label: s, message: s }));
    if (!options.length) return { kind: "dropped", reason: "no options" };
    return { kind: "block", block: { type: "choices", options }, shown: [] };
  }

  if (name === "save" || name === "remove" || name === "leaflet") {
    const r = ledger.resolve(arg);
    if (!r) return { kind: "dropped", reason: "unknown id", action: name };
    const type = name === "leaflet" ? "open_leaflet" : name;
    const refused = actionRefusal(type, r.productId, r.offerId, ledger);
    if (refused) return { kind: "dropped", reason: refused, action: name };
    return { kind: "action", action: { type, productId: r.productId } };
  }

  return { kind: "dropped", reason: `unknown directive ${name}` };
}

/**
 * F-9: may the client apply this action to this product? The client saves on its own, so only a product the answer may
 * show (valid today, or archived in archive mode; not hidden; under the »cenejše« ceiling) can be saved. A leaflet needs
 * a usable offer. Remove needs nothing more: taking an expired item off the user's own list is legitimate. Returns the
 * reason for refusing, or null.
 */
export function actionRefusal(type: ChatAction["type"], productId: string, offerId: string, ledger: TurnLedger): string | null {
  if (type === "save" && !ledger.displayable(productId, offerId)) return "not displayable";
  if (type === "open_leaflet" && !ledger.usable(offerId)) return "offer not usable";
  return null;
}

// ---------------------------------------------------------------- auto-attached product cards

export const MAX_AUTO_PRODUCTS = 6;

/** Name words that do not identify a product (banners, packaging, fat labels, prepositions). */
const NAME_STOP = new Set(["spar", "despar", "interspar", "eurospar", "mega", "premium", "pet", "mm", "in", "za", "na", "iz", "ali", "brez", "the", "of", "kos", "kom", "pak", "plus"]);

export function foldWords(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Significant name tokens: letters only, ≥ 2 chars, no stop words, unique. */
export function nameTokens(name: string): string[] {
  const out: string[] = [];
  for (const w of foldWords(name)) if (w.length >= 2 && !/\d/.test(w) && !NAME_STOP.has(w) && !out.includes(w)) out.push(w);
  return out;
}

/** Slovene inflection: "mleka"/"mleko", "jogurti"/"jogurt" — compare a stem of the name word. */
export function wordMatches(textWord: string, nameWord: string): boolean {
  if (nameWord.length <= 3) return textWord === nameWord;
  const stem = nameWord.slice(0, Math.max(3, nameWord.length - 2));
  return textWord.startsWith(stem) && textWord.length <= nameWord.length + 3;
}

/** Money amounts written in a line ("1,19 €", "1.19 EUR", "1,19€") as cents. */
function moneyCents(line: string): Set<number> {
  const out = new Set<number>();
  for (const m of line.matchAll(/(\d{1,4})[,.](\d{2})(?!\d)/g)) out.add(Number(m[1]) * 100 + Number(m[2]));
  return out;
}

/**
 * Product cards for an answer that discussed products without a ⟦products⟧ directive. A product qualifies only when
 * (a) it is in this turn's ledger (a tool/prefetch surfaced it), (b) its name is mentioned in a line of the answer
 * (≥ 2 significant name words, or all of them for one-word names) and (c) the same line states one of its ledger
 * prices — so "Coca Cola Zero ni v katalogu" never attaches Coca Cola original. Mention order, capped.
 */
export function autoProductsBlock(text: string, ledger: TurnLedger, max = MAX_AUTO_PRODUCTS): { block: MessageBlock; shown: { productId: string; offerId: string }[] } | null {
  const shown = pricedMentions(text, ledger, { displayableOnly: true }).slice(0, max);
  if (!shown.length) return null;
  return { block: { type: "products", offerIds: shown.map((s) => s.offerId), layout: shown.length === 1 ? "card" : "list" }, shown };
}

/**
 * Every ledger product whose name and one of its ledger prices appear on the same line of the answer, in mention
 * order. With displayableOnly the ledger's display policy applies (cards); without it, the list says which products'
 * prices the text quotes (they must reach the client as context ids even when no card shows them).
 */
export function pricedMentions(text: string, ledger: TurnLedger, opts: { displayableOnly: boolean }): { productId: string; offerId: string }[] {
  const prices = new Map<string, Map<number, string>>(); // productId → cents → offerId
  for (const f of ledger.facts) {
    if (f.kind !== "price") continue;
    const m = prices.get(f.productId) ?? new Map<number, string>();
    if (!m.has(f.cents)) m.set(f.cents, f.offerId);
    prices.set(f.productId, m);
  }
  if (!prices.size) return [];
  const candidates = [...prices.keys()]
    .filter((id) => ledger.knowsProduct(id))
    .map((id) => ({ id, tokens: nameTokens(getProduct(id)?.name ?? "") }))
    .filter((c) => c.tokens.length > 0);

  const hits: { productId: string; offerId: string; pos: number }[] = [];
  let offset = 0;
  for (const line of text.split(/\n+/)) {
    const words = foldWords(line);
    const cents = moneyCents(line);
    if (cents.size) {
      for (const c of candidates) {
        if (hits.some((h) => h.productId === c.id)) continue;
        const need = Math.min(2, c.tokens.length);
        let first = -1;
        let matched = 0;
        for (const t of c.tokens) {
          const i = words.findIndex((w) => wordMatches(w, t));
          if (i >= 0) {
            matched++;
            if (first < 0 || i < first) first = i;
          }
        }
        if (matched < need) continue;
        const own = prices.get(c.id)!;
        const offerId = [...cents].map((x) => own.get(x)).find((x): x is string => Boolean(x));
        if (!offerId) continue;
        if (opts.displayableOnly && !ledger.displayable(c.id, offerId)) continue;
        hits.push({ productId: c.id, offerId, pos: offset + first });
      }
    }
    offset += words.length + 1;
  }
  return hits.sort((a, b) => a.pos - b.pos).map(({ productId, offerId }) => ({ productId, offerId }));
}

/** Remove every directive (complete or dangling) from a text — for fallbacks and history. */
export function stripDirectives(text: string): string {
  return text.replace(/⟦[^⟧]*⟧?/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
}
