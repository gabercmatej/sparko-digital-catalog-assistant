/**
 * C4 — the stream gate. Model text arrives as deltas; nothing reaches the client before the sentence it belongs to
 * is complete and validated ("one sentence behind"). Directives (⟦…⟧) are cut out of the text and resolved into
 * blocks / actions. On the first sentence with an unverifiable number the gate stops and reports the violation; the
 * orchestrator then repairs (once) or falls back to a template. Already released text is never taken back.
 */
import type { ChatAction, MessageBlock } from "@/lib/types";
import type { EngineEvent } from "./contracts";
import { DIRECTIVE_CLOSE, DIRECTIVE_OPEN, resolveDirective } from "./blocks";
import type { TurnLedger } from "./ledger";
import { sentenceEnd, validateSentence, type Violation } from "./validator";

/** A directive longer than this without its closing bracket is treated as plain text (and dropped). */
const MAX_DIRECTIVE = 400;

export type GateOutput =
  | { type: "text"; text: string }
  | { type: "block"; block: MessageBlock; shown: { productId: string; offerId: string }[] }
  | { type: "action"; action: ChatAction };

export type GateResult = { out: GateOutput[]; violation?: { sentence: string; violations: Violation[] } };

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

  constructor(private readonly ledger: TurnLedger) {}

  get isStopped(): boolean {
    return this.stopped;
  }

  /** Feed a text delta; returns what may be released now. */
  push(delta: string): GateResult {
    if (this.stopped) return { out: [] };
    this.buf += delta;
    return this.drain(false);
  }

  /** End of the model text: the remainder is the last sentence. */
  end(): GateResult {
    if (this.stopped) return { out: [] };
    const r = this.drain(true);
    if (!r.violation && this.held) {
      // A heading with nothing after it is never shown.
      this.dropped.push(`${this.held.trim()} (heading without list)`);
      this.held = "";
    }
    return r;
  }

  private releaseText(text: string, out: GateOutput[]): void {
    this.released += text;
    out.push({ type: "text", text });
  }

  private flushHeld(out: GateOutput[]): void {
    if (!this.held) return;
    const h = this.held;
    this.held = "";
    this.releaseText(h, out);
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
        this.buf = this.buf.slice(close + 1).replace(/^[ \t]+/, "");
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
      const sentence = this.buf.slice(0, end);
      const violations = validateSentence(sentence, this.ledger);
      if (violations.length) {
        this.stopped = true;
        return { out, violation: { sentence, violations } };
      }
      this.buf = this.buf.slice(end);
      if (sentence) {
        if (/:\s*$/.test(sentence) || (this.held && !sentence.trim())) {
          this.held += sentence;
          continue;
        }
        this.flushHeld(out);
        this.releaseText(sentence, out);
      }
    }
    return { out };
  }

  private directive(body: string, out: GateOutput[]): void {
    const r = resolveDirective(body, this.ledger);
    if (r.kind === "block") {
      this.flushHeld(out);
      this.blocks.push(r.block);
      for (const s of r.shown) if (!this.shown.some((x) => x.productId === s.productId)) this.shown.push(s);
      out.push({ type: "block", block: r.block, shown: r.shown });
    } else if (r.kind === "action") {
      if (!this.actions.some((a) => a.type === r.action.type && a.productId === r.action.productId)) {
        this.actions.push(r.action);
        out.push({ type: "action", action: r.action });
      }
    } else {
      this.dropped.push(`${body} (${r.reason})`);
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
