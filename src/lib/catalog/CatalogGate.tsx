"use client";
import { Suspense, use, useState } from "react";
import { applyCatalogData, isCatalogLoaded } from "@/lib/catalog";

/*
 * Browser catalog loader. catalog.json / historical.json are not part of any client chunk (see the `#catalog-seed` import
 * map in package.json); the signed-in layout wraps the app in this gate.
 *
 * Server render: the store is seeded on the server, so the gate renders the children and the HTML carries the full page,
 * as before (first paint is unchanged).
 * Browser: the store is empty until the two session-gated JSON endpoints answer (the layout preloads them with the HTML).
 * The gate suspends inside a Suspense boundary; during hydration React keeps the server-rendered HTML visible for a
 * suspended boundary and hydrates it once the data has been applied, so the user sees the page, not a splash.
 * Versioned URLs (`?v=<content hash>`) stay fresh for a day in the browser's private cache (later visits that day are a
 * local read), then revalidate with the ETag (304).
 */

type Result = "ready" | "error";
const attempts = new Map<string, Promise<Result>>();

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { credentials: "same-origin" });
  if (res.status === 401) {
    // Session ended: a page reload lets the proxy send the user to the login.
    window.location.reload();
    throw new Error("unauthorized");
  }
  if (!res.ok) throw new Error(`catalog_${res.status}`);
  return res.json();
}

/** One cached load per (version, attempt), so `use` sees a stable promise across renders. */
function load(version: string, attempt: number): Promise<Result> {
  const key = `${version}#${attempt}`;
  let p = attempts.get(key);
  if (!p) {
    const q = `?v=${encodeURIComponent(version)}`;
    p = Promise.all([getJson(`/api/catalog${q}`), getJson(`/api/catalog/historical${q}`)]).then(
      ([current, historical]): Result => {
        applyCatalogData(current, historical);
        return "ready";
      },
      (): Result => "error",
    );
    attempts.set(key, p);
  }
  return p;
}

function Loaded({ version, children }: { version: string; children: React.ReactNode }) {
  const [attempt, setAttempt] = useState(0);
  // Server: always loaded (seeded). Browser: loaded after the first successful fetch (client navigation never suspends).
  if (isCatalogLoaded()) return <>{children}</>;
  const result = use(load(version, attempt));
  if (result === "ready" || isCatalogLoaded()) return <>{children}</>;
  return (
    <div role="alert" style={{ display: "grid", placeItems: "center", minHeight: "100dvh", padding: 24, textAlign: "center", gap: 12 }}>
      <div>
        <p style={{ margin: "0 0 12px" }}>Kataloga ni bilo mogoče naložiti. Preveri povezavo in poskusi znova.</p>
        <button type="button" onClick={() => setAttempt((a) => a + 1)}>
          Poskusi znova
        </button>
      </div>
    </div>
  );
}

export function CatalogGate({ version, children }: { version: string; children: React.ReactNode }) {
  return (
    <Suspense fallback={<div role="status" aria-live="polite" aria-label="Nalaganje kataloga" style={{ minHeight: "100dvh" }} />}>
      <Loaded version={version}>{children}</Loaded>
    </Suspense>
  );
}
