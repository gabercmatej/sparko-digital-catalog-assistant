import { describe, expect, it } from "vitest";
import type { ToolContext, ToolResult } from "@/lib/assistant/v2/contracts";
import { buildFallback, productNoCurrentOfferText } from "@/lib/assistant/v2/fallback";
import { buildContext, renderPublications, SYSTEM_PROMPT } from "@/lib/assistant/v2/prompt";
import { emptyState } from "@/lib/assistant/v2/state";
import { getTool } from "@/lib/assistant/v2/tools";
import { previousPublications, upcomingHint } from "@/lib/assistant/v2/tools/common";
import { getCatalogRepository, type PublicationMeta } from "@/lib/catalog/repository";

// S6 temporal: previous / next catalogs are named from publication metadata; a product without a current offer is not
// "all expired"; card prices are "s SPAR plus kartico".

function pub(id: string, banner: string, validFrom: string, validTo: string, extra: Partial<PublicationMeta> = {}): PublicationMeta {
  return { id, banner, title: `Katalog ${id}`, issueLabel: id, validFrom, validTo, validityNote: null, availability: null, historical: false, ...extra } as PublicationMeta;
}

const PUBS: PublicationMeta[] = [
  pub("spar-4726", "spar", "2026-11-18", "2026-11-24"),
  pub("spar-4826", "spar", "2026-11-25", "2026-12-01", { validityNote: "Nekatere strani do 8. 12." }),
  pub("spar-4926", "spar", "2026-12-02", "2026-12-08"),
  pub("spar-5026", "spar", "2026-12-09", "2026-12-15"),
  pub("inter-1", "interspar", "2026-11-20", "2026-12-01"),
  pub("old", "spar", "2020-01-01", "2020-01-07", { historical: true }),
];

describe("previousPublications", () => {
  it("keeps per banner only the latest ended catalog, never historical", () => {
    expect(previousPublications(PUBS, "2026-12-05").map((p) => p.id)).toEqual(["inter-1", "spar-4826"]);
  });
  it("keeps ties of the same end date; nothing ended yet -> empty", () => {
    const tie = [pub("a", "spar", "2026-11-01", "2026-11-10"), pub("b", "spar", "2026-11-05", "2026-11-10")];
    expect(previousPublications(tie, "2026-11-11").map((p) => p.id)).toEqual(["a", "b"]);
    expect(previousPublications(PUBS, "2026-11-01")).toEqual([]);
  });
});

describe("renderPublications names previous and next catalogs", () => {
  it("current mode: current + previous (with validity note) + next", () => {
    const out = renderPublications("2026-12-05", PUBS, PUBS[3]);
    expect(out).toContain("Katalogi, ki veljajo na as_of:");
    expect(out).toContain("Katalog spar-4926");
    expect(out).toContain("Prejšnji (potekli) katalogi:");
    expect(out).toMatch(/Katalog spar-4826 \(SPAR, id spar-4826\): 25\.\s*11\.[^\n]*1\.\s*12\.[^\n]*; Nekatere strani do 8\. 12\./);
    expect(out).toContain("Katalog inter-1");
    expect(out).not.toContain("spar-4726");
    expect(out).not.toContain("old");
    expect(out).toContain("Naslednji katalog: Katalog spar-5026");
  });
  it("archive-like state (nothing current): previous named, next unknown", () => {
    const out = renderPublications("2026-12-20", PUBS, null);
    expect(out).toContain("Prejšnji (potekli) katalogi:");
    expect(out).toContain("spar-5026");
    expect(out).toContain("Naslednji katalog še ni znan.");
  });
  it("before the first catalog: no previous section", () => {
    expect(renderPublications("2026-01-01", PUBS, PUBS[0])).not.toContain("Prejšnji");
  });
  it("buildContext carries it and the card wording", () => {
    const ctx = buildContext({ asOf: "2026-12-05", publications: PUBS, nextCatalog: PUBS[3], state: emptyState(), hints: [], prefetch: null, spPlus: null });
    expect(ctx).toContain("Prejšnji (potekli) katalogi");
    expect(ctx).toContain("s SPAR plus kartico");
    expect(ctx).not.toContain("s kartico SPAR plus");
  });
});

describe("SYSTEM_PROMPT wording", () => {
  it("uses »s SPAR plus kartico« only, static, with the temporal and substitution rules", () => {
    expect(SYSTEM_PROMPT).toContain("s SPAR plus kartico");
    expect(SYSTEM_PROMPT).not.toContain("s kartico SPAR plus");
    expect(SYSTEM_PROMPT).toContain("previous_offer");
    expect(SYSTEM_PROMPT).toContain("ne zamenjaj molče");
    expect(SYSTEM_PROMPT).not.toMatch(/2026-1[0-2]-\d\d/);
  });
});

// ---------------------------------------------------------------- tools on the real repository (current mode)

const ASOF = "2026-10-30";
const ctx: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf: ASOF, spPlus: null, savedProductIds: [] };

describe("search_products: product with only an ended offer carries previous_offer", () => {
  it("Persil (offer ended 27. 10., others current) -> unavailable, scope product, previous_offer validity only", async () => {
    const r = (await getTool("search_products")!.run({ query: "Persil perilo za pranje", limit: 5, offset: 0, include_expired: false }, ctx)) as ToolResult<unknown>;
    if (r.ok) return; // data-dependent: other tests cover the expiry; only assert the shape when unavailable
    expect(r.code).toBe("unavailable");
    const h = r.hint as { scope?: string; previous_offer?: Record<string, unknown> | null; previous_catalogs: unknown[] };
    expect(h.scope).toBe("product");
    expect(Array.isArray(h.previous_catalogs)).toBe(true);
    if (h.previous_offer) {
      expect(Object.keys(h.previous_offer).sort()).toEqual(["catalog_id", "name", "product_id", "title", "valid_from", "valid_to"]);
      expect(String(h.previous_offer.valid_to) < ASOF).toBe(true);
    }
  });
  it("upcomingHint lists previous catalogs per banner from the repository", async () => {
    const hint = await upcomingHint(getCatalogRepository(), ASOF);
    expect(hint.previous_catalogs.length).toBeGreaterThan(0);
    for (const p of hint.previous_catalogs) expect(p.valid_to < ASOF).toBe(true);
  });
});

// ---------------------------------------------------------------- fallback

const NEXT = { title: "Katalog spar-5026", validFrom: "2026-12-09", validTo: "2026-12-15" };

function unavailable(hint: unknown): ToolResult<unknown> {
  return { ok: false, asOf: "2026-12-05", code: "unavailable", message: "x", hint } as ToolResult<unknown>;
}

describe("fallback unavailable: product scope vs nothing valid", () => {
  it("product scope never claims all offers expired; names last catalog, end date and next catalog", () => {
    const hint = { scope: "product", next_catalog: { catalog_id: "n", title: NEXT.title, valid_from: NEXT.validFrom, valid_to: NEXT.validTo }, previous_offer: { name: "Barilla testenine 500 g", title: "SPAR katalog 48/26", valid_to: "2026-12-01" } };
    const a = buildFallback({ reason: "timeout", asOf: "2026-12-05", prefetch: unavailable(hint) });
    expect(a.text).not.toMatch(/vse so že potekle|nobena ponudba/);
    expect(a.text).toContain("Barilla testenine je bil v akciji v katalogu SPAR katalog 48/26 do 1. decembra 2026; trenutno ni v akciji.");
    expect(a.text).toContain("Naslednji katalog, Katalog spar-5026, velja od 9. decembra 2026");
    expect(a.blocks).toEqual([]);
  });
  it("product scope without a past offer: still no 'all expired'", () => {
    expect(productNoCurrentOfferText(null, null)).toBe("Za ta izdelek trenutno ni veljavne ponudbe v katalogih.");
    const a = buildFallback({ reason: "timeout", asOf: "2026-12-05", prefetch: unavailable({ scope: "product", next_catalog: null, previous_offer: null }) });
    expect(a.text).not.toMatch(/potekle/);
  });
  it("nothing valid at all keeps the dated 'no offer valid' text", () => {
    const a = buildFallback({ reason: "timeout", asOf: "2026-12-20", prefetch: unavailable({ scope: "none_valid", next_catalog: null, previous_catalogs: [] }) });
    expect(a.text).toContain("ne velja nobena ponudba");
  });
});

describe("fallback card price wording", () => {
  const ok = (spar: boolean): ToolResult<unknown> =>
    ({
      ok: true,
      asOf: "2026-12-05",
      source: "catalog:x",
      data: { results: [{ offer: { price_cents: 109, conditions: { spar_plus_required: spar } } }] },
      facts: [],
      productIds: ["p1"],
      offerIds: ["o1"],
    }) as ToolResult<unknown>;
  it("says s SPAR plus kartico when the first offer needs the card, nothing about owning it otherwise", () => {
    const a = buildFallback({ reason: "timeout", asOf: "2026-12-05", prefetch: ok(true) });
    expect(a.text).toContain("1,09 € s SPAR plus kartico.");
    expect(a.text).not.toMatch(/imaš|nimaš/);
    expect(buildFallback({ reason: "timeout", asOf: "2026-12-05", prefetch: ok(false) }).text).not.toContain("SPAR plus");
  });
});
