/**
 * Byte-faithful writers for the dataset files. catalog.json / historical.json are written by the Python pipeline in
 * compact form, and some of their floats are printed as `0.0` (not reproducible from the parsed value). So an
 * object that has not changed is re-emitted from its ORIGINAL raw text; only new or changed objects are serialised.
 * Unchanged input => byte-identical output (asserted by tests/current/ingest-datasets.test.ts).
 */
import { serializeKnowledge } from "../../catalog/build-knowledge";
import type { KnowledgeFile } from "../../../src/lib/catalog/knowledge";
import type { DataFile } from "./paths";
import type { Loaded } from "./types";

/** End index (exclusive) of the JSON object starting at `start` ("{"), string-aware. */
function objectEnd(text: string, start: number): number {
  let depth = 0;
  let inStr = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  throw new Error("unterminated object");
}

/** Raw texts of every compact `{"id":…}` object in the given texts, by id. */
export function rawObjectsById(texts: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const text of texts) {
    let i = text.indexOf('{"id":');
    while (i >= 0) {
      const end = objectEnd(text, i);
      const raw = text.slice(i, end);
      const id = (JSON.parse(raw) as { id: string }).id;
      out.set(id, [...(out.get(id) ?? []), raw]);
      i = text.indexOf('{"id":', i + 6);
    }
  }
  return out;
}

const hasId = (v: unknown): v is { id: string } => !!v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string";

/** Compact JSON (Python `separators=(",",":")` style) that reuses raw texts of unchanged id-objects. */
export function compactPreserving(value: Record<string, unknown>, raw: Map<string, string[]>): string {
  const element = (el: unknown): string => {
    const json = JSON.stringify(el);
    if (hasId(el)) for (const r of raw.get(el.id) ?? []) if (JSON.stringify(JSON.parse(r)) === json) return r;
    return json;
  };
  const parts = Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}:${Array.isArray(v) ? `[${v.map(element).join(",")}]` : JSON.stringify(v)}`);
  return `{${parts.join(",")}}\n`;
}

/** Serialises a loaded dataset to its file bytes. `previous` = raw texts to preserve (the base version's files). */
export function serializeDataset(d: Loaded, previous: Partial<Record<DataFile, string>> = {}): Record<DataFile, string> {
  const raw = rawObjectsById([previous["catalog.json"] ?? "", previous["historical.json"] ?? ""]);
  return {
    "catalog.json": compactPreserving(d.catalog as unknown as Record<string, unknown>, raw),
    "historical.json": compactPreserving(d.historical as unknown as Record<string, unknown>, raw),
    "product-knowledge.json": serializeKnowledge(d.knowledge as KnowledgeFile),
    "catalog-sources.json": JSON.stringify(d.sources, null, 1) + "\n",
    "historical-sources.json": JSON.stringify(d.historicalSources, null, 1) + "\n",
    "future-promos.json": JSON.stringify(d.futurePromos, null, 2) + "\n",
    "id-aliases.json": JSON.stringify(d.aliases, null, 2) + "\n",
  };
}
