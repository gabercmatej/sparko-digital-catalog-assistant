import { redirect } from "next/navigation";
import { AppShell } from "@/components/shell/AppShell";
import { getSession } from "@/lib/auth/server";
import { authSecret } from "@/lib/auth/session";
import { storageScopeFor } from "@/lib/storageScope";
import { serverToday, testClockLabel } from "@/lib/clock";

/** Signed-in app (Domov / Sparko / Moj katalog / letak). Re-checks the session server-side behind the proxy. */
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();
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
