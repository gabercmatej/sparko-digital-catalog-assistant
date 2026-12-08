/** Small file helpers for the ingestion CLI: hashing, atomic writes, JSON io. Local filesystem only. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function sha256(data: string | Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function sha256File(file: string): string {
  return sha256(fs.readFileSync(file));
}

/** Writes via a temp file + rename, so a reader never sees a half-written file. */
export function writeAtomic(file: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, data);
  renameRetry(tmp, file);
}

const TRANSIENT = new Set(["EPERM", "EACCES", "EBUSY"]);
const PAUSE = new Int32Array(new SharedArrayBuffer(4));

/**
 * rename with a short retry: on Windows a virus scanner or the search indexer briefly holds a just-written file,
 * and the rename fails with EPERM/EACCES/EBUSY although nothing is wrong. ~1.5 s in total, then the error stands.
 */
export function renameRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (!TRANSIENT.has(code) || attempt >= 8) {
        fs.rmSync(from, { force: true });
        throw e;
      }
      Atomics.wait(PAUSE, 0, 0, 25 * (attempt + 1));
    }
  }
}

export function readJson<T = unknown>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

export function writeJson(file: string, value: unknown): void {
  writeAtomic(file, JSON.stringify(value, null, 2) + "\n");
}

/** Stable JSON (sorted object keys) for hashing step inputs. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function hashOf(value: unknown): string {
  return sha256(stableStringify(value));
}

/** Today's date (Europe/Ljubljana) as YYYY-MM-DD; overridable for tests and reproducible runs. */
export function todayIso(now: Date = new Date()): string {
  const env = process.env.SPARKO_INGEST_TODAY;
  if (env && /^\d{4}-\d{2}-\d{2}$/.test(env)) return env;
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Ljubljana", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** Width/height from a WebP header (VP8, VP8L, VP8X); null when the file is missing or not a WebP. */
export function webpSize(file: string): { width: number; height: number } | null {
  let b: Buffer;
  try {
    const fd = fs.openSync(file, "r");
    b = Buffer.alloc(30);
    fs.readSync(fd, b, 0, 30, 0);
    fs.closeSync(fd);
  } catch {
    return null;
  }
  if (b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WEBP") return null;
  const chunk = b.toString("ascii", 12, 16);
  if (chunk === "VP8X") return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
  if (chunk === "VP8 ") return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  if (chunk === "VP8L") {
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return null;
}

/** A header-only VP8X WebP with the given size (test fixtures; enough for webpSize, not a viewable image). */
export function webpHeader(width: number, height: number): Buffer {
  const b = Buffer.alloc(30);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(22, 4);
  b.write("WEBP", 8, "ascii");
  b.write("VP8X", 12, "ascii");
  b.writeUInt32LE(10, 16);
  b.writeUIntLE(width - 1, 24, 3);
  b.writeUIntLE(height - 1, 27, 3);
  return b;
}
