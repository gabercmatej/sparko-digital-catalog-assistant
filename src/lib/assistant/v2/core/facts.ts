/**
 * S7 core pipeline: the turn's fact ledger. Every fact a tool returns in this turn gets a stable id (f1, f2, …,
 * identical facts share one id). The validator accepts an amount in the answer only when it matches a fact here,
 * a number the user stated, or a number printed in the name of a product shown in this turn.
 */
import type { LedgerFact } from "../contracts";
import { dateKey, scanDates, scanNumberWords, scanNumbers, statedNumbers } from "./text";

export type IdFact = LedgerFact & { id: string };

export class FactLedger {
  readonly facts: IdFact[] = [];
  private readonly byKey = new Map<string, IdFact>();
  /** productId → offerId of the price facts of this turn (products block). */
  readonly offerOf = new Map<string, string>();
  /** Product names shown in this turn (stripped from sentences before numbers are read). */
  readonly names = new Map<string, string>();
  /** Money the user stated (cents) and every plain number the user stated (digits or number words). */
  readonly userCents = new Set<number>();
  readonly userNumbers = new Set<number>();
  /** Percentages the user stated ("30 %", "trideset odstotkov"); a plain user number is not a percentage. */
  readonly userPercents = new Set<number>();
  /** Dates the user stated, as MM-DD. */
  readonly userDates = new Set<string>();

  constructor(
    readonly asOf: string,
    userTexts: readonly string[],
  ) {
    for (const t of userTexts) this.addUserText(t);
    this.add([{ kind: "date", ref: "as_of", iso: asOf, label: "as_of" }]);
  }

  addUserText(text: string): void {
    for (const n of scanNumbers(text)) {
      this.userCents.add(n.cents);
      if (n.unit === "%" || n.unit.startsWith("odstot") || n.unit.startsWith("procent")) this.userPercents.add(n.value);
    }
    for (const n of scanNumberWords(text)) {
      if (n.unit === "%") this.userPercents.add(n.value);
      else this.userCents.add(n.cents);
    }
    for (const v of statedNumbers(text)) {
      this.userNumbers.add(v);
      this.userCents.add(Math.round(v * 100));
    }
    for (const d of scanDates(text)) this.userDates.add(dateKey(d.day, d.month));
  }

  /** Adds facts and returns their ids (same order). */
  add(facts: readonly LedgerFact[]): string[] {
    return facts.map((f) => {
      const { id: _ignored, ...rest } = f;
      void _ignored;
      const key = JSON.stringify(rest);
      const known = this.byKey.get(key);
      if (known) return known.id;
      const withId = { ...rest, id: `f${this.facts.length + 1}` } as IdFact;
      this.facts.push(withId);
      this.byKey.set(key, withId);
      if (withId.kind === "price" && !this.offerOf.has(withId.productId)) this.offerOf.set(withId.productId, withId.offerId);
      return withId.id;
    });
  }

  addName(productId: string, name: string): void {
    if (name) this.names.set(productId, name);
  }

  /** Numbers printed in the names of this turn's products ("1 l", "3,5 %", "18 jajc"). */
  nameNumbers(): Set<number> {
    const out = new Set<number>();
    for (const n of this.names.values()) for (const t of scanNumbers(n)) out.add(t.value);
    return out;
  }

  ids(): string[] {
    return this.facts.map((f) => f.id);
  }
}
