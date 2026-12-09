/**
 * S8 Lead 4 wave 2: the self-contained desktop recommendations section (DesktopRecommendations + its data hook).
 *
 * Proof by test (not inspection) that with NEXT_PUBLIC_SPARKO_PERSONALIZATION OFF the section renders nothing at all,
 * sends nothing and stores nothing: the component returns null before any hook runs, server rendering yields an
 * empty string, and the loader makes no fetch call and no browser-storage access. Positive controls (switch ON) show
 * the same probes DO reach fetch, so the OFF assertions are not vacuous. fetch is a local spy; no network, no model.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { products } from "@/lib/catalog";
import type { RecItem } from "@/lib/personalization/rank";
import { resetPersonalizationClient } from "@/components/personalization/api";
import { DesktopRecommendations, DesktopRecommendationsList } from "@/components/personalization/DesktopRecommendations";
import { loadDesktopRecommendations } from "@/components/personalization/useDesktopRecommendations";

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
let enabled = false;
let serverItems: RecItem[] = [];
let storageOps: string[] = [];

const P1 = products[0].id;
const P2 = products[1].id;
const item = (productId: string, reasonText = "Predlagano, ker pogosto iščeš kavo."): RecItem => ({
  productId,
  offerId: "o-" + productId,
  reasonCode: "frequent_search_category",
  reasonText,
  personalized: true,
});

function fakeFetch(url: string, init: RequestInit = {}) {
  const method = init.method ?? "GET";
  calls.push({ url, method, body: init.body ? JSON.parse(String(init.body)) : undefined });
  const body = url.endsWith("/recommendations") ? { enabled, items: enabled ? serverItems : [] } : { enabled, preferences: [] };
  return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
}

/** A Storage double that records every access, installed as localStorage and sessionStorage. */
function spyStorage(name: string): Storage {
  const rec = (op: string) => () => {
    storageOps.push(`${name}.${op}`);
    return null;
  };
  return { getItem: rec("getItem"), setItem: rec("setItem"), removeItem: rec("removeItem"), clear: rec("clear"), key: rec("key"), length: 0 } as unknown as Storage;
}

function setFlag(v: string | undefined) {
  if (v === undefined) {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_PERSONALIZATION", "");
    delete process.env.NEXT_PUBLIC_SPARKO_PERSONALIZATION;
  } else vi.stubEnv("NEXT_PUBLIC_SPARKO_PERSONALIZATION", v);
}

beforeEach(() => {
  calls = [];
  storageOps = [];
  enabled = false;
  serverItems = [];
  resetPersonalizationClient();
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
  vi.stubGlobal("localStorage", spyStorage("localStorage"));
  vi.stubGlobal("sessionStorage", spyStorage("sessionStorage"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe.each([
  ["unset", undefined],
  ["off", "off"],
  ["OFF", "OFF"],
  ["garbage", "maybe"],
])("switch %s: nothing rendered, sent or stored", (_label, value) => {
  beforeEach(() => setFlag(value));

  it("the component returns null before any hook runs (no element, no layout space)", () => {
    // Called as a plain function: DesktopRecommendations itself calls no hook, and null means the panel (the only
    // place the data hook runs) is never mounted.
    expect(DesktopRecommendations({ onSelect: () => {} })).toBeNull();
    expect(renderToStaticMarkup(createElement(DesktopRecommendations, { onSelect: () => {} }))).toBe("");
    expect(calls).toEqual([]);
    expect(storageOps).toEqual([]);
  });

  it("the loader makes no request and touches no storage, even for an opted-in user with saved products", async () => {
    enabled = true;
    serverItems = [item(P1)];
    expect(await loadDesktopRecommendations([P1, P2], 4)).toBeNull();
    expect(calls).toEqual([]);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(storageOps).toEqual([]);
  });
});

describe("switch ON (positive controls)", () => {
  beforeEach(() => setFlag("on"));

  it("not opted in: one consent check without product ids, then nothing", async () => {
    expect(await loadDesktopRecommendations([P1, P2], 4)).toBeNull();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET /api/personalization"]);
    expect(JSON.stringify(calls)).not.toContain(P1);
    expect(storageOps).toEqual([]);
  });

  it("opted in: consent check, then the home-surface request with the saved ids and the limit", async () => {
    enabled = true;
    serverItems = [item(P1), item(P2, "Tudi iz aktualnih katalogov.")];
    const items = await loadDesktopRecommendations([P1], 4);
    expect(items?.map((i) => i.productId)).toEqual([P1, P2]);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET /api/personalization", "POST /api/personalization/recommendations"]);
    expect(calls[1].body).toMatchObject({ surface: "home", savedProductIds: [P1], limit: 4 });
    expect(storageOps).toEqual([]);
  });

  it("opted in but nothing to show, or a server error: null (renders nothing)", async () => {
    enabled = true;
    serverItems = [];
    expect(await loadDesktopRecommendations([], 4)).toBeNull();
    resetPersonalizationClient();
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("offline"))));
    expect(await loadDesktopRecommendations([], 4)).toBeNull();
  });

  it("items without a reason are never shown; the limit is respected", async () => {
    enabled = true;
    serverItems = [item(P1, " "), item(P2), item(products[2].id), item(products[3].id)];
    const items = await loadDesktopRecommendations([], 2);
    expect(items?.map((i) => i.productId)).toEqual([P2, products[2].id]);
  });

  it("server render before the data arrives is empty (no placeholder, no layout space)", () => {
    expect(renderToStaticMarkup(createElement(DesktopRecommendations, { onSelect: () => {} }))).toBe("");
  });
});

describe("DesktopRecommendationsList (presentation)", () => {
  it("renders the heading, one card per item and each Slovenian reason", () => {
    const html = renderToStaticMarkup(createElement(DesktopRecommendationsList, { items: [item(P1), item(P2, "V akciji: −20 %.")], onSelect: () => {} }));
    expect(html).toContain('data-testid="desktop-recommendations"');
    expect(html).toContain("Priporočila zate");
    expect(html).toContain(`data-product-id="${P1}"`);
    expect(html).toContain(`data-product-id="${P2}"`);
    expect(html).toContain("Predlagano, ker pogosto iščeš kavo.");
    expect(html).toContain("V akciji: −20 %.");
  });

  it("an empty list renders nothing", () => {
    expect(renderToStaticMarkup(createElement(DesktopRecommendationsList, { items: [], onSelect: () => {} }))).toBe("");
  });
});
