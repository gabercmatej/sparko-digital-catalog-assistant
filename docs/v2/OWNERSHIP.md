# Chat V2 — work packages and file ownership

The shared contract is `src/lib/assistant/v2/contracts.ts`. Only the architect changes it. If you need a change, describe it in your report and don't edit the file yourself.

Everyone shares one worktree, `C:/Users/Maj/sparko-wt/v2` on branch `feat/chat-v2-foundations`.

- Edit only the files you own.
- Read any file you like.
- Don't commit, push or deploy.

| Package | Owner | Files |
|---|---|---|
| B1 Benchmark and runner | evals agent | `evals/**`, `tests/unit/evals*.test.ts` |
| B2/B3/B4 Data, search, pricing, tools | data/tools agent | `src/lib/catalog/**`, `src/lib/search/**`, `src/lib/pricing/**`, `src/lib/assistant/v2/tools/**`, `tests/unit/v2-{repository,search,pricing,tools}*.test.ts` |
| C1/C3/C4/C5 Orchestrator, state, ledger, route, UI flag | orchestrator agent | `src/lib/assistant/v2/{engine,orchestrator,state,sessionStore,ledger,validator,prompt,stream,blocks,config,fallback}.ts`, `src/app/api/chat/v2/**`, the V2 switch in `src/components/**` (additive only), `tests/unit/v2-{orchestrator,state,ledger,validator,route,stream}*.test.ts` |

Rules that apply to every package:

- **Production files:** V1 files (`src/lib/assistant/*.ts` outside `v2/`, and `src/app/api/chat/route.ts`) are read-only. Don't touch `src/lib/auth/**`, `src/proxy.ts`, `src/app/api/auth/**`, `src/app/api/admin/**` or `.secrets/`.
- **Money and dates:** money is integer cents. "Today" is injected and uses the Europe/Ljubljana calendar date. An expired offer is never current.
- **Paid API calls:** only the evals runner and the model comparison may call the live API. Each run needs `EVAL_BUDGET_USD` (default 5) and stops before it exceeds that budget. Unit tests never call the network.
- **Access:** V2 is reachable only when `CHAT_V2_ENABLED=1` **and** `NODE_ENV !== "production"`, and the request is authenticated like V1. Reviewers never see it.
