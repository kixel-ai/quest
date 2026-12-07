# [S] Classify Codex usage-limit 429 responses ahead of credential refusals

## Goal

Classify explicit Codex usage-limit and cooldown HTTP 429 responses as per-model rate limits (preserving the provider's reset time when returned) ahead of heuristic credential-refusal checks in `packages/cli/src/review.ts` and `packages/cli/src/agent.ts`, keeping "fix that provider's credential" strictly for confirmed auth refusals.

Non-goals: probing extra provider endpoints (`/v1/models`), adding retry loops around 429s, or changing non-Codex auth classification outside the shared precedence fix.

## Plan

Verified on `main`:

- `packages/cli/src/review.ts:2496-2508` (`failure()`) checks `reply.status === 401 || cli.reviewer.unauthorized.test(\`${reply.error ?? ""}\n${stderr}\`)` (`/\b401 Unauthorized\b|sign in again/` from `packages/cli/src/agent.ts:133`) BEFORE `if (reply.limited)`.
- Even when `codex.reader` (`review.ts:1381-1422`) populates `reply.limited` from `model_cooldown` / `usage_limit_reached` / `RETRIED_429` (`packages/cli/src/limit.ts:15, 26-39`), any matching `401 Unauthorized` or `sign in again` text in `stderr` (16 KiB tail) or an embedded proxy error string causes `failure()` to throw `ReviewerUnavailableError("codex", "login rejected", "...; fix that provider's credential")`, marking the entire `codex` harness down (`logged-out`) instead of raising a per-model `ReviewLimitError` (`limited`).
- `packages/cli/src/agent.ts:957-960` has the same `result.unauthorized ? "logged-out" : result.limited ? "limited" : "failed"` precedence.

Implementation notes:

- Evaluate explicit usage-limit/cooldown evidence (`reply.limited` / `result.limited`, including `model_cooldown`, `usage_limit_reached`, and `reset_time` parsing in `packages/cli/src/limit.ts`) ahead of heuristic `unauthorized` regex matches across stderr/error text, while keeping confirmed auth refusals (`reply.status === 401` or genuine 401/403 credential failures without explicit quota/cooldown evidence) mapped to `ReviewerUnavailableError("login rejected", ...)`.
- Surface the provider's reset duration/timestamp when present (for example `reset_time` such as `"65h14m10s"` in proxy cooldown JSON), leaving reset unknown when absent rather than guessing.
- Add fake-provider tests covering: (1) custom Codex provider returning 429 `model_cooldown` / `usage_limit_reached` (both with and without `reset_time`, and with noisy `401 Unauthorized` text in stderr), (2) ordinary non-quota 429 throttling, (3) genuine credential rejection, and (4) unreachable route, across both `review.ts` and `agent.ts`.

## Closes

- [#1540](https://github.com/kixel-ai/quest/issues/1540)
