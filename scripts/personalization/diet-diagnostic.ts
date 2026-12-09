/**
 * Diet verdict diagnostic (S8 Lead 4). Run: npx tsx scripts/personalization/diet-diagnostic.ts
 * Pool: the products the app shows today = activeProducts(now) whose primary offer is user-facing and in phase "current"
 * (same pool as rank.ts currentCandidates, unscoped). The S7 behaviour is taken from `git show d6e4fca:...diet.ts`, written
 * to a temporary module next to this script for the run and deleted afterwards. No network, no model calls.
 */
import { execSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { activeProducts } from "@/lib/activeCatalog";
import { getPrimaryOffer } from "@/lib/catalog";
import { isUserFacingCatalog, offerPhase } from "@/lib/catalogRetention";
import { DIETARY_OPTIONS } from "@/lib/personalization/schema";
import { dietVerdict } from "@/lib/personalization/diet";

const NOW = new Date("2026-12-09T10:00:00Z");
const OUT = "C:/Users/Maj/sparko-wt/handover/s8/logs/lead4-diet-diagnostic.txt";
const here = dirname(fileURLToPath(import.meta.url));
const tmp = join(here, "_diet_s7.tmp.ts");

async function main() {
  const old = execSync("git show d6e4fca:src/lib/personalization/diet.ts", { encoding: "utf8", cwd: join(here, "..", "..") });
  writeFileSync(tmp, old.split('from "./schema"').join('from "@/lib/personalization/schema"'));
  try {
    const s7 = (await import(pathToUrl(tmp))) as { compatibleWithDiet: (p: never, d: string) => boolean };
    const pool = activeProducts(NOW).filter((p) => {
      const o = getPrimaryOffer(p.id);
      return !!o && isUserFacingCatalog(o.catalogId) && offerPhase(o, NOW) === "current";
    });
    const lines = [`Diet diagnostic, ${NOW.toISOString()}, pool = ${pool.length} current user-facing products (rank.ts currentCandidates, unscoped)`, ""];
    for (const diet of DIETARY_OPTIONS) {
      const counts: Record<string, number> = { compatible: 0, incompatible: 0, unknown: 0, not_applicable: 0 };
      const why = new Map<string, number>();
      let oldOk = 0, newOk = 0, gained = 0, lost = 0;
      const lostNames: string[] = [], gainedNames: string[] = [];
      for (const p of pool) {
        const v = dietVerdict(p, diet);
        counts[v.status]++;
        const key = `${v.status}/${v.basis}/${v.why.replace(/:.*/, "")}`;
        why.set(key, (why.get(key) ?? 0) + 1);
        const o = s7.compatibleWithDiet(p as never, diet);
        const n = v.status === "compatible" || v.status === "not_applicable";
        if (o) oldOk++;
        if (n) newOk++;
        if (o && !n) { lost++; lostNames.push(`${p.name} [${v.why}]`); }
        if (!o && n) { gained++; gainedNames.push(p.name); }
      }
      lines.push(`== ${diet}`);
      lines.push(`  S7 allowed: ${oldOk}   S8 allowed (compatible+not_applicable): ${newOk}   changed verdict: ${lost + gained} (newly excluded ${lost}, newly allowed ${gained})`);
      lines.push(`  S8 statuses: ${JSON.stringify(counts)}`);
      lines.push(`  top why: ${[...why].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, c]) => `${k}=${c}`).join("; ")}`);
      lines.push(`  newly excluded (first 25): ${lostNames.slice(0, 25).join(" | ")}`);
      lines.push(`  newly allowed (first 25): ${gainedNames.slice(0, 25).join(" | ")}`);
      lines.push("");
    }
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, lines.join("\n"));
    console.log(lines.join("\n"));
  } finally {
    rmSync(tmp, { force: true });
  }
}

const pathToUrl = (p: string) => "file:///" + p.split("\\").join("/");
main();
