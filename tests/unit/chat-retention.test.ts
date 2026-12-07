/**
 * Chat V2 under the client-testing catalog retention policy (`@/lib/catalogRetention`).
 *
 * The production config names the S6 catalogs, absent from the pinned V3.1 data, so here the config is mocked to
 * retain V3.1's spar-4326 (21.–27. 10.; some offers to 3. 11.) and spar-4426 (28. 10.–3. 11.) — the same code path as
 * the real ids. interspar-1526, despar-koper-1626, mega-spar-0826 and spar-online-4426 are then "old" catalogs that
 * Chat must never show. Dates (stand-ins for the release dates):
 *   2026-10-15 before any validity
 *   2026-10-22 during spar-4326 (bonboni current)
 *   2026-10-30 mixed: spar-4326 expired-retained, spar-4426 current            (~ 2026-12-07)
 *   2026-11-20 most retained offers expired, spar-4426 page rules (to 30. 11.) still run   (~ mid-December)
 *   2026-12-05 every retained offer expired: archive mode                                  (~ 2027-01-05)
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/config/catalogRetention", async (orig) => {
  const m = await orig<typeof import("@/config/catalogRetention")>();
  return { ...m, CATALOG_RETENTION: { ...m.CATALOG_RETENTION, retainedCatalogIds: ["spar-4326", "spar-4426"] } };
});

import { CATALOG_RETENTION } from "@/config/catalogRetention";
import type { EngineEvent, ToolContext, ToolResult } from "@/lib/assistant/v2/contracts";
import { createV2Engine } from "@/lib/assistant/v2/engine";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { buildContext, RETENTION_RULE } from "@/lib/assistant/v2/prompt";
import { chatArchiveIds, chatCatalogMode, chatRepository, chatRetentionNotice, retainedExpiredOffer, retentionOn } from "@/lib/assistant/v2/retention";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import { emptyState } from "@/lib/assistant/v2/state";
import { getTool } from "@/lib/assistant/v2/tools";
import { pickOffer } from "@/lib/assistant/v2/tools/common";
import { validateText } from "@/lib/assistant/v2/validator";
import { getCatalogRepository } from "@/lib/catalog/repository";

const NOTICE = CATALOG_RETENTION.notice;
const BONBONI = "bonboni-halloween-4326"; // spar-4326, 1,39 €, to 27. 10.
const KOZAREC = "steklen-kozarcek-lobanja-4326"; // spar-4326, explicit to 3. 11.
const SOPEK = "sopek-nageljnov-4426"; // spar-4426, to 3. 11.
const BUCA = "papirnata-buca-1526"; // interspar-1526 (not retained)
const repo = getCatalogRepository();
const ctxAt = (asOf: string): ToolContext => ({ userId: "u", conversationId: "c", turnId: "t", asOf, spPlus: null, savedProductIds: [] });
const run = async <T,>(name: string, input: unknown, asOf: string) => (await getTool(name)!.run(input, ctxAt(asOf))) as ToolResult<T>;
const search = (query: string, asOf: string) =>
  run<{ product_id: string; offer: { offer_id?: string; status: string; validity_label?: string; catalog_title?: string } }[] | { results: never[] }>(
    "search_products",
    { query, max_price_cents: 0, diet: "none", exclude_terms: "", banner: "all", include_expired: false, limit: 8, offset: 0 },
    asOf,
  );
const ENV = "NEXT_PUBLIC_SPARKO_CATALOG_RETENTION";

afterEach(() => {
  delete process.env[ENV];
});

function rows(r: ToolResult<unknown>): Record<string, unknown>[] {
  if (!r.ok) return [];
  const d = r.data as unknown;
  if (Array.isArray(d)) return d as Record<string, unknown>[];
  const o = d as Record<string, unknown>;
  return ((o.results ?? o.products ?? o.lines ?? o.rows ?? []) as Record<string, unknown>[]);
}

describe("policy switch", () => {
  it("is on with the mocked config, off with the env switch", () => {
    expect(retentionOn()).toBe(true);
    process.env[ENV] = "off";
    expect(retentionOn()).toBe(false);
    expect(chatRepository(repo)).toBe(repo);
  });
});

describe("old (non-retained) catalogs never reach Chat", () => {
  it("publications, products and active offers are limited to retained catalogs", async () => {
    const chat = chatRepository(repo);
    expect((await chat.listPublications()).map((p) => p.id).sort()).toEqual(["spar-4326", "spar-4426"]);
    const ids = new Set((await chat.listProducts()).map((p) => p.id));
    expect(ids.has(BONBONI)).toBe(true);
    expect(ids.has(BUCA)).toBe(false);
    for (const v of await chat.activeOffers("2026-10-22")) expect(["spar-4326", "spar-4426"]).toContain(v.catalog.id);
  });
  it("search does not return an interspar-1526 product while it is valid", async () => {
    const r = await search("Papirnata buča", "2026-10-22");
    expect(rows(r).some((x) => x.product_id === BUCA)).toBe(false);
  });
});

describe("catalog mode and usable archive per date", () => {
  it("before validity: nothing usable, nothing expired, no notice", async () => {
    expect(await chatArchiveIds(repo, "2026-10-15")).toEqual([]);
    expect(await pickOffer(repo, BONBONI, "2026-10-15", false)).toBeNull();
    expect(chatRetentionNotice(new Date("2026-10-15T10:00:00+02:00"))).toBeNull();
  });
  it("during validity: current offer, unlabelled", async () => {
    expect((await chatCatalogMode(repo, "2026-10-22")).mode).toBe("current");
    const v = await pickOffer(repo, BONBONI, "2026-10-22", false);
    expect(v?.status).toBe("current");
    const r = await search("Bonboni Halloween", "2026-10-22");
    const hit = rows(r).find((x) => x.product_id === BONBONI) as { archived?: true; offer: Record<string, unknown> } | undefined;
    expect(hit?.offer.status).toBe("current");
    expect(hit?.offer.validity_label).toBeUndefined();
    expect(hit?.archived).toBeUndefined();
  });
  it("mixed (spar-4326 expired, spar-4426 current): current mode, retained expired offer stays usable", async () => {
    expect((await chatCatalogMode(repo, "2026-10-30")).mode).toBe("current");
    expect(await chatArchiveIds(repo, "2026-10-30")).toEqual(["spar-4326", "spar-4426"]);
    const v = await pickOffer(repo, BONBONI, "2026-10-30", false);
    expect(v?.status).toBe("expired");
    expect(v?.catalog.id).toBe("spar-4326");
    expect((await pickOffer(repo, KOZAREC, "2026-10-30", false))?.status).toBe("current");
    expect(retainedExpiredOffer("offer-bonboni-halloween-4326", "2026-10-30")).toBe(true);
    expect(retainedExpiredOffer("offer-papirnata-buca-1526", "2026-10-30")).toBe(false);
    expect(chatRetentionNotice(new Date("2026-10-30T10:00:00+01:00"))).toBe(NOTICE);
  });
  it("page rules still running (~ mid-December): current mode, expired retained offers usable", async () => {
    expect((await chatCatalogMode(repo, "2026-11-20")).mode).toBe("current");
    expect((await pickOffer(repo, SOPEK, "2026-11-20", false))?.status).toBe("expired");
    expect((await pickOffer(repo, BONBONI, "2026-11-20", false))?.status).toBe("expired");
  });
  it.each(["2026-12-05", "2027-01-05"])("%s: archive mode over every retained catalog", async (d) => {
    const m = await chatCatalogMode(repo, d);
    expect(m.mode).toBe("archive");
    expect(m.archive?.catalogIds).toEqual(["spar-4326", "spar-4426"]);
    expect((await pickOffer(repo, SOPEK, d, false))?.status).toBe("expired");
    expect((await pickOffer(repo, BONBONI, d, false))?.status).toBe("expired");
  });
});

describe("tools label retained expired offers with their printed validity", () => {
  it("search_products (mixed date): archived, catalog title, 'Veljalo … 27. 10. 2026'", async () => {
    const hit = rows(await search("Bonboni Halloween", "2026-10-30")).find((x) => x.product_id === BONBONI) as { archived?: true; offer: Record<string, unknown> } | undefined;
    expect(hit).toBeDefined();
    expect(hit!.archived).toBe(true);
    expect(hit!.offer.status).toBe("expired");
    expect(String(hit!.offer.validity_label)).toMatch(/^Veljalo .*27\.\s*10\.\s*2026/);
    expect(hit!.offer.catalog_title).toBeTruthy();
  });
  it("price_basket and compare_products keep the label; current lines stay unlabelled", async () => {
    const b = await run<{ lines: Record<string, unknown>[] }>("price_basket", { lines: [{ product_id: BONBONI, packs: 2, grams: 0 }, { product_id: SOPEK, packs: 1, grams: 0 }], budget_cents: 0, servings: 0 }, "2026-10-30");
    expect(b.ok).toBe(true);
    const lines = (b.ok ? b.data.lines : []) as Record<string, unknown>[];
    const bon = lines.find((l) => l.product_id === BONBONI)!;
    const sop = lines.find((l) => l.product_id === SOPEK)!;
    expect(bon.archived).toBe(true);
    expect(String(bon.validity_label)).toMatch(/^Veljalo/);
    expect(bon.line_cents).toBe(278);
    expect(sop.validity_label).toBeUndefined();
    const c = await run<unknown>("compare_products", { product_ids: [BONBONI, SOPEK] }, "2026-10-30");
    const crow = rows(c).find((x) => x.product_id === BONBONI) as { offer: Record<string, unknown> } | undefined;
    expect(String(crow?.offer.validity_label)).toMatch(/^Veljalo/);
  });
  it("get_active_offers (mixed date): current rows first, retained expired rows after, archived", async () => {
    const r = await run<unknown>("get_active_offers", { category: "", banner: "all", sort: "relevance", limit: 30, offset: 0 }, "2026-10-30");
    const rs = rows(r) as { product_id: string; archived?: true; offer: Record<string, unknown> }[];
    expect(rs.length).toBeGreaterThan(0);
    const firstArchived = rs.findIndex((x) => x.archived);
    if (firstArchived >= 0) expect(rs.slice(firstArchived).every((x) => x.archived)).toBe(true);
    for (const x of rs) expect(x.product_id).not.toBe(BUCA);
  });
  it.each(["2026-11-20", "2027-01-05"])("%s: search still returns the retained offer, labelled", async (d) => {
    const hit = rows(await search("Šopek nageljnov", d)).find((x) => x.product_id === SOPEK) as { archived?: true; offer: Record<string, unknown> } | undefined;
    expect(hit?.archived).toBe(true);
    expect(String(hit?.offer.validity_label)).toMatch(/^Veljalo .*3\.\s*11\.\s*2026/);
  });
});

describe("ledger, validator, prompt", () => {
  it("a retained expired price is usable but never 'current'", () => {
    const l = new TurnLedger("2026-10-30");
    l.addResult({ facts: [{ kind: "price", productId: BONBONI, offerId: "offer-bonboni-halloween-4326", cents: 139, label: "price" }], productIds: [BONBONI], offerIds: ["offer-bonboni-halloween-4326"] });
    expect(l.usable("offer-bonboni-halloween-4326")).toBe(true);
    expect(l.usable("offer-papirnata-buca-1526")).toBe(false); // expired, not retained
    expect(l.archivedOnlyMoney(139)).toBe(true);
    expect(validateText("Bonboni Halloween trenutno stanejo 1,39 €.", l).some((v) => v.kind === "currentness")).toBe(true);
    expect(validateText("Bonboni Halloween so v katalogu SPAR stali 1,39 € (veljalo do 27. 10. 2026).", l).some((v) => v.kind === "currentness")).toBe(false);
  });
  it("RETENTION_RULE is in the context only while the policy is on", () => {
    const ctx = { asOf: "2026-10-30", publications: [], nextCatalog: null, state: emptyState(), hints: [], prefetch: null, spPlus: null };
    expect(buildContext(ctx)).toContain(RETENTION_RULE);
    process.env[ENV] = "off";
    expect(buildContext(ctx)).not.toContain(RETENTION_RULE);
  });
});

async function turn(engine: ReturnType<typeof createV2Engine>, text: string, now: Date, history: { role: "user" | "assistant"; text: string }[], turnId: string) {
  let out = "";
  const blocks: string[] = [];
  for await (const ev of engine.run({ userId: "u", conversationId: "c", turnId, text, history, spPlus: true, savedProductIds: [], now } as never) as AsyncIterable<EngineEvent>) {
    if (ev.type === "text_delta") out += ev.text;
    else if (ev.type === "block") blocks.push(ev.block.type);
  }
  return { out, blocks };
}
const count = (s: string) => s.split(NOTICE).length - 1;

describe("engine: the retention notice appears at most once per conversation", () => {
  it.each([
    ["mixed date (~ 2026-12-07)", new Date("2026-10-30T10:00:00+01:00"), "Koliko stanejo Bonboni Halloween?"],
    ["archive date (~ 2027-01-05)", new Date("2027-01-05T10:00:00+01:00"), "Koliko stane Šopek nageljnov?"],
  ])("%s", async (_n, now, q) => {
    const engine = createV2Engine({ client: null, sessionStore: new InMemorySessionStore(), log: () => {} });
    const t1 = await turn(engine, q, now, [], "t1");
    expect(count(t1.out)).toBe(1);
    expect(t1.out).not.toMatch(/arhivskega kataloga, ki je veljal/);
    const t2 = await turn(engine, q, now, [{ role: "user", text: q }, { role: "assistant", text: t1.out }], "t2");
    expect(count(t2.out)).toBe(0);
  });
  it("no notice for a reply with only current cards", async () => {
    const engine = createV2Engine({ client: null, sessionStore: new InMemorySessionStore(), log: () => {} });
    const t = await turn(engine, "Koliko stane Šopek nageljnov?", new Date("2026-10-30T10:00:00+01:00"), [], "t1");
    expect(count(t.out)).toBe(0);
  });
  it("policy off (env): no retention notice, old behaviour", async () => {
    process.env[ENV] = "off";
    const engine = createV2Engine({ client: null, sessionStore: new InMemorySessionStore(), log: () => {} });
    const t = await turn(engine, "Koliko stane Šopek nageljnov?", new Date("2027-01-05T10:00:00+01:00"), [], "t1");
    expect(count(t.out)).toBe(0);
    expect(t.out).not.toMatch(/Veljalo/);
  });
});
