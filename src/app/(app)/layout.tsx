import { redirect } from "next/navigation";
import { AppShell } from "@/components/shell/AppShell";
import { getSessionState } from "@/lib/auth/server";
import { authSecret } from "@/lib/auth/session";
import { storageScopeFor } from "@/lib/storageScope";
import { serverToday, testClockLabel } from "@/lib/clock";

/** Signed-in app (Domov / Sparko / Moj katalog / letak). Re-checks the session server-side behind the proxy. */
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await getSessionState();
  // Store outage (after one retry): an error page, never a redirect to the login (S7 R4-7: not a sign-out).
  if (session === "unavailable") throw new Error("store_unavailable");
  if (!session) redirect("/prijava");
  // Opaque per-account localStorage scope (no PII reaches the client): each account has its own browser state.
  const storageScope = storageScopeFor(session.account.id, authSecret());
  // S7 clock (CONTRACTS §1): "today" is decided here, once per request, and handed to the client.
  return (
    <AppShell isAdmin={session.account.role === "admin"} storageScope={storageScope} today={serverToday()} clockLabel={testClockLabel()}>
      {children}
    </AppShell>
  );
}
