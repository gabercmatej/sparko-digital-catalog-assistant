import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { preload } from "react-dom";
import { AppShell } from "@/components/shell/AppShell";
import { getSessionState } from "@/lib/auth/server";
import { authSecret } from "@/lib/auth/session";
import { storageScopeFor } from "@/lib/storageScope";
import { CatalogGate } from "@/lib/catalog/CatalogGate";
import { catalogVersion } from "@/lib/catalog/clientPayload";
import { serverToday, testClockLabel } from "@/lib/clock";
import { WORKSPACE_COOKIE, isDesktopWorkspaceEnabled, parseWorkspaceHint } from "@/lib/desktopWorkspace";

/** Signed-in app (Domov / Sparko / Moj katalog / letak). Re-checks the session server-side behind the proxy. */
export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await getSessionState();
  // Store outage (after one retry): an error page, never a redirect to the login (S7 R4-7: not a sign-out).
  if (session === "unavailable") throw new Error("store_unavailable");
  if (!session) redirect("/prijava");
  // Opaque per-account localStorage scope (no PII reaches the client): each account has its own browser state.
  const storageScope = storageScopeFor(session.account.id, authSecret());
  // S7 clock (CONTRACTS §1): "today" is decided here, once per request, and handed to the client.
  // Catalog JSON is not in the JS bundle: start both fetches with the HTML (CatalogGate then reads the same cache entries).
  const version = catalogVersion();
  preload(`/api/catalog?v=${version}`, {
    as: "fetch",
    crossOrigin: "anonymous",
  });
  preload(`/api/catalog/historical?v=${version}`, {
    as: "fetch",
    crossOrigin: "anonymous",
  });
  // S8 desktop workspace: a window that showed the workspace left a layout cookie, so render its composition
  // on the server already (same tree as the hydrating client; src/lib/desktopWorkspace.ts). Ignored while switched off.
  const wsHint = isDesktopWorkspaceEnabled() ? parseWorkspaceHint((await cookies()).get(WORKSPACE_COOKIE)?.value) : null;
  return (
    <CatalogGate version={version}>
      <AppShell
        isAdmin={session.account.role === "admin"}
        storageScope={storageScope}
        today={serverToday()}
        clockLabel={testClockLabel()}
        wsHint={wsHint}
      >
        {children}
      </AppShell>
    </CatalogGate>
  );
}
