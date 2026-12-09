// TEST-ONLY helper for scripts/qa/screens.mjs (run via tsx): provisions the e2e reviewer in the fake Upstash store
// (E2E_PORT / E2E_UPSTASH_PORT / E2E_UPSTASH_TOKEN env, same as tests/e2e/auth.setup.ts) and prints its activation token.
import { E2E_REVIEWER, E2E_REVIEWER_PASSWORD, e2eStore, provisionAccount } from "../../tests/e2e/auth-credentials";

async function main() {
  const store = e2eStore();
  await store.run("FLUSHALL");
  const reviewer = await provisionAccount(store, E2E_REVIEWER, "reviewer", E2E_REVIEWER_PASSWORD);
  console.log(JSON.stringify({ identifier: E2E_REVIEWER, password: E2E_REVIEWER_PASSWORD, token: reviewer.token }));
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
