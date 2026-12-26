# [M] Consolidate GitHub check-rollup queries and ruleset capability parsing

## Goal

Establish a single source of truth in `packages/github` for commit `statusCheckRollup` querying, pagination, and required-check/workflow matching, plus parsed branch ruleset capabilities on `requirements()`, eliminating four duplicated check-rollup implementations and seven inline ruleset parsers across `packages/github`, `packages/cli`, and `packages/land`.

Non-goals: changing the public `Check` JSON schema or plain-line output format of `quest pr status` (`docs/pull-requests.md`), replacing `PULL_MUTATIONS` or moving edit/comment/close writes to REST (tracked separately in [cli-app-reads-and-rest-writes.md](/quest/m0/scaling/cli-app-reads-and-rest-writes.md)), or altering merge-queue / check-gating policy.

## Plan

- **Unify `statusCheckRollup` querying, pagination, and requirement matching (`packages/github/src/checks.ts`, `status.ts`, `wait.ts`, `files.ts`, `packages/cli/src/pr/land.ts`, `packages/land/src/land.ts`)**:
  - Extract one shared `ROLLUP_CONTEXT_FIELDS` selection, one shared rollup-context pagination helper (`readCheckContexts`), one canonical `ACTIONS_APP` constant (currently duplicated across `packages/github/src/signals.ts`, `packages/cli/src/pr/next/checks.ts`, and `packages/land/src/land.ts`), and one shared required-check/workflow matcher (`reported`, `unreported`, required-context matching) in `packages/github/src/checks.ts`.
  - Switch `packages/github/src/status.ts` (`stateOf`), `packages/github/src/wait.ts` (`CHECKS`, `landingFields`, `moreContexts`, `checkActivities`), `packages/github/src/files.ts` (`FIELDS`, `requiredChecks`), and `packages/land/src/land.ts` (`checks`) to consume the shared fragment, pagination helper, and matcher.
  - Delete the duplicated `CONTEXTS`, `MORE_CONTEXTS`, and `contexts()` implementation from `packages/cli/src/pr/land.ts` (or `packages/local/src/pr/land.ts` if [split-core-and-decouple-land-from-cli.md](/quest/m1/conflict-decoupling/split-core-and-decouple-land-from-cli.md) lands first).
- **Share check-spec formatting/parsing without changing the public `Check` schema (`packages/github/src/checks.ts`, `status.ts`, `packages/cli/src/pr/next/checks.ts`, `packages/land/src/land.ts`)**:
  - Keep `Check` in `packages/core/src/forge.ts` unchanged so `quest pr status --json` and `docs/pull-requests.md` keep their exact existing schema.
  - Export shared `formatCheckSpec` / `parseCheckSpec` and `isWorkflowKey` helpers alongside `ACTIONS_APP` from `packages/github/src/checks.ts` and switch `packages/github/src/status.ts` (`unreported`), `packages/cli/src/pr/next/checks.ts`, and `packages/land/src/land.ts` (`formatCandidateCheck` / `parseCandidateCheck`) onto them instead of duplicating ad-hoc `(from app ...)` and workflow regexes.
- **Centralize parsed ruleset capabilities on `requirements()` (`packages/github/src/client.ts` and callers)**:
  - Extend `requirements()` (`packages/github/src/client.ts`) to return parsed, typed capability fields alongside `checks` and `workflows`: `resolvesThreads`, `mergeQueue`, `landApps` (apps authorized for `LAND_CHECK`), `allowedMergeMethods`, and `requiredApprovals`, plus export one canonical merge-method mapping (`ALLOWS` / `METHOD_NAMES`).
  - Replace inline ruleset predicate re-parsing across `packages/cli/src/pr/{enqueue,routine,hold,bot}.ts`, `packages/cli/src/pr/next/gather.ts`, `packages/land/src/land.ts`, and `packages/land/src/land-dependabot.ts` with reads of the structured `Requirements` fields.
- **Verification**:
  - Cover required-check/workflow matching (same name from two apps, app-pinned vs any-app, required workflow files), shared `formatCheckSpec` / `parseCheckSpec` round-trips across `quest next` and `quest-land`, and parsed `Requirements` capability fields across ruleset combinations.
  - Run `just check` and `just test`.

## Related

- [Split core into manifest and decouple land from cli](/quest/m1/conflict-decoupling/split-core-and-decouple-land-from-cli.md) - moves `packages/cli/src/pr/land.ts` into `packages/local/src/pr/land.ts`; placing shared rollup and ruleset helpers in `packages/github` shrinks both packages
- [Move CLI GitHub reads to App tokens and non-GraphQL writes to REST](/quest/m0/scaling/cli-app-reads-and-rest-writes.md) - handles CLI write transport separately without colliding with this read/ruleset consolidation
