import { describe, expect, it } from "vitest";
import { SYSTEM_PROMPT } from "@/lib/assistant/v2/prompt";

// Round 3 (b): an example inside a clarifying question ("mleko 3,5 %") is a number no tool returned, so the percent
// guard (unchanged) drops the sentence that carries the "?". The prompt asks for word-only examples instead.
describe("clarifying question examples", () => {
  it("the prompt asks for examples in words, without digits, percents, quantities or prices", () => {
    const rule = SYSTEM_PROMPT.split("\n").find((l) => l.includes("Pojasnjevalno vprašanje"));
    expect(rule).toBeDefined();
    expect(rule).toMatch(/Primere v pojasnjevalnem vprašanju napiši z besedami, brez števk, odstotkov, količin in cen/);
    // the rule's own example has no digit, so it cannot prime a numeric example
    expect(rule!.match(/\(npr\. »([^«]*)«\)/)?.[1]).toMatch(/^[^\d%€]+$/);
  });
});
