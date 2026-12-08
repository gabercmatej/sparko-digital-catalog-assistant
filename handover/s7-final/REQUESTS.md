# S7 FINAL cross-lead requests

## From Lead 3 (personalization), branch sprint7/final-lead3

All calls below are safe when personalization is off (build flag `NEXT_PUBLIC_SPARKO_PERSONALIZATION` unset, or the
user has not opted in): they write nothing and return `null` / `{ enabled: false }`. None of them throws.

### L3→L5-1 Chat: record a resolved chat request (learning signal, no text)
File `src/app/api/chat/v2/handler.ts` (`handleV2`). Only catalog ids are sent; never the message text.
```ts
import { after } from "next/server";
import { recordShoppingEvent } from "@/lib/personalization";
// after `const userId = account.id;`
let resolvedIds: string[] = [];
// in the stream pull loop, right after `const { value, done } = r;` / the `if (done)` block:
if (value.type === "done" && value.mode === "live") resolvedIds = value.contextProductIds;
// immediately before `return new Response(stream, ...)`:
after(async () => {
  if (!resolvedIds.length) return;
  await recordShoppingEvent({ id: userId }, { type: "chat_request", eventId: `chat:${body.turnId}`, productIds: resolvedIds.slice(0, 6) });
});
```
Optional: `categories: string[]` (max 3 catalog slugs) when the turn resolved categories but no products.

### L3→L5-2 Chat: personalization hints as UNVERIFIED user context (optional)
In `handleV2`, before `engine.run(input)`:
```ts
import { getChatPersonalizationContext } from "@/lib/personalization";
const personalHints = await getChatPersonalizationContext({ id: userId }).catch(() => null); // ChatPersonalizationHints | null
// pass `personalHints` into the engine input; render it in the prompt like the F-5 client history block.
```
Rules (see `src/lib/personalization/chatContext.ts` header): hints only re-order or break ties among products
that already satisfy the message; never override an explicit request; never add an unstated constraint (incl.
dietary); never say "ti vedno kupuješ" (a save is not a purchase); avoid `rejectedProductIds` and `dislikes`
unless asked for. No extra model call: the hints are a small JSON block.

### L3→L5-3 Account deletion
There is no account-deletion flow yet (admin can only revoke). Any flow that deletes an account's data must call
`await deleteAllPersonalization({ id: accountId })` from `@/lib/personalization`.

### L3→L4-1 Preferred store (C3)
`src/lib/personalization/storeAdapter.ts` is a stub returning `null`. At merge (L4 merges before L3), replace its body
with `import { getPreferredStoreId as lead4 } from "@/lib/stores"; return (await lead4(account)) ?? null;`
Assumed signature: `getPreferredStoreId(account: { id: string }): Promise<string | null>`. Read-only; L3 never stores it.

### L3→L5-4 Shared import
`src/lib/personalization/store.ts` imports `CAS_SCRIPT` from `@/lib/assistant/v2/sessionStoreUpstash` (read-only
reuse of the existing compare-and-set Lua script). Please keep that export stable or tell L3.

### L3→ALL-1 New env flag
`NEXT_PUBLIC_SPARKO_PERSONALIZATION` (on/1/true/yes; default OFF, build-time inlined). Not added to `.env.example`
or Vercel; release owner decides. No new npm dependencies.

### L3→ALL-2 Shared-file edits (additive)
`src/components/shell/AppShell.tsx` (mounts `<PersonalizationTracker scope={storageScope} />`; not in the listed
shared files), `src/components/home/HomeView.tsx`, `src/components/collection/CollectionView.tsx`,
`src/components/sidebar/SettingsPanel.tsx`. All render nothing extra while the flag is off.
