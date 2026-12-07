/**
 * One lock per dataset directory (CONTRACTS §4): `ingest run`, `publish` and `rollback` hold
 * `.ingest/datasets.lock` while they work. Created with O_EXCL; a lock whose process is gone is stale and is taken over.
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

export function lockPath(root: string): string {
  return path.join(ingestDir(root), "datasets.lock");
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

export function readLock(root: string): LockInfo | null {
  try {
    return JSON.parse(fs.readFileSync(lockPath(root), "utf8")) as LockInfo;
  } catch {
    return null;
  }
}

/** Acquires the lock or throws LockError; returns the release function. */
export function acquireLock(root: string, owner: string): () => void {
  const file = lockPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const info: LockInfo = { pid: process.pid, owner, at: new Date().toISOString() };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, "wx");
      fs.writeSync(fd, JSON.stringify(info));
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
      const holder = readLock(root);
      if (holder && alive(holder.pid)) throw new LockError(`dataset is locked by ${holder.owner} (pid ${holder.pid}, since ${holder.at})`, holder);
      fs.rmSync(file, { force: true }); // stale (process gone or unreadable lock)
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
