# [M] Trim CLI gate, runner, cache, and telemetry test monoliths

## Goal

Cut wall-time bombs, sleep-heavy flake duplicates, retired-feature tests, and bloated telemetry/cache permutations in `packages/cli/test/` (`test.test.ts`, `gate.test.ts`, `admission.test.ts`, `send.test.ts`, `records.test.ts`, `task-cache.test.ts`, and related cache/telemetry files) while protecting every empirically verified gate, runner, `.env`/libc security, cache, dev-shell, and telemetry bug-catching test.

Non-goals: deleting `packages/cli/test/service.test.ts` (owned by [drop-records-install-shim.md](/quest/m1/slim-quest/drop-records-install-shim.md)); deleting `packages/cli/test/transcript-parse.test.ts` (owned by [drop-transcript-forensics.md](/quest/m0/drop-transcript-forensics.md)); modifying `packages/cli/src/ci/gate.ts` admission policy (replaced by [#2495](https://github.com/kixel-ai/quest/pull/2495)); touching review, PR workflow, or git/merge tests owned by sibling quests.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after 30-day CI + 7-host transcript audit):

- **Full purge across CLI gate/runner/telemetry suites now.** ✅ Trim bloated monoliths and critical-path wall-time bombs ahead of `cli-redesign` ([PR #2460](https://github.com/kixel-ai/quest/pull/2460)) while excluding `service.test.ts` (owned by [drop-records-install-shim.md](/quest/m1/slim-quest/drop-records-install-shim.md)) (rejected: deferring CLI trims until after `cli-redesign`).

Implementation (every target named by test title paired with its surviving coverage):

- **Delete `packages/cli/test/health.test.ts`** (33L; 2-line fetch-wrapper mock, 0 real bug catches).
- **Eliminate critical-path wall-time bombs**:
  - `packages/cli/test/test.test.ts` (4,951L, 29.3s, largest file in repo):
    - **Protect** all fixtures (`oidcJwt`, `TASK_STORAGE`, `remoteFixture`, `hostCache`), all remote-cache / OIDC / `--no-local-cache` / token-isolation tests (`10` fleet `srcBug` sessions, 2 CI fails), all dev-shell env cache tests (`"dev-shell env cache hits across rotating secrets and sessions..."`, `"a keyed shell preserves live-only hook exports and rechecks the stock mbx shim"`, `"every checkout of a dev shell shares its captured environment unless the shell names the checkout"`, and `shellLookup()` tests), all `--explain-key` tests (`"explain-key names the part of the key that changed..."`, `"explain-key gives a Cargo selection one key..."`, `"explain-key says why a task is uncached..."`), `"a cached pass with a terminal JUnit failure is a miss"`, `"a pass is not recorded when a file it reads appears or comes back as it runs"`, and `"a Cargo pass is not recorded when the lockfile changes as it runs"`.
    - Collapse the 5 slow enclosing-gate cancellation tests (`"fail-fast stops a task's command under an enclosing gate"`, `"fail-fast stops a detached descendant in an enclosed task"`, `"fail-fast stops a task that ignores SIGTERM under a process-group gate"`, `"terminal Ctrl-C reaches tasks under an outer gate's scope..."`, `"expiry of an enclosing process group gate kills a stubborn quest test task"` — 15.2s total, 52% of the file) down to **2 fast tests** (1 fail-fast + 1 Ctrl-C under an enclosing gate, with shortened sleeps instead of `sleep 300` / 1s waits) so `quest test` cancellation forwarding stays tested without burning 15s.
    - Delete ONLY integration tests whose exact behavior is already proven by a dedicated unit file: `"a Cargo.lock change selects only the crates whose resolved packages it changes"` and `"a bun.lock change selects only the packages whose locked packages it changes"` (covered by `lock-reach.test.ts` + `js-workspace.test.ts`), `"a report Kixel Quest's reader would refuse is named"` (covered by `ci-post.test.ts`), and redundant Cargo-config / savings-log permutations verified to be covered by `task-cache.test.ts` / `cache-savings.test.ts` / `cache-serve.test.ts` before removal.
- **Trim telemetry & cache test monoliths**:
  - `packages/cli/test/send.test.ts` (3,713L, 2nd largest file): **protect** core queue/flush/PR-binding/Antigravity/consent/repricing tests (`6` `srcBug` sessions + CI Dec 11 Antigravity catch); delete retired `"breaker outcomes survive an ingest flush without sharing evidence, even with decision consent"` (removed in [PR #2172](https://github.com/kixel-ai/quest/pull/2172)), retired `"a flush discards old non-ingest stops without pricing or forwarding them"` ([PR #2239](https://github.com/kixel-ai/quest/pull/2239)), and replace the Windows-flaky `"the flush Quest starts in the background is the scheduler"` (Dec 24 Windows timeout) with a deterministic non-timing check; consolidate redundant `test.each` & retry/reprice permutations without losing unique coverage.
  - `packages/cli/test/records.test.ts`: **protect** core record/wait/transcriptFacts/buildRecords tests (`1` `srcBug`) and keep `parseRecord` invariants exercised by `server-skew`; trim only redundant negative permutations in `test.each` tables.
  - `packages/cli/test/task-cache.test.ts`: delete the slow 2.7s live-probe duplicate test and trim redundant Cargo/unit-input boilerplate while keeping dev-shell env delta & memoization equivalence tests.
  - Trim moderate boilerplate/permutations across `cache-push.test.ts`, `cache-serve.test.ts` (~3.5s cut), `sessions.test.ts`, `host-logs.test.ts`, `provider-quota.test.ts` (~2.0s cut), `telemetry-config.test.ts` (~1.5s cut), and `signals.test.ts`.
- **Keep untouched**: `service.test.ts` (owned by [drop-records-install-shim.md](/quest/m1/slim-quest/drop-records-install-shim.md)), `transcript-parse.test.ts` (fast 0ms unit tests covering active Codex 0.146/0.162/current parser branches), `bun-run.test.ts`, `cache-savings.test.ts`, `ci-post.test.ts`, `ci-run.test.ts`, `cpu-features.test.ts`, `disk-cache.test.ts`, `gate-runs.test.ts`, `host-runs.test.ts`, `ingest-config.test.ts`, `js-workspace.test.ts`, `lock.test.ts`, `lock-reach.test.ts`, `prices.test.ts`, `query.test.ts`.
- Verification: `just check`, `just test`, and `bun run --cwd packages/cli test` clean.

## Related

- [Remove deprecated quest records install self-teardown shim](/quest/m1/slim-quest/drop-records-install-shim.md) - owns deleting `packages/cli/test/service.test.ts`
- [Drop transcript-forensics parsers and role-guessing](/quest/m0/drop-transcript-forensics.md) - owns deleting `packages/cli/test/transcript-parse.test.ts`
