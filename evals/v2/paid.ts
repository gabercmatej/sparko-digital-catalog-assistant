/**
 * Paid-API gate (Lead 5, S7). Every path that could spend money (live engine, optional LLM judge) goes through here.
 * Refuses unless SPARKO_PAID_API=1 AND a numeric --budget-usd > 0 were given; tracks cumulative cost from reported
 * usage and stops before the cap. The default (no env, no flag) is "no spend", and nothing here reads .env files.
 */

export class PaidRefused extends Error {}

export type PaidGate = {
  readonly capUsd: number;
  spentUsd(): number;
  /** Throws PaidRefused when the cap has been reached (call before every paid request). */
  assertRoom(estimateUsd?: number): void;
  /** Records the cost reported by one paid call (usage.costUsd); throws once the cap is crossed. */
  record(costUsd: number | undefined | null, what: string): void;
};

export function parseBudget(argv: readonly string[]): number | null {
  const i = argv.indexOf("--budget-usd");
  const raw = i >= 0 ? argv[i + 1] : argv.find((a) => a.startsWith("--budget-usd="))?.slice("--budget-usd=".length);
  if (raw == null) return null;
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/** Opens the gate or throws. `env` is injectable for tests; nothing else is consulted. */
export function openPaidGate(argv: readonly string[], env: Record<string, string | undefined> = process.env): PaidGate {
  if (env.SPARKO_PAID_API !== "1") throw new PaidRefused("paid API refused: SPARKO_PAID_API=1 is not set (0 USD authorised by default)");
  const cap = parseBudget(argv);
  if (cap == null) throw new PaidRefused("paid API refused: a numeric --budget-usd > 0 is required");
  let spent = 0;
  return {
    capUsd: cap,
    spentUsd: () => spent,
    assertRoom(estimate = 0) {
      if (spent + estimate >= cap) throw new PaidRefused(`budget cap reached: spent ${spent.toFixed(4)} of ${cap} USD`);
    },
    record(cost, what) {
      if (cost == null || !Number.isFinite(cost)) {
        // An unknown cost is treated as the remaining budget: fail closed rather than spend blindly.
        spent = cap;
        throw new PaidRefused(`no cost reported for ${what}; stopping (fail closed)`);
      }
      spent += cost;
      if (spent >= cap) throw new PaidRefused(`budget cap reached after ${what}: spent ${spent.toFixed(4)} of ${cap} USD`);
    },
  };
}
