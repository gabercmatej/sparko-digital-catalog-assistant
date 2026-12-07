/**
 * S7 Lead 1: live quality / latency / cost comparison of the chat pipelines and models. PAID — prepared, not run.
 *
 *   SPARKO_PAID_API=1 ANTHROPIC_API_KEY=… npx tsx scripts/chat/compare-live.ts --budget-usd 5 \
 *     [--variants legacy:haiku,legacy:sonnet,legacy:opus,legacy:selective,core:haiku,core:sonnet,core:opus] \
 *     [--out ../handover/s7/logs/lead1-compare-live.jsonl]
 *
 * Refuses (exit 2, before any network call) unless SPARKO_PAID_API=1 AND --budget-usd is given as 0 < x ≤ 50 AND
 * ANTHROPIC_API_KEY is already in the process environment. It never reads .env files.
 * Budget cap: before every turn the worst-case cost of that turn (6 calls × 40k input + 1.5k output tokens at the
 * variant's list price) is added to the spend so far; when that would pass the budget, the run stops and reports.
 * The spend is the sum of `done.usage.costUsd` of every turn (the engines' own list-price accounting).
 *
 * Output: one JSON line per turn (variant, conversation, turn, mode, latency to first text and to done, tokens, cost,
 * tool calls, receipts, factIds, answer text) plus a summary table on stdout. Quality is NOT scored automatically:
 * the answers are for human review (no LLM judge — it would spend more of the budget).
 *
 * The conversations below are written for this script (not copied from evals/**). They use the catalog data
 * bundled in src/data via the default CatalogRepository and an in-memory session store (no Upstash writes).
 */
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

export type Variant = { pipeline: "legacy" | "core"; model: "haiku" | "sonnet" | "opus"; routing: "haiku" | "selective" | "sonnet" };

const MODEL_IDS: Record<Variant["model"], string> = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5" };
const LIST_PRICE: Record<string, { input: number; output: number }> = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-opus-5-5": { input: 4, output: 20 },
};
export const MAX_BUDGET_USD = 50;
export const DEFAULT_VARIANTS = "legacy:haiku,legacy:sonnet,legacy:opus,legacy:selective,core:haiku,core:sonnet,core:opus";

export function parseVariant(s: string): Variant | null {
  const [pipeline, m] = s.split(":");
  if (pipeline !== "legacy" && pipeline !== "core") return null;
  if (m === "selective") return pipeline === "legacy" ? { pipeline, model: "haiku", routing: "selective" } : null; // core has no router
  if (m !== "haiku" && m !== "sonnet" && m !== "opus") return null;
  return { pipeline, model: m, routing: "haiku" };
}

export function variantName(v: Variant): string {
  return `${v.pipeline}:${v.routing === "selective" ? "selective" : v.model}`;
}

/** Worst-case USD of one turn (6 model calls, 40k input + 1.5k output each, no cache discount; selective may use Sonnet). */
export function worstTurnUsd(v: Variant): number {
  const id = v.routing === "selective" ? MODEL_IDS.sonnet : MODEL_IDS[v.model];
  const p = LIST_PRICE[id];
  return (6 * (40_000 * p.input + 1_500 * p.output)) / 1_000_000;
}

export type Gate = { ok: true; budgetUsd: number; variants: Variant[]; out: string } | { ok: false; reason: string };

/** Pure argument / environment gate. No network, no file reads. */
export function checkGate(argv: readonly string[], env: Record<string, string | undefined>): Gate {
  if (env.SPARKO_PAID_API !== "1") return { ok: false, reason: "refusing: SPARKO_PAID_API=1 is not set (this script spends money on the Anthropic API)" };
  const i = argv.indexOf("--budget-usd");
  if (i < 0 || i + 1 >= argv.length) return { ok: false, reason: "refusing: --budget-usd <usd> is required" };
  const budgetUsd = Number(argv[i + 1]);
  if (!Number.isFinite(budgetUsd) || budgetUsd <= 0 || budgetUsd > MAX_BUDGET_USD) return { ok: false, reason: `refusing: --budget-usd must be a number in (0, ${MAX_BUDGET_USD}]` };
  if (!env.ANTHROPIC_API_KEY) return { ok: false, reason: "refusing: ANTHROPIC_API_KEY is not in the environment (this script never reads .env)" };
  const vi = argv.indexOf("--variants");
  const names = (vi >= 0 ? (argv[vi + 1] ?? "") : DEFAULT_VARIANTS).split(",").filter(Boolean);
  const variants: Variant[] = [];
  for (const n of names) {
    const v = parseVariant(n);
    if (!v) return { ok: false, reason: `refusing: unknown variant ${n}` };
    variants.push(v);
  }
  if (!variants.length) return { ok: false, reason: "refusing: no variants" };
  const cheapest = Math.min(...variants.map(worstTurnUsd));
  if (cheapest > budgetUsd) return { ok: false, reason: `refusing: budget ${budgetUsd} USD is below one worst-case turn (${cheapest.toFixed(2)} USD)` };
  const oi = argv.indexOf("--out");
  const out = oi >= 0 && argv[oi + 1] ? argv[oi + 1] : path.join("..", "handover", "s7", "logs", "lead1-compare-live.jsonl");
  return { ok: true, budgetUsd, variants, out };
}

/** Multi-turn conversations written for this comparison (state, list ops, budgets, card / no card, undo). */
export const CONVERSATIONS: { id: string; spPlus: boolean | null; turns: string[] }[] = [
  {
    id: "zajtrk",
    spPlus: true,
    turns: [
      "Za nedeljski zajtrk za štiri bi rad nekaj v akciji, imam največ 20 evrov.",
      "Dodaj mleko brez laktoze in en jogurt.",
      "Toast imam doma, tega ne rabim.",
      "Koliko mi še ostane?",
      "Daj jogurta raje štiri.",
      "Razveljavi zadnjo spremembo.",
      "Shrani mleko v moj katalog.",
      "Kaj je zdaj na seznamu in koliko je skupaj?",
    ],
  },
  { id: "brez-kartice", spPlus: false, turns: ["Katera kava je ta teden najcenejša?", "Koliko bi stali dve taki?", "Je kaj cenejšega na kilogram?"] },
  { id: "neznana-kartica", spPlus: null, turns: ["Rabim olje in moko za palačinke.", "Koliko je to skupaj?"] },
  { id: "primerjava", spPlus: true, turns: ["Primerjaj dve najcenejši pivi v akciji.", "Za koliko je dražje drugo?", "Dodaj cenejšega na seznam, šest kosov."] },
  { id: "odsotnost", spPlus: true, turns: ["Imate v akciji avokado?", "Kaj pa limone?"] },
  { id: "pocisti", spPlus: true, turns: ["Dodaj maslo in kruh.", "Pravzaprav pobriši cel seznam.", "Kaj je na seznamu?"] },
];

type TurnRow = {
  variant: string;
  conversation: string;
  turn: number;
  mode: string | null;
  error: string | null;
  firstTextMs: number | null;
  doneMs: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  receipts: number;
  factIds: number;
  notice: string | null;
  text: string;
};

async function main(): Promise<void> {
  const gate = checkGate(process.argv.slice(2), process.env);
  if (!gate.ok) {
    console.error(gate.reason);
    process.exit(2);
  }
  const { createV2Engine } = await import("@/lib/assistant/v2/engine");
  const { createCoreEngine } = await import("@/lib/assistant/v2/core/engine");
  const { InMemorySessionStore } = await import("@/lib/assistant/v2/sessionStore");
  mkdirSync(path.dirname(gate.out), { recursive: true });
  let spent = 0;
  let stopped: string | null = null;
  const rows: TurnRow[] = [];
  outer: for (const v of gate.variants) {
    const name = variantName(v);
    const opts = { model: MODEL_IDS[v.model], routing: v.routing, sessionStore: new InMemorySessionStore(), log: () => {} };
    const engine = v.pipeline === "core" ? createCoreEngine(opts) : createV2Engine(opts);
    for (const conv of CONVERSATIONS) {
      const history: { role: "user" | "assistant"; text: string }[] = [];
      const conversationId = `cmp-${name}-${conv.id}`;
      for (let t = 0; t < conv.turns.length; t++) {
        if (spent + worstTurnUsd(v) > gate.budgetUsd) {
          stopped = `budget: spent ${spent.toFixed(4)} USD + worst-case turn ${worstTurnUsd(v).toFixed(4)} USD > ${gate.budgetUsd} USD (at ${name} / ${conv.id} / turn ${t + 1})`;
          break outer;
        }
        const text = conv.turns[t];
        const t0 = Date.now();
        let firstTextMs: number | null = null;
        let answer = "";
        const row: TurnRow = { variant: name, conversation: conv.id, turn: t + 1, mode: null, error: null, firstTextMs: null, doneMs: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, toolCalls: 0, receipts: 0, factIds: 0, notice: null, text: "" };
        for await (const e of engine.run({ userId: "compare-live", conversationId, turnId: `${conversationId}-${t + 1}`, text, history: [...history], spPlus: conv.spPlus, savedProductIds: [] })) {
          if (e.type === "text_delta") {
            firstTextMs ??= Date.now() - t0;
            answer += e.text;
          } else if (e.type === "receipt") row.receipts++;
          else if (e.type === "done") {
            row.mode = e.mode;
            row.notice = e.notice ?? null;
            row.costUsd = e.usage?.costUsd ?? 0;
            row.inputTokens = e.usage?.inputTokens ?? 0;
            row.outputTokens = e.usage?.outputTokens ?? 0;
            row.toolCalls = e.usage?.toolCalls ?? 0;
            row.factIds = e.factIds?.length ?? 0;
          } else if (e.type === "error") row.error = e.code;
        }
        row.firstTextMs = firstTextMs;
        row.doneMs = Date.now() - t0;
        row.text = answer;
        spent += row.costUsd;
        rows.push(row);
        appendFileSync(gate.out, `${JSON.stringify(row)}\n`);
        history.push({ role: "user", text }, { role: "assistant", text: answer });
      }
    }
  }
  const by = new Map<string, TurnRow[]>();
  for (const r of rows) by.set(r.variant, [...(by.get(r.variant) ?? []), r]);
  const p50 = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : NaN);
  console.log("variant            turns  live  fallback  error  p50 first-text ms  p50 done ms  cost USD");
  for (const [n, rs] of by) {
    const firsts = rs.map((r) => r.firstTextMs).filter((x): x is number => x !== null);
    console.log(
      `${n.padEnd(18)} ${String(rs.length).padStart(5)} ${String(rs.filter((r) => r.mode === "live").length).padStart(5)} ${String(rs.filter((r) => r.mode === "fallback").length).padStart(9)} ${String(rs.filter((r) => r.error).length).padStart(6)} ${String(p50(firsts)).padStart(18)} ${String(p50(rs.map((r) => r.doneMs))).padStart(12)} ${rs.reduce((s, r) => s + r.costUsd, 0).toFixed(4).padStart(9)}`,
    );
  }
  console.log(`spent ${spent.toFixed(4)} USD of ${gate.budgetUsd} USD; rows in ${gate.out}${stopped ? `\nSTOPPED ${stopped}` : ""}`);
}

if (process.argv[1] && path.basename(process.argv[1]).startsWith("compare-live")) {
  main().catch((e) => {
    console.error(`compare-live failed: ${(e as { name?: string })?.name ?? "error"}`);
    process.exit(1);
  });
}
