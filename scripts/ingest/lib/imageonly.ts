/**
 * Proof that a dataset differs from another ONLY in product image metadata (D7, `ingest snapshot-images`).
 *
 * Allowed to differ, and nothing else:
 *  - `products[].image` (src, width, height, quality, variants, sourceCrop, provenance) in catalog.json / historical.json;
 *  - `placements[].geometry` (S7 C1, additive: where the printed packshot / price / highlight sit on the page image),
 *    provided its `tap` box is exactly the placement's unchanged legacy `bbox` (the tap target does not move).
 * Everything else must be deep-equal (key order ignored): the set of files, every top-level key, the catalogs, the
 * id sequence of products and placements, every non-image field of every product and placement, every offer (prices,
 * validity, units, conditions), recipes, sources, knowledge, aliases and future promos.
 *
 * `imageAssetProblems` checks that every image a product references (src, variants, sourceCrop) exists as a WebP of
 * the recorded size. Neither function reads or writes anything else; they never replace the human audit of offer data.
 */
import fs from "node:fs";
import type { Texts } from "./dataset";
import { webpSize } from "./fsutil";
import { assetFile, DATA_FILES } from "./paths";

type J = unknown;
type Rec = Record<string, J>;
const isObj = (x: J): x is Rec => typeof x === "object" && x !== null && !Array.isArray(x);

/** Structural equality, object key order ignored. */
export function deepEqual(a: J, b: J): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => deepEqual(x, b[i]));
  }
  if (!isObj(a) || !isObj(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

const show = (x: J) => {
  const s = x === undefined ? "(absent)" : JSON.stringify(x);
  return s.length > 60 ? s.slice(0, 57) + "..." : s;
};

/** Leaf paths where a and b differ (at most `limit`). */
function diffPaths(a: J, b: J, at: string, out: string[], limit: number): void {
  if (out.length >= limit || deepEqual(a, b)) return;
  if (isObj(a) && isObj(b)) {
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) diffPaths(a[k], b[k], `${at}.${k}`, out, limit);
    return;
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    a.forEach((x, i) => diffPaths(x, b[i], `${at}[${i}]`, out, limit));
    return;
  }
  out.push(`${at}: ${show(a)} -> ${show(b)}`);
}

const without = (r: Rec, key: string): Rec => {
  const rest = { ...r };
  delete rest[key];
  return rest;
};

export type ImageOnlyProof = {
  ok: boolean;
  /** Every non-image difference (first examples first), as "file path: before -> after". Empty when ok. */
  problems: string[];
  /** Total number of non-image differences found (problems lists at most 25). */
  problemCount: number;
  /** Non-image differences per field class (ids collapsed), e.g. {"catalog.json products[].name": 3}. */
  problemClasses: Record<string, number>;
  productsChanged: number;
  productImageFields: number;
  placementGeometry: number;
  /** productImageFields + placementGeometry */
  imageFieldsChanged: number;
  /** Changed image fields per name, e.g. {"image.src": 763, "placement.geometry": 763}. */
  byField: Record<string, number>;
};

const EXAMPLES = 25;

/** Is `next` the same dataset as `base` except for product image metadata (and the additive placement geometry)? */
export function imageOnlyProof(base: Texts, next: Texts): ImageOnlyProof {
  const problems: string[] = [];
  const classes: Record<string, number> = {};
  const byField: Record<string, number> = {};
  let problemCount = 0;
  let productsChanged = 0;
  const problem = (cls: string, line: string) => {
    problemCount++;
    classes[cls] = (classes[cls] ?? 0) + 1;
    if (problems.length < EXAMPLES) problems.push(line);
  };
  const differ = (cls: string, a: J, b: J, at: string) => {
    const out: string[] = [];
    diffPaths(a, b, at, out, 3);
    problem(cls, out.join("; ") || `${at} differs`);
  };
  const bump = (k: string) => (byField[k] = (byField[k] ?? 0) + 1);

  const baseFiles = Object.keys(base).sort();
  const nextFiles = Object.keys(next).sort();
  if (!deepEqual(baseFiles, nextFiles) || !deepEqual(baseFiles, [...DATA_FILES].sort()))
    problem("file set", `file set differs: ${baseFiles.join(",")} -> ${nextFiles.join(",")}`);

  for (const f of DATA_FILES) {
    if (base[f] === undefined || next[f] === undefined) continue;
    const a = JSON.parse(base[f]) as J;
    const b = JSON.parse(next[f]) as J;
    if (f !== "catalog.json" && f !== "historical.json") {
      if (!deepEqual(a, b)) differ(f, a, b, f);
      continue;
    }
    if (!isObj(a) || !isObj(b)) {
      differ(f, a, b, f);
      continue;
    }
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      if (k === "products" || k === "placements") continue;
      if (!deepEqual(a[k], b[k])) differ(`${f} ${k}`, a[k], b[k], `${f} ${k}`);
    }
    for (const [coll, free] of [
      ["products", "image"],
      ["placements", "geometry"],
    ] as const) {
      const xs = (Array.isArray(a[coll]) ? a[coll] : []) as Rec[];
      const ys = (Array.isArray(b[coll]) ? b[coll] : []) as Rec[];
      const idsA = xs.map((x) => String(x?.id));
      const idsB = ys.map((y) => String(y?.id));
      if (!Array.isArray(a[coll]) || !Array.isArray(b[coll]) || !deepEqual(idsA, idsB)) {
        const setB = new Set(idsB);
        const setA = new Set(idsA);
        const removed = idsA.filter((id) => !setB.has(id));
        const added = idsB.filter((id) => !setA.has(id));
        problem(
          `${f} ${coll} ids`,
          `${f} ${coll}: id list differs (${removed.length} removed e.g. ${removed.slice(0, 3).join(", ") || "-"}; ${added.length} added e.g. ${added.slice(0, 3).join(", ") || "-"}${!removed.length && !added.length ? "; same ids, different order" : ""})`,
        );
        continue;
      }
      xs.forEach((x, i) => {
        const y = ys[i];
        if (!isObj(x) || !isObj(y)) {
          differ(`${f} ${coll}[]`, x, y, `${f} ${coll}[${idsA[i]}]`);
          return;
        }
        const restA = without(x, free);
        const restB = without(y, free);
        if (!deepEqual(restA, restB)) {
          const out: string[] = [];
          diffPaths(restA, restB, `${f} ${coll}[${idsA[i]}]`, out, 3);
          for (const line of out) problem(`${f} ${coll}[]${line.slice(line.indexOf("]") + 1, line.indexOf(":"))}`, line);
        }
        if (deepEqual(x[free], y[free])) return;
        if (coll === "products") {
          productsChanged++;
          const ia = isObj(x.image) ? x.image : {};
          const ib = isObj(y.image) ? y.image : {};
          if (!isObj(y.image)) problem(`${f} products[].image`, `${f} products[${idsA[i]}].image is not an object`);
          for (const k of new Set([...Object.keys(ia), ...Object.keys(ib)])) if (!deepEqual(ia[k], ib[k])) bump(`image.${k}`);
        } else {
          const g = y.geometry;
          // the tap target must stay the legacy bbox (the geometry only adds the visual / offer / highlight boxes)
          if (g !== undefined && !(isObj(g) && deepEqual(g.tap, y.bbox)))
            problem(`${f} placements[].geometry.tap`, `${f} placements[${idsA[i]}].geometry.tap ${show(isObj(g) ? g.tap : g)} is not the unchanged bbox ${show(y.bbox)}`);
          bump("placement.geometry");
        }
      });
    }
  }
  const placementGeometry = byField["placement.geometry"] ?? 0;
  const productImageFields = Object.entries(byField)
    .filter(([k]) => k.startsWith("image."))
    .reduce((s, [, n]) => s + n, 0);
  return {
    ok: problemCount === 0,
    problems,
    problemCount,
    problemClasses: classes,
    productsChanged,
    productImageFields,
    placementGeometry,
    imageFieldsChanged: productImageFields + placementGeometry,
    byField,
  };
}

/** Every image a product references (src, variants[], sourceCrop) must exist under one of `roots` as a WebP of the recorded size. */
export function imageAssetProblems(roots: string[], texts: Texts): { checked: number; problems: string[] } {
  const problems: string[] = [];
  let checked = 0;
  for (const f of ["catalog.json", "historical.json"] as const) {
    const d = JSON.parse(texts[f]) as { products?: { id: string; image?: Rec }[] };
    for (const p of d.products ?? []) {
      const im = p.image;
      if (!isObj(im)) {
        problems.push(`${f} ${p.id}: no image object`);
        continue;
      }
      const refs = [
        ["src", im],
        ...((Array.isArray(im.variants) ? im.variants : []) as Rec[]).map((v, i) => [`variants[${i}]`, v] as const),
        ...(isObj(im.sourceCrop) ? [["sourceCrop", im.sourceCrop] as const] : []),
      ] as const;
      for (const [what, r] of refs) {
        checked++;
        const src = String((r as Rec).src ?? "");
        let file: string;
        try {
          file = assetFile(roots, src);
        } catch (e) {
          problems.push(`${f} ${p.id} image.${what}: ${(e as Error).message}`);
          continue;
        }
        const size = fs.existsSync(file) ? webpSize(file) : null;
        if (!size) problems.push(`${f} ${p.id} image.${what}: missing or not WebP ${src}`);
        else if (size.width !== (r as Rec).width || size.height !== (r as Rec).height)
          problems.push(`${f} ${p.id} image.${what}: ${src} is ${size.width}x${size.height}, data says ${(r as Rec).width}x${(r as Rec).height}`);
      }
    }
  }
  return { checked, problems };
}
