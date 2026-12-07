import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scan, compare, readBaseline } from "../../scripts/lint-eval-leak.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const tmpRoots: string[] = [];

function write(root: string, rel: string, content: string) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "leak-lint-"));
  tmpRoots.push(root);
  return root;
}

afterAll(() => {
  for (const r of tmpRoots) fs.rmSync(r, { recursive: true, force: true });
});

describe("eval leak lint", () => {
  it("repo has no new leaks vs the accepted baseline", () => {
    const report = scan(repo);
    const { newKeys, resolved } = compare(report, readBaseline(path.join(repo, "evals/v2/leak-baseline.json")));
    console.info(
      `eval-leak: ${report.counts.leakedPrompts}/${report.counts.distinctPrompts} prompts leaked, ${report.counts.leakedIds} ids, new=${newKeys.length}, resolved=${resolved.length}`,
    );
    expect(newKeys).toEqual([]);
  }, 60_000); // whole-repo scan: ~2 s alone, over the 5 s default when the full suite runs in parallel

  it("detects new leaks on a synthetic tree and ignores exempt locations", () => {
    const root = makeRoot();
    const p1 = "Koliko stane sveze mleko danes?";
    write(root, "evals/cases/dev.json", JSON.stringify({ cases: [
      { id: "case-alpha-01", turns: [{ user: p1 }, { user: "Dataonly prompt about jogurt" }, { user: "Testonly prompt about kruh" }, { user: "kratko" }] },
    ] }));
    write(root, "evals/v2/cases/x.cases.jsonl", JSON.stringify({ schema: "sparko.eval.case/2", id: "v2-case-9", turns: [{ user: "Jsonl prompt about sir in maslo" }] }) + "\n");
    write(root, "src/lib/a.ts", `const q = "  koliko   STANE sveze mleko danes ";\nconst s = "kratko";\n// v2-case-9x and xv2-case-9 are not tokens\n`);
    write(root, "src/data/products.json", JSON.stringify({ n: "Dataonly prompt about jogurt" }));
    write(root, "src/lib/a.test.ts", `const t = "Testonly prompt about kruh";`);
    write(root, "src/lib/b.ts", `const q = "jsonl prompt about sir in maslo"; const id = "see v2-case-9.";`);

    const report = scan(root);
    const { newKeys } = compare(report, { keys: [] });
    expect(report.counts.distinctPrompts).toBe(4);
    expect(report.counts.leakedPrompts).toBe(2);
    expect(Object.keys(report.byFile).sort()).toEqual(["src/lib/a.ts", "src/lib/b.ts"]);
    expect(newKeys.length).toBeGreaterThanOrEqual(3);
    expect(report.counts.leakedIds).toBe(1);
    expect(report.leakedIdFiles).toEqual(["src/lib/b.ts"]);
  });

  it("works with no v2 case files", () => {
    const root = makeRoot();
    write(root, "evals/cases/dev.json", JSON.stringify({ cases: [] }));
    write(root, "src/a.ts", "x");
    expect(scan(root).counts).toEqual({ distinctPrompts: 0, leakedPrompts: 0, leakedIds: 0 });
  });
});
