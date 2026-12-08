// R5 blind search-probe scorer (S7 Task B). Runs search_products (production wiring, retention-aware repository)
// over a probe file and prints AGGREGATES ONLY: per probe class, hit@1 / hit@5 on the expected ids, match_quality
// agreement with the label, and for absent probes the empty-response and not_in_catalog rates, each with a 95 %
// Wilson interval. Deterministic: no network, no LLM. Per-probe rows go only to --out, which must be outside the repo.
//
//   npx tsx evals/v2/search-fresh.ts --probes <file.json> [--as-of 2026-12-08] [--out <outside-repo>.json]
//
// Probe file: { items: [{ id, query, cls, expectedIds: string[], expectedMatchQuality, acceptMatchQuality?: string[] }] }.
import { readFileSync } from "node:fs";
import type { ToolContext } from "../../src/lib/assistant/v2/contracts";
import { createCatalogTools } from "../../src/lib/assistant/v2/tools";
import { argValue, writeOutsideRepo } from "./io";
import { ratio } from "./scorer";

type Probe = {
  id: string;
  query: string;
  cls: string;
  expectedIds: string[];
  expectedMatchQuality: "full" | "partial" | "fuzzy" | "none";
  acceptMatchQuality?: string[];
};
type Row = { id: string; cls: string; mq: string | null; mqOk: boolean; hit1: boolean | null; hit5: boolean | null; empty: boolean; notInCatalog: boolean | null };

async function main(argv: string[]): Promise<number> {
  const probesPath = argValue(argv, "--probes");
  if (!probesPath) {
    console.error("usage: --probes <file.json> [--as-of YYYY-MM-DD] [--out <outside-repo>.json]");
    return 2;
  }
  const asOf = argValue(argv, "--as-of") ?? "2026-12-08";
  const out = argValue(argv, "--out");
  const probes: Probe[] = JSON.parse(readFileSync(probesPath, "utf8")).items;
  const search = createCatalogTools().find((t) => t.name === "search_products");
  if (!search) throw new Error("search_products tool not found");
  const ctx: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf, spPlus: false, savedProductIds: [] };

  const rows: Row[] = [];
  for (const p of probes) {
    const parsed = search.parse({ query: p.query, limit: 10, offset: 0 });
    if (!parsed.ok) throw new Error(`probe ${p.id}: invalid input`);
    const res = await search.run(parsed.value, ctx);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data = res.ok ? (res.data as any) : null;
    const ids: string[] = (data?.results ?? []).map((r: { product_id: string }) => r.product_id);
    const mq: string | null = data?.match_quality ?? null;
    const accept = new Set([p.expectedMatchQuality, ...(p.acceptMatchQuality ?? [])]);
    const want = new Set(p.expectedIds);
    rows.push({
      id: p.id,
      cls: p.cls,
      mq,
      mqOk: mq !== null && accept.has(mq as Probe["expectedMatchQuality"]),
      hit1: want.size ? want.has(ids[0]) : null,
      hit5: want.size ? ids.slice(0, 5).some((x) => want.has(x)) : null,
      empty: ids.length === 0,
      notInCatalog: typeof data?.not_in_catalog === "boolean" ? data.not_in_catalog : null,
    });
  }

  const agg = (rs: Row[]) => {
    const withIds = rs.filter((r) => r.hit5 !== null);
    const absent = rs.filter((r) => r.cls === "absent");
    return {
      n: rs.length,
      matchQualityAgree: ratio(rs.filter((r) => r.mqOk).length, rs.length),
      hit1: ratio(withIds.filter((r) => r.hit1).length, withIds.length),
      hit5: ratio(withIds.filter((r) => r.hit5).length, withIds.length),
      absentEmpty: ratio(absent.filter((r) => r.empty).length, absent.length),
      absentNotInCatalog: ratio(absent.filter((r) => r.notInCatalog === true).length, absent.length),
    };
  };
  const classes = [...new Set(rows.map((r) => r.cls))].sort();
  const report = {
    probes: probesPath.replace(/^.*[\\/]/, ""),
    asOf,
    overall: agg(rows),
    perClass: Object.fromEntries(classes.map((c) => [c, agg(rows.filter((r) => r.cls === c))])),
  };
  console.log(JSON.stringify(report, null, 1));
  if (out) writeOutsideRepo(out, { ...report, rows });
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => (process.exitCode = code),
  (err) => {
    console.error(err);
    process.exitCode = 1;
  },
);
