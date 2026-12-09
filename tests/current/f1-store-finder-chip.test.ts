/**
 * F1 (S7 final browser QA): with NEXT_PUBLIC_SPARKO_STORE_FINDER on, the chat starter "Kje je meni najbližji SPAR?"
 * opens the on-device store finder instead of sending a chat message (V2 has no nearest-store route, so the message
 * dead-ended in a "not in catalogs" answer). With the flag off the starter behaves as in s7-rc1: shown only with the
 * demo stores card on, and a tap sends its text to the chat.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const NEAREST = "Kje je meni najbližji SPAR?";

async function load(env: { finder?: string; demoStores?: string }) {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_SPARKO_STORE_FINDER", env.finder ?? "");
  vi.stubEnv("NEXT_PUBLIC_SPARKO_DEMO_STORES", env.demoStores ?? "");
  return import("@/components/chat/Welcome");
}

function tap(mod: Awaited<ReturnType<typeof load>>, text: string) {
  const s = mod.SUGGESTIONS.find((x) => x.text === text)!;
  const sent: string[] = [];
  let opened = 0;
  mod.runSuggestion(s, { send: (t) => sent.push(t), openStoreFinder: () => opened++ });
  return { sent, opened };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("F1 nearest-store starter", () => {
  it("flags off (default): no nearest-store starter and no finder affordance (as in s7-rc1)", async () => {
    const mod = await load({});
    expect(mod.SUGGESTIONS.map((s) => s.text)).not.toContain(NEAREST);
    expect(mod.SUGGESTIONS.some((s) => s.opensStoreFinder)).toBe(false);
    const html = renderToStaticMarkup(createElement(mod.Welcome, { onSuggestion: () => {} }));
    expect(html).not.toContain("aria-haspopup");
    expect(html).not.toContain("Najbližji SPAR");
  });

  it("store-finder flag off, demo stores on: the starter sends its text to the chat (s7-rc1 behaviour)", async () => {
    const mod = await load({ demoStores: "on" });
    expect(mod.SUGGESTIONS.map((s) => s.text)).toContain(NEAREST);
    expect(tap(mod, NEAREST)).toEqual({ sent: [NEAREST], opened: 0 });
    expect(renderToStaticMarkup(createElement(mod.Welcome, { onSuggestion: () => {} }))).not.toContain("aria-haspopup");
  });

  for (const demoStores of ["", "on"]) {
    it(`store-finder flag on${demoStores ? " (demo stores also on)" : ""}: the starter opens the finder and sends no chat message`, async () => {
      const mod = await load({ finder: "on", demoStores });
      expect(tap(mod, NEAREST)).toEqual({ sent: [], opened: 1 });
      // Only that starter changes; the others still send their text.
      for (const s of mod.SUGGESTIONS.filter((x) => x.text !== NEAREST)) expect(tap(mod, s.text)).toEqual({ sent: [s.text], opened: 0 });
      const html = renderToStaticMarkup(createElement(mod.Welcome, { onSuggestion: () => {} }));
      expect(html.match(/aria-haspopup="dialog"/g)).toHaveLength(1);
    });
  }
});
