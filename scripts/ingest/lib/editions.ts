/**
 * Edition identification from SPAR's download file names (e.g. `261202-1-Katalog_4926.pdf` -> `spar-4926`).
 * The file name is only a hint: the printed validity always comes from the PDF itself, and the date prefix is never
 * used as a validity date. An unknown name is refused unless the operator passes `--catalog-id`.
 */
import path from "node:path";

export type Edition = {
  catalogId: string;
  /** "known" = an established SPAR naming scheme; "generic" = a themed `Katalog_<Theme>_<Year>` name (check it). */
  confidence: "known" | "generic" | "override";
  /** Edition family, e.g. "spar", "interspar", "despar-koper". */
  family: string;
  /** Store-specific edition (only valid in the named store), from the file name. */
  storeScope: string | null;
  /** `YYMMDD` prefix as an ISO date: when SPAR published the file. A hint only, never a validity date. */
  publishedHint: string | null;
  /** Position in the day's batch (the `-N-` part). */
  batchIndex: number | null;
};

export const CATALOG_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

type Rule = { re: RegExp; family: string; id: (m: RegExpExecArray) => string; storeScope?: string };

const RULES: Rule[] = [
  { re: /^Katalog_INTERSPAR_(\d{4})$/i, family: "interspar", id: (m) => `interspar-${m[1]}` },
  { re: /^Katalog_DESPAR_plane?t_KOPER_(\d{4})$/i, family: "despar-koper", id: (m) => `despar-koper-${m[1]}`, storeScope: "DESPAR Koper" },
  { re: /^Katalog_MEGA_SPAR_prihranki_(\d{4})$/i, family: "mega-spar", id: (m) => `mega-spar-${m[1]}` },
  { re: /^SPAR_online_katalog_(\d{4})$/i, family: "spar-online", id: (m) => `spar-online-${m[1]}` },
  { re: /^Katalog_Specialitete?_(20\d\d)$/i, family: "specialitete", id: (m) => `specialitete-${m[1]}` },
  { re: /^Katalog_(\d{4})$/i, family: "spar", id: (m) => `spar-${m[1]}` },
];

const GENERIC = /^Katalog_([A-Za-z][A-Za-z_]*?)_(20\d\d)$/;

const slug = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** Identifies the edition of a SPAR catalog file, or returns null when the name is not recognised. */
export function identifyEdition(file: string, override?: string | null): Edition | null {
  const base = path.basename(file).replace(/\.pdf$/i, "");
  const pre = /^(\d{2})(\d{2})(\d{2})-(\d+)-(.+)$/.exec(base);
  const publishedHint = pre && isRealDate(`20${pre[1]}-${pre[2]}-${pre[3]}`) ? `20${pre[1]}-${pre[2]}-${pre[3]}` : null;
  const batchIndex = pre ? Number(pre[4]) : null;
  const rest = pre ? pre[5] : base;
  if (override) {
    if (!CATALOG_ID_RE.test(override) || override.length > 60) throw new Error(`--catalog-id ${JSON.stringify(override)}: use lowercase letters, digits and single dashes`);
    const known = identifyEdition(file);
    return { catalogId: override, confidence: "override", family: known?.family ?? override.replace(/-\d+$/, ""), storeScope: known?.storeScope ?? null, publishedHint, batchIndex };
  }
  for (const r of RULES) {
    const m = r.re.exec(rest);
    if (m) return { catalogId: r.id(m), confidence: "known", family: r.family, storeScope: r.storeScope ?? null, publishedHint, batchIndex };
  }
  const g = GENERIC.exec(rest);
  if (g) {
    const theme = slug(g[1]);
    if (theme) return { catalogId: `${theme}-${g[2]}`, confidence: "generic", family: theme, storeScope: null, publishedHint, batchIndex };
  }
  return null;
}

function isRealDate(iso: string): boolean {
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}
