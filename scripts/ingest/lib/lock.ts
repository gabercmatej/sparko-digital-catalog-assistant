/**
 * One lock per dataset directory (CONTRACTS §4): `ingest run`, `publish` and `rollback` hold
 * `.ingest/datasets.lock` while they work. Created with O_EXCL; a lock whose process is gone is stale and is taken over.
 *
 * R6-06: taking over a stale lock is serialised by a second O_EXCL file (`datasets.lock.takeover`). Under it the
 * lock is removed only if its bytes are still exactly the stale ones the taker saw, so two processes that both saw
 * the same stale lock cannot both remove it (the slower one would otherwise delete the faster one's fresh lock) and
 * both end up "holding" it. A lock that cannot be parsed is stale only once it is older than LOCK_WRITE_GRACE_MS
 * (a just-created lock is empty until its creator writes it). A takeover guard left by a killed process is cleared
 * after GUARD_STALE_MS; the guarded step takes milliseconds. Residual (S8): two processes clearing the same abandoned
 * guard at the same instant can both enter the guarded step; that needs a killed taker plus a 3-way race.
 */
import fs from "node:fs";
import path from "node:path";
import { ingestDir } from "./paths";

export class LockError extends Error {
  constructor(
    message: string,
    readonly holder: LockInfo | null,
  ) {
    super(message);
    this.name = "LockError";
  }
}

export type LockInfo = { pid: number; owner: string; at: string };

export const LOCK_WRITE_GRACE_MS = 5_000;
export const GUARD_STALE_MS = 30_000;

export function lockPath(root: string): string {
  return path.join(ingestDir(root), "datasets.lock");
}

export function takeoverGuardPath(root: string): string {
  return lockPath(root) + ".takeover";
}

function alive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseLock(raw: string | null): LockInfo | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as LockInfo;
    return v && typeof v.pid === "number" ? v : null;
  } catch {
    return null;
  }
}

function readRaw(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function ageMs(file: string): number {
  try {
    return Date.now() - fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

export function readLock(root: string): LockInfo | null {
  return parseLock(readRaw(lockPath(root)));
}

/**
 * Removes the lock file only if it still holds exactly `seen` (the stale bytes the caller judged), under the takeover
 * guard. Returns false when another process is taking over right now (the caller retries or gives up).
 */
export function takeOverStale(root: string, seen: string): boolean {
  const guard = takeoverGuardPath(root);
  let fd: number | null = null;
  for (let attempt = 0; fd === null; attempt++) {
    try {
      fd = fs.openSync(guard, "wx");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (attempt > 0 || ageMs(guard) <= GUARD_STALE_MS) return false; // a live takeover is in progress
      fs.rmSync(guard, { force: true }); // left by a killed taker: clear it and try once more
    }
  }
  try {
    // L-R6-3: close the guard fd even when the write throws (no fd leak), before the guard is removed below
    try {
      fs.writeSync(fd, String(process.pid));
    } finally {
      fs.closeSync(fd);
    }
    if (readRaw(lockPath(root)) === seen) fs.rmSync(lockPath(root), { force: true });
    return true;
  } finally {
    fs.rmSync(guard, { force: true });
  }
}

/** Acquires the lock or throws LockError; returns the release function. */
export function acquireLock(root: string, owner: string): () => void {
  const file = lockPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const info: LockInfo = { pid: process.pid, owner, at: new Date().toISOString() };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(file, "wx");
      try {
        fs.writeSync(fd, JSON.stringify(info));
      } catch (err) {
        fs.closeSync(fd);
        fs.rmSync(file, { force: true }); // L-R6-3: never leave a half-written lock behind
        throw err;
      }
      fs.closeSync(fd);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const cur = readLock(root);
        if (cur && cur.pid === info.pid && cur.owner === info.owner && cur.at === info.at) fs.rmSync(file, { force: true });
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const raw = readRaw(file);
      if (raw === null) continue; // released in between: try again
      const holder = parseLock(raw);
      if (holder && alive(holder.pid)) throw new LockError(`dataset is locked by ${holder.owner} (pid ${holder.pid}, since ${holder.at})`, holder);
      if (!holder && ageMs(file) <= LOCK_WRITE_GRACE_MS) throw new LockError("dataset lock is being created by another process; retry", null);
      if (!takeOverStale(root, raw)) throw new LockError("another process is taking over the stale dataset lock; retry", holder);
    }
  }
  throw new LockError("could not acquire the dataset lock", readLock(root));
}

export function withLock<T>(root: string, owner: string, fn: () => T): T {
  const release = acquireLock(root, owner);
  try {
    return fn();
  } finally {
    release();
  }
}
