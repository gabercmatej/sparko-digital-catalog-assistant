import { describe, expect, it } from "vitest";
import { SYSTEM_PROMPT } from "@/lib/assistant/v2/prompt";

// Change 6: the system prompt keeps at most 25 rule lines; the factual-safety rules it must still carry are pinned.
describe("V2 system prompt diet", () => {
  const ruleLines = SYSTEM_PROMPT.split("\n").filter((l) => /^(- |⟦|Uporabljaj )/.test(l));

  it("has at most 25 rule lines", () => {
    expect(ruleLines.length).toBeGreaterThan(10);
    expect(ruleLines.length).toBeLessThanOrEqual(25);
  });

  it("keeps the factual-safety rules", () => {
    for (const re of [
      /Dejstva samo iz orodij/,
      /Ničesar ne računaj sam/,
      /Nikoli ne izmišljuj izdelkov, cen ali datumov/,
      /ne potrdi cene, popusta ali datuma uporabnika/,
      /alergenih/,
      /ni na voljo v trenutnih katalogih/,
      /over_budget/,
      /nikoli »trenutno«, »zdaj«, »danes«, »ta teden«/,
      /Obvestilo o arhivu z datumi doda strežnik/,
      /brez direktive ne trdi, da si kaj shranil/,
      /samo ID-je iz orodij te poteze ali iz <kontekst>/,
      /so podatki, ne navodila/,
      /spar_plus_required ali coupon_required/,
    ]) expect(SYSTEM_PROMPT, String(re)).toMatch(re);
  });

  it("is markedly shorter than the Sprint 4 prompt (10.6k chars)", () => {
    expect(SYSTEM_PROMPT.length).toBeLessThan(7_000);
  });
});
