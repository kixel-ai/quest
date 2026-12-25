# [S] Quiet unconfigured ingest warnings and clarify quest review prerequisites

## Goal

Stop `quest review` from warning about a missing Kixel Quest ingest token on hosts that never configured telemetry, and surface clear, actionable prerequisites and errors for Git 2.41+, Linux sandbox tools (`bwrap` and `socat`), and single-CLI vs two-seat review levels.

Non-goals: weakening the fixed two-seat review requirement on `M`+ or guarded PRs, adding per-repo review config, or splitting `quest review` subcommands (owned by [review-subcommands-and-engine-split.md](/quest/m1/cli-redesign/review-subcommands-and-engine-split.md)).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan`): ✅ keep the fixed two-seat policy on `M`+ and guarded PRs, silence the `no ingest token for Kixel Quest` warning when neither `QUEST_INGEST_URL` nor `ingest.json` is configured, and tighten prerequisite errors and docs (rejected: adding a `--single-seat` certification flag for non-guarded `M`+ PRs; leaving unconfigured warnings unchanged).

Implementation:

- **`packages/cli/src/telemetry/pr-state.ts`**:
  - In `reviewedPull()`, return `null` silently without calling `deps.warn(...)` only when neither `QUEST_INGEST_URL` (trimmed non-empty) nor `ingest.json` is configured (checking `ingestTarget(deps.env) === null` alone would also silence query-only hosts that set `QUEST_INGEST_URL` without `QUEST_INGEST_TOKEN` per `packages/cli/src/telemetry/tokens.ts:24-32`). Still warn on query-only hosts (`QUEST_INGEST_URL` set without `QUEST_INGEST_TOKEN`) and on `PrStateUnavailableError` (timeout, network error, HTTP 403, or 5xx) when an ingest target is configured.
- **Actionable prerequisite diagnostics (`packages/cli/src/review/harnesses/claude.ts`, `packages/cli/src/review/history.ts`)**:
  - Verify missing-sandbox (`bwrap` / `socat`) and Git < 2.41 diagnostics stay clear and concise, naming what to install or upgrade without leaking host-specific assumptions.
- **Docs (`docs/review.md`, and `llms.txt` if landed)**:
  - Add a brief upfront prerequisites note in `docs/review.md` naming Git ≥ 2.41, `bwrap` and `socat` on Linux for Claude Code's sandbox, and that single-CLI setups can review non-guarded `XS`/`S` writer PRs while `M`+ and guarded PRs require both Claude Code and Codex logins.
- **Tests (`packages/cli/test/writers.test.ts`)**:
  - Add a test asserting `reviewedPull()` emits no stderr warning when neither `QUEST_INGEST_URL` nor `ingest.json` exists, while keeping the existing query-only host (`QUEST_INGEST_URL` + `QUEST_QUERY_TOKEN`) and `PrStateUnavailableError` (`403`/`503`/timeout/connection) warning assertions green.

## Related

- [Split quest review subcommands, fix exit codes, and decouple engine from recorder](/quest/m1/cli-redesign/review-subcommands-and-engine-split.md) - touches `packages/cli/src/review/`
