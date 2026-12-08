import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildReviewHtml, csvCellBrowser, safeRelSrc, type ReviewHtmlInput, type ReviewHtmlItem } from "../../scripts/ingest/lib/reviewHtml";
import { csvCell, parseCsv, unescapeCell } from "../../scripts/ingest/lib/audit";

const COLUMNS = ["key", "reason", "name", "category", "decision", "field", "value", "note"] as const;

function item(over: Partial<ReviewHtmlItem> = {}): ReviewHtmlItem {
  return {
    key: "k1",
    groupId: "g1",
    pdfPageIndex: 1,
    printedPageLabel: "2",
    kind: "offer",
    reason: "low_confidence",
    question: "Is this right?",
    flags: [],
    bbox: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
    cropSrc: "pages/page-001.webp",
    fields: { name: "Milk" },
    missing: [],
    conflicts: [],
    confidence: 0.5,
    alternatives: [],
    csvRow: { key: "k1", reason: "low_confidence", name: "Milk", category: "dairy" },
    ...over,
  };
}
function input(items: ReviewHtmlItem[]): ReviewHtmlInput {
  return {
    runId: "r-abc",
    catalogId: "cat",
    sourceFile: "a.pdf",
    generatedAt: "2026-12-08T00:00:00Z",
    columns: COLUMNS,
    pages: [{ pdfPageIndex: 1, src: "pages/page-001.webp", width: 100, height: 200 }],
    items,
    applyCommand: "npm run ingest -- review r-abc --apply f.csv --by me",
  };
}

describe("buildReviewHtml security", () => {
  const evil = item({ fields: { name: "</script><img src=x onerror=alert(1)>", x: "a\u2028b\u2029c" }, csvRow: { name: "</script><img src=x onerror=alert(1)>" } });
  const html = buildReviewHtml(input([evil]));

  it("neutralises script-breaking data", () => {
    expect(html).not.toContain("</script><img");
    expect(html).not.toContain("\u2028");
    expect(html).not.toContain("\u2029");
    expect(html.match(/<script/g)).toHaveLength(2);
  });

  it("CSP script-src hash matches the app script", () => {
    expect(html).toContain('http-equiv="Content-Security-Policy"');
    const m = /script-src 'sha256-([^']+)'/.exec(html);
    expect(m).not.toBeNull();
    const app = /<script>([\s\S]*?)<\/script>/.exec(html);
    expect(app).not.toBeNull();
    expect(createHash("sha256").update(app![1], "utf8").digest("base64")).toBe(m![1]);
    for (const d of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "base-uri 'none'"]) expect(html).toContain(d);
  });

  it("has no http(s) URLs and no innerHTML-style sinks", () => {
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });

  it("data block round-trips through JSON.parse", () => {
    const m = /<script type="application\/json" id="data">([\s\S]*?)<\/script>/.exec(html);
    const parsed = JSON.parse(m![1]) as ReviewHtmlInput;
    expect(parsed.items[0].fields.name).toBe("</script><img src=x onerror=alert(1)>");
    expect(parsed.items[0].fields.x).toBe("a\u2028b\u2029c");
  });
});

describe("csvCellBrowser", () => {
  const cases = ["", "plain", "=1+1", "+x", "-x", "@x", "a\"b", "a,b", "a;b", "a\nb", "\tx", "'=x", "x\r\ny"];
  it("matches audit.csvCell", () => {
    for (const c of cases) expect(csvCellBrowser(c)).toBe(csvCell(c));
  });
  it("round-trips through parseCsv + unescapeCell", () => {
    // "'=x" is ambiguous with an escaped "=x" (existing audit.ts behaviour), so excluded here.
    const rt = cases.filter((c) => c !== "'=x");
    const line = rt.map(csvCellBrowser).join(",") + "\r\n";
    const rows = parseCsv(line + line);
    expect(rows).toHaveLength(2);
    // parseCsv drops rows that are all-blank; first non-empty cell check per case
    expect(rows[0].map(unescapeCell)).toEqual(rt);
  });
});

describe("safeRelSrc", () => {
  it("accepts plain relative paths only", () => {
    expect(safeRelSrc("pages/page-001.webp")).toBe("pages/page-001.webp");
    for (const bad of ["../../etc/passwd", "/abs.png", "javascript:x", "a/../b.png", "x y.png", "", null]) {
      expect(safeRelSrc(bad)).toBeNull();
    }
  });
  it("keeps unsafe cropSrc in the JSON (filtered in the browser)", () => {
    const html = buildReviewHtml(input([item({ cropSrc: "../../etc/passwd" })]));
    expect(html).toContain("../../etc/passwd");
    expect(html).toContain("function safeRelSrc");
  });
});
