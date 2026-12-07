/**
 * C4 — the stream gate. Model text arrives as deltas; nothing reaches the client before the sentence it belongs to
 * is complete and validated ("one sentence behind"). Directives (⟦…⟧) are cut out of the text and resolved into
 * blocks / actions. A sentence with an unverifiable number never reaches the client. In the default (stop) mode the
 * gate stops there and reports the violation; in drop mode (the orchestrator's) it removes only that sentence — and the
 * rest of its list line — records it in `violations` and keeps streaming. Already released text is never taken back.
 */
import type { ChatAction, MessageBlock } from "@/lib/types";
import type { EngineEvent } from "./contracts";
import { DIRECTIVE_CLOSE, DIRECTIVE_OPEN, resolveDirective } from "./blocks";
import type { TurnLedger } from "./ledger";
import { repairHomoglyphs } from "./outputGuard";
import { BUDGET_GAP_RE, mentionPositions, repairRanges, sentenceEnd, validateSentence, type Violation } from "./validator";

/** A directive longer than this without its closing bracket is treated as plain text (and dropped). */
const MAX_DIRECTIVE = 400;

/**
 * F-9: a sentence that reports a list / leaflet action as done ("Shranil sem ti ga.", "Izdelek je shranjen."). First
 * person past or a passive "je/so … shranjen" form; conditionals ("dodal bi") and questions to the user do not count.
 */
const ACTION_CLAIM_RE =
  /(?:(?<!\p{L})sem(?!\p{L})[\s\S]*?(?<!\p{L})(?:shranil|dodal|odstranil|izbrisal|umaknil|odprl)[aoi]?(?!\p{L})|(?<!\p{L})(?:shranil|dodal|odstranil|izbrisal|umaknil|odprl)[aoi]?\s+sem(?!\p{L})|(?<!\p{L})(?:je|so|sta)\s+(?:\p{L}+\s+){0,2}(?:shranjen|odstranjen|izbrisan)\p{L}*)/iu;
export const isActionClaim = (sentence: string): boolean => ACTION_CLAIM_RE.test(sentence);

/** What the answer says instead when the action it announced was refused. */
const ACTION_REFUSED: Record<"save" | "remove" | "leaflet", string> = {
  save: "Tega izdelka ne morem shraniti, ker zanj ni veljavne ponudbe.",
  remove: "Tega izdelka ne najdem, zato ga ne morem odstraniti.",
  leaflet: "Letaka za ta izdelek ne morem odpreti, ker ponudba ni veljavna.",
};

/** What the answer says instead when it reported an action that was never carried out (no directive). */
const ACTION_MISSING: Record<"save" | "remove" | "leaflet", string> = {
  save: "Izdelka še nisem shranil. Povej, katerega naj shranim, pa ga dodam v Moj katalog.",
  remove: "Izdelka še nisem odstranil. Povej, katerega naj odstranim.",
  leaflet: "Letaka še nisem odprl. Povej, za kateri izdelek ga želiš.",
};

/** "že shranjen" / "že sem ga dodal": a state from an earlier turn, not a report of this turn's action. */
const ALREADY_RE = /(?<!\p{L})že(?!\p{L})/iu;

/** Which action a claim reports, by its verb. */
export function actionOfClaim(sentence: string): "save" | "remove" | "leaflet" {
  if (/(?<!\p{L})odprl/iu.test(sentence)) return "leaflet";
  if (/(?<!\p{L})(?:odstranil|izbrisal|umaknil|odstranjen|izbrisan)/iu.test(sentence)) return "remove";
  return "save";
}

export type GateOutput =
  | { type: "text"; text: string }
  | { type: "block"; block: MessageBlock; shown: { productId: string; offerId: string }[] }
  | { type: "action"; action: ChatAction };

export type DroppedSentence = { sentence: string; violations: Violation[] };
export type GateResult = { out: GateOutput[]; violation?: DroppedSentence };
export type GateOptions = {
  /** Drop a violating sentence and continue instead of stopping the gate. */
  drop?: boolean;
};

/** A list line ("- …", "• …", "1. …"): a dropped sentence that starts one takes the rest of the line with it. */
const LIST_ITEM_RE = /^\s*(?:[-•*]|\d{1,2}[.)])\s/;
/** A numbered list marker the splitter cut off on its own ("1. " | "Sveže mleko …"). */
const NUMBER_MARKER_RE = /^\s*\d{1,2}[.)]\s*$/;
const NUMBERED_ITEM_RE = /^(\s*)\d{1,2}([.)]\s)/;
/** A piece that does not open a sentence of its own (a bracket or a lowercase word): it continues the one before. */
const CONTINUATION_RE = /^[ \t]*(?:[(\[]|\p{Ll})/u;
/**
 * R7-4: a sentence that only points back at amounts (»Obe ceni veljata …«, »Ta cena …«, »Razlika je …«): right after the
 * validator removed a sentence it would point at the removed amounts, so without an amount of its own it goes too.
 */
const ORPHAN_REF_RE = /^[\s*_>-]*(?:(?:obe|oba|ti|te|ta|teh|tej|to)\s+(?:cen\p{L}*|znes\p{L}*|razlik\p{L}*|ponudb\p{L}*)|razlik\p{L}*\s+(?:je|znaša|znasa|pa)|ob[ea]\s+(?:veljata|sta))(?![\p{L}\d])/iu;
const AMOUNT_RE = /\d\s*(?:€|eur)/iu;

export class StreamGate {
  private buf = "";
  private stopped = false;
  /** A validated heading sentence ("…sta na voljo:") waiting for the list / card it introduces. */
  private held = "";
  /** Everything released so far (text only, directives removed). */
  released = "";
  readonly blocks: MessageBlock[] = [];
  readonly actions: ChatAction[] = [];
  readonly shown: { productId: string; offerId: string }[] = [];
  readonly dropped: string[] = [];
  /** Drop mode: every sentence removed by the validator, in order. */
  readonly violations: DroppedSentence[] = [];
  /** Drop mode: the rest of a list line whose first sentence was removed is removed too. */
  private skipLine = false;
  /** The sentence validated last: a subjectless "Stane 0,99 € …" speaks of its product. */
  private previous: string | undefined;
  /** F-9: an action claim (and the text after it, to keep order) waiting for its save / remove / leaflet directive. */
  private pending: { text: string; claim: boolean }[] = [];
  private actionDone = false;
  private refused: "save" | "remove" | "leaflet" | null = null;
  /** The action a claim reported although no directive for it came (set by `end`). */
  private missing: "save" | "remove" | "leaflet" | null = null;
  private refusalSaid = false;
  /** Whitespace to trim from the text right after a directive (until the first visible character arrives). */
  private trimLead: RegExp | null = null;
  /** Length of `released` when the last products block came: the text a new block's order follows. */
  private sinceBlock = 0;
  /** R4-3 (»pokaži še«): a list line re-listing an already shown product was left out; the numbers that follow close up. */
  private relistDropped = false;
  /** R7-4: the validator removed the sentence before (nothing kept since). */
  private afterDrop = false;
  private listNo = 0;

  constructor(
    private readonly ledger: TurnLedger,
    private readonly opts: GateOptions = {},
  ) {}

  get isStopped(): boolean {
    return this.stopped;
  }

  /** Feed a text delta; returns what may be released now. */
  push(delta: string): GateResult {
    if (this.stopped) return { out: [] };
    this.buf += delta;
    return this.drain(false);
  }

  /**
   * End of one text block: the remainder is its last sentence. An action claim still waiting for its directive stays
   * queued (the directive may follow in a later block of the same turn); `end` resolves it.
   */
  endBlock(): GateResult {
    if (this.stopped) return { out: [] };
    const r = this.drain(true);
    if (!r.violation && this.held) {
      // A heading with nothing after it is never shown.
      this.dropped.push(`${this.held.trim()} (heading without list)`);
      this.held = "";
    }
    return r;
  }

  /**
   * End of the model text for this turn. A claim that no action directive followed is a false success report: it is
   * replaced by one honest line — unless the session list changed this turn (`listChanged`: a price_basket result
   * updated it), where "dodal sem na seznam" can be true without a directive.
   */
  end(opts: { listChanged?: boolean } = {}): GateResult {
    const r = this.endBlock();
    if (this.stopped || r.violation) return r;
    const unbacked = this.actionDone || opts.listChanged ? [] : this.pending.filter((p) => p.claim && !ALREADY_RE.test(p.text));
    if (unbacked.length) this.missing = actionOfClaim(unbacked[0].text);
    this.flushPending(r.out, (p) => !unbacked.includes(p));
    return r;
  }

  private releaseText(text: string, out: GateOutput[]): void {
    this.released += text;
    out.push({ type: "text", text });
  }

  /** Release text in order, or queue it behind a pending action claim. */
  private emit(text: string, claim: boolean, out: GateOutput[]): void {
    if (claim && this.refused) {
      this.dropClaim(text, out);
      return;
    }
    if (this.pending.length || (claim && !this.actionDone)) {
      this.pending.push({ text, claim });
      return;
    }
    this.releaseText(text, out);
  }

  /** Resolve queued text: keep claims when the action went through, drop them when it was refused or never done. */
  private flushPending(out: GateOutput[], keepClaims: boolean | ((p: { text: string; claim: boolean }) => boolean)): void {
    const queued = this.pending;
    this.pending = [];
    for (const p of queued) {
      const keep = typeof keepClaims === "function" ? keepClaims(p) : keepClaims;
      if (p.claim && !keep) this.dropClaim(p.text, out);
      else this.releaseText(p.text, out);
    }
  }

  /**
   * A claim of a refused (or never requested) action never reaches the client; the answer says once that it was not
   * done.
   */
  private dropClaim(text: string, out: GateOutput[]): void {
    const line = this.refused ? ACTION_REFUSED[this.refused] : this.missing ? ACTION_MISSING[this.missing] : null;
    this.dropped.push(`${text.trim()} (claims a ${this.refused ? "refused" : "missing"} action)`);
    if (this.refusalSaid || !line) return;
    this.refusalSaid = true;
    const sep = this.released && !/\s$/.test(this.released) ? " " : "";
    const tail = /\s+$/.exec(text)?.[0] ?? " ";
    this.releaseText(`${sep}${line}${tail}`, out);
  }

  private flushHeld(out: GateOutput[]): void {
    if (!this.held) return;
    const h = this.held;
    this.held = "";
    this.emit(h, isActionClaim(h), out);
  }

  private drain(final: boolean): GateResult {
    const out: GateOutput[] = [];
    for (;;) {
      if (!this.buf) break;
      const open = this.buf.indexOf(DIRECTIVE_OPEN);
      if (open === 0) {
        const close = this.buf.indexOf(DIRECTIVE_CLOSE);
        if (close < 0) {
          if (final || this.buf.length > MAX_DIRECTIVE) {
            this.dropped.push(this.buf);
            this.buf = "";
          }
          break;
        }
        this.directive(this.buf.slice(1, close), out);
        // After a directive, blank lines are kept only between text: none at the start, none doubled.
        const before = this.released + this.pending.map((p) => p.text).join("") + this.held;
        this.trimLead = !before.trim() || /\n[ \t]*\n\s*$/.test(before) ? /^\s+/ : /^[ \t]+/;
        this.buf = this.buf.slice(close + 1);
        continue;
      }
      if (this.trimLead) {
        // The whitespace right after a directive may arrive in later deltas: trim until the first visible character.
        this.buf = this.buf.replace(this.trimLead, "");
        if (!this.buf) break;
        this.trimLead = null;
        continue;
      }
      let end: number;
      if (open > 0) {
        const head = this.buf.slice(0, open);
        end = sentenceEnd(head);
        if (end < 0) end = open; // a directive always ends the sentence before it
      } else {
        end = sentenceEnd(this.buf);
        if (end < 0 && final) end = this.buf.length;
      }
      if (end < 0) break;
      const relistIds = this.ledger.noRelistIds;
      const capped = this.ledger.budgetCapCents !== null;
      if ((relistIds.length || capped) && open !== 0 && NUMBER_MARKER_RE.test(this.buf.slice(0, end)) && !this.buf.slice(0, end).includes("\n")) {
        // »1. « | »Sveže mleko …«: judge the numbered item whole.
        const stop = open > 0 ? open : this.buf.length;
        const next = sentenceEnd(this.buf.slice(0, stop), end);
        if (next > 0) end = next;
        else if (open > 0 || final) end = stop;
        else break;
      }
      let sentence = this.buf.slice(0, end);
      if (this.skipLine) {
        // The tail of a list line whose claim was removed (its newline goes too: the line before already ended).
        this.buf = this.buf.slice(end);
        if (sentence.includes("\n")) this.skipLine = false;
        if (sentence.trim()) this.dropped.push(`${sentence.trim()} (rest of a removed list line)`);
        continue;
      }
      const leftOut = (relistIds.length || capped) && LIST_ITEM_RE.test(sentence) ? this.leftOut(sentence, relistIds) : null;
      if (leftOut) {
        // R4-3: »pokaži še« lists only what is new; a line naming only an already shown product is left out.
        // R5-2: under the user's carried price cap, a line naming only products above it is left out too.
        this.buf = this.buf.slice(end);
        this.dropped.push(`${sentence.trim()} (${leftOut})`);
        this.relistDropped = true;
        if (!sentence.includes("\n")) this.skipLine = true;
        continue;
      }
      // R7-5a: a wrong end of a price range (»med 0,59 € in 1,19 €« when the lowest is 0,55 €) is set to the verified one.
      const ranged = repairRanges(sentence, this.ledger, this.previous);
      if (ranged !== sentence) {
        this.dropped.push(`${sentence.trim()} (price range repaired)`);
        this.buf = ranged + this.buf.slice(end);
        end = ranged.length;
        sentence = ranged;
      }
      // S6: Latin words with confusable Cyrillic / Greek letters are set back to Latin (length preserving).
      const glyphs = repairHomoglyphs(sentence);
      if (glyphs !== sentence) {
        this.dropped.push(`${sentence.trim()} (homoglyphs repaired)`);
        this.buf = glyphs + this.buf.slice(end);
        sentence = glyphs;
      }
      const violations = validateSentence(sentence, this.ledger, this.previous);
      // R4-1: a piece that continues the kept text before it ("… mleko 3,5 % m. m. " + "(1,19 € …)") is also checked
      // joined to it, so an amount can never end up next to the wrong product's name in what the user sees.
      if (!violations.length && this.previous && !/\n\s*$/.test(this.previous) && CONTINUATION_RE.test(sentence)) {
        const joined = this.previous + sentence;
        violations.push(...validateSentence(joined, this.ledger).filter((v) => (v.index ?? 0) >= this.previous!.length));
      }
      if (violations.length) {
        if (!this.opts.drop) {
          this.stopped = true;
          return { out, violation: { sentence, violations } };
        }
        this.buf = this.buf.slice(end);
        this.violations.push({ sentence, violations });
        this.afterDrop = true;
        if (LIST_ITEM_RE.test(sentence) && !sentence.includes("\n")) this.skipLine = true;
        continue;
      }
      if (this.afterDrop && ORPHAN_REF_RE.test(sentence) && !AMOUNT_RE.test(sentence)) {
        // R7-4: »Obe ceni veljata …« after its prices were removed refers to nothing the user sees.
        this.buf = this.buf.slice(end);
        this.dropped.push(`${sentence.trim()} (refers to a removed sentence)`);
        if (LIST_ITEM_RE.test(sentence) && !sentence.includes("\n")) this.skipLine = true;
        continue;
      }
      if (sentence.trim()) this.afterDrop = false;
      this.buf = this.buf.slice(end);
      // Only kept text is context: a removed sentence never lends its product to the next one.
      if (sentence.trim()) this.previous = sentence;
      if (sentence) {
        if (/:\s*$/.test(sentence) || (this.held && !sentence.trim())) {
          this.held += sentence;
          continue;
        }
        this.flushHeld(out);
        this.emit(this.renumber(sentence), isActionClaim(sentence), out);
      }
    }
    return { out };
  }

  /**
   * Why this list line is left out, or null: it names only products the policy does not list again (already shown, R4-3)
   * or above the user's carried price cap (R5-2). A line that itself says the product exceeds the budget stays.
   */
  private leftOut(line: string, ids: string[]): string | null {
    const named = [...mentionPositions(line, this.ledger, [...new Set([...ids, ...this.ledger.pricedProductIds()])]).keys()];
    if (!named.length) return null;
    const over = (id: string) => this.ledger.overBudget(id) && !ids.includes(id);
    if (!named.every((id) => ids.includes(id) || over(id))) return null;
    if (!named.some(over)) return "already shown";
    return BUDGET_GAP_RE.test(line) ? null : "over the budget";
  }

  /** After a left-out numbered line, the kept items are numbered 1, 2, … again (the user's »prvi« is the first shown). */
  private renumber(sentence: string): string {
    const atLineStart = !this.released || /\n\s*$/.test(this.released) || /^\s*\n/.test(sentence);
    if (NUMBERED_ITEM_RE.test(sentence) && atLineStart) {
      this.listNo++;
      return this.relistDropped ? sentence.replace(NUMBERED_ITEM_RE, (_m, lead: string, tail: string) => `${lead}${this.listNo}${tail}`) : sentence;
    }
    if (atLineStart && sentence.trim()) this.listNo = 0;
    return sentence;
  }

  /** A products block lists its cards in the order the text just named them (»prvi« is the same for text and cards). */
  private textOrder(block: MessageBlock, shown: { productId: string; offerId: string }[]): { block: MessageBlock; shown: { productId: string; offerId: string }[] } {
    if (block.type !== "products" || shown.length < 2) return { block, shown };
    const text = this.released.slice(this.sinceBlock) + this.pending.map((p) => p.text).join("") + this.held;
    const pos = mentionPositions(text, this.ledger, shown.map((x) => x.productId));
    if (pos.size < 2) return { block, shown };
    const rank = (id: string) => pos.get(id) ?? Number.MAX_SAFE_INTEGER;
    const ordered = shown.map((x, i) => ({ x, i })).sort((a, b) => rank(a.x.productId) - rank(b.x.productId) || a.i - b.i).map((e) => e.x);
    if (ordered.every((x, i) => x === shown[i])) return { block, shown };
    return { block: { ...block, offerIds: ordered.map((x) => x.offerId) }, shown: ordered };
  }

  private directive(body: string, out: GateOutput[]): void {
    const r = resolveDirective(body, this.ledger, this.released + this.pending.map((p) => p.text).join("") + this.held);
    if (r.kind === "block") {
      const { block, shown } = this.textOrder(r.block, r.shown);
      this.flushHeld(out);
      this.flushPending(out, true);
      this.blocks.push(block);
      for (const s of shown) if (!this.shown.some((x) => x.productId === s.productId)) this.shown.push(s);
      if (block.type === "products") this.sinceBlock = this.released.length;
      out.push({ type: "block", block, shown });
    } else if (r.kind === "action") {
      this.actionDone = true;
      this.flushHeld(out);
      this.flushPending(out, true);
      if (!this.actions.some((a) => a.type === r.action.type && a.productId === r.action.productId)) {
        this.actions.push(r.action);
        out.push({ type: "action", action: r.action });
      }
    } else {
      this.dropped.push(`${body} (${r.reason})`);
      if (r.action && !this.refused) {
        // F-9: the action was refused — a sentence reporting it as done is replaced by one honest line.
        this.refused = r.action;
        this.flushPending(out, false);
      }
    }
  }
}

/** Serialise one engine event as an SSE frame. */
export function toSse(event: EngineEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** Parse an SSE byte stream back into engine events (client + tests). Returns the unconsumed tail. */
export function parseSse(chunk: string): { events: EngineEvent[]; rest: string } {
  const events: EngineEvent[] = [];
  const frames = chunk.split("\n\n");
  const rest = frames.pop() ?? "";
  for (const frame of frames) {
    const data = frame
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (!data) continue;
    try {
      events.push(JSON.parse(data) as EngineEvent);
    } catch {
      // ignore malformed frames
    }
  }
  return { events, rest };
}
