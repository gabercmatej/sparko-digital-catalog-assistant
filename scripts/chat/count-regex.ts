/**
 * C8 (S7 Lead 1): counts regular expressions on a chat path with the TypeScript AST — regex literals plus
 * `new RegExp(...)` / `RegExp(...)` calls — over the transitive closure of relative / `@/` imports from an entry file.
 *
 *   npx tsx scripts/chat/count-regex.ts                 # core vs legacy table (closure within src/lib/assistant + src/lib/pricing)
 *   npx tsx scripts/chat/count-regex.ts --json          # machine-readable
 *   npx tsx scripts/chat/count-regex.ts --scope all     # closure over every src/** file (incl. search / catalog layers)
 *   npx tsx scripts/chat/count-regex.ts --max-core 99   # exit 1 when the core path has more regexes than this
 *
 * Type-only imports (`import type`, `export type`) are not followed: they carry no runtime code.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const ROOT = path.resolve(__dirname, "..", "..");
const SRC = path.join(ROOT, "src");

type FileStat = { file: string; regexes: number; lines: number };

function resolveImport(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = path.join(SRC, spec.slice(2));
  else if (spec.startsWith(".")) base = path.resolve(path.dirname(from), spec);
  else return null;
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
    if (existsSync(cand) && /\.(ts|tsx)$/.test(cand)) return cand;
  }
  return null; // JSON data etc.
}

/** `import type …` and `import { type A, type B }` (every named binding type-only, no default / namespace) carry no runtime code. */
function typeOnlyImport(node: ts.ImportDeclaration): boolean {
  const c = node.importClause;
  if (!c) return false; // side-effect import
  if (c.isTypeOnly) return true;
  if (c.name) return false;
  const b = c.namedBindings;
  return !!b && ts.isNamedImports(b) && b.elements.length > 0 && b.elements.every((e) => e.isTypeOnly);
}

function analyse(file: string): { stat: FileStat; imports: string[] } {
  const text = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  let regexes = 0;
  const imports: string[] = [];
  const visit = (node: ts.Node) => {
    if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) regexes++;
    if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && ts.isIdentifier(node.expression) && node.expression.text === "RegExp") regexes++;
    if (ts.isImportDeclaration(node) && !typeOnlyImport(node) && ts.isStringLiteral(node.moduleSpecifier)) imports.push(node.moduleSpecifier.text);
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) imports.push(node.moduleSpecifier.text);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) imports.push(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const lines = text.split(/\r?\n/).length;
  return { stat: { file: path.relative(ROOT, file).split(path.sep).join("/"), regexes, lines }, imports: imports.map((s) => resolveImport(file, s)).filter((x): x is string => !!x) };
}

export function closure(entry: string, inScope: (abs: string) => boolean): FileStat[] {
  const seen = new Map<string, FileStat>();
  const stack = [path.resolve(ROOT, entry)];
  while (stack.length) {
    const f = stack.pop()!;
    if (seen.has(f) || !inScope(f) || !existsSync(f)) continue;
    const { stat, imports } = analyse(f);
    seen.set(f, stat);
    stack.push(...imports);
  }
  return [...seen.values()].sort((a, b) => a.file.localeCompare(b.file));
}

const ENTRIES = { legacy: "src/lib/assistant/v2/engine.ts", core: "src/lib/assistant/v2/core/engine.ts" } as const;

function main() {
  const args = process.argv.slice(2);
  const scope = args.includes("--scope") ? args[args.indexOf("--scope") + 1] : "chat";
  const maxCore = args.includes("--max-core") ? Number(args[args.indexOf("--max-core") + 1]) : null;
  const chatDirs = [path.join(SRC, "lib", "assistant"), path.join(SRC, "lib", "pricing")];
  const inScope = scope === "all" ? (f: string) => f.startsWith(SRC) : (f: string) => chatDirs.some((d) => f.startsWith(d + path.sep));
  const out: Record<string, { files: number; lines: number; regexes: number; perFile: FileStat[] }> = {};
  for (const [name, entry] of Object.entries(ENTRIES)) {
    const files = closure(entry, inScope);
    out[name] = { files: files.length, lines: files.reduce((s, f) => s + f.lines, 0), regexes: files.reduce((s, f) => s + f.regexes, 0), perFile: files };
  }
  const coreOwn = closure(ENTRIES.core, (f) => f.startsWith(path.join(SRC, "lib", "assistant", "v2", "core") + path.sep));
  const own = { files: coreOwn.length, lines: coreOwn.reduce((s, f) => s + f.lines, 0), regexes: coreOwn.reduce((s, f) => s + f.regexes, 0), perFile: coreOwn };
  if (args.includes("--json")) console.log(JSON.stringify({ scope, ...out, coreOwn: own }, null, 2));
  else {
    console.log(`scope: ${scope === "all" ? "src/**" : "src/lib/assistant/** + src/lib/pricing/**"} (transitive runtime imports)`);
    for (const [name, r] of Object.entries({ ...out, "core (core/** only)": own })) {
      console.log(`${name.padEnd(22)} files ${String(r.files).padStart(3)}  lines ${String(r.lines).padStart(6)}  regexes ${String(r.regexes).padStart(4)}`);
    }
    if (args.includes("--files")) for (const f of out.core.perFile) console.log(`  core  ${String(f.regexes).padStart(4)}  ${f.file}`);
  }
  if (maxCore !== null && out.core.regexes > maxCore) {
    console.error(`core path has ${out.core.regexes} regexes (> ${maxCore})`);
    process.exit(1);
  }
}

if (require.main === module) main();
