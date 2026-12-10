# [S] Use token-max --session and --harness filters in implementer, sender, and usage

## Goal

Pass targeted `--session` and pre-scan `--harness` filters to `token-max sessions` in `quest implementer`, `quest records sender`, and `quest usage` once [kixel-ai/token-max#433](https://github.com/kixel-ai/token-max/issues/433) ships, eliminating full-corpus transcript scans and multi-day CPU/RSS spikes on agent hosts while preserving session attribution and lineage completeness.

Non-goals: deduplicating multi-URL sender passes (handled independently in [Deduplicate token-max runs across mixed URL buckets in quest records sender](/quest/m0/telemetry/sender-dedup-token-max.md)) or modifying `token-max` itself.

## Plan

Verified in `packages/cli/src/implementer.ts:81-84`, `packages/cli/src/send.ts:802`, and `packages/cli/src/usage.ts:473-509`: all three callers scan every harness and every session since `since` even though `implementer` already knows its exact `(harness, session)`, `send` knows its queued stops' session IDs, and `parseSessions()` immediately discards harnesses Quest does not consume. On an agent host, `-7d`/`-30d` remembered resends full-parse 3,900-11,000 sessions (23 CPU-s, 600 MB-1.3 GB RSS) and read `opencode.db` on every run.

Once [kixel-ai/token-max#433](https://github.com/kixel-ai/token-max/issues/433) lands and Quest updates its `flake.lock` `token-max` pin:

1. **Shared consumed-harnesses list (`packages/cli/src/usage.ts`):** derive `runTokenMax()`'s repeatable `--harness` flags from the same canonical harness list that `parseSessions()` accepts, so when [Capture token spend from delegated and native Antigravity (agy) writer sessions](/quest/m1/agy-delegated-spend.md) adds `agy`, `--harness` stays in sync automatically and never drops `agy` sessions.
2. **`quest implementer` (`packages/cli/src/implementer.ts`):** pass `--harness <named.harness> --session <named.session>` instead of scanning all sessions since `firstTime`.
3. **`quest records sender` (`packages/cli/src/send.ts`):** pass repeatable `--harness` and `--session <id>` for the queued stops in the pass (relying on `token-max`'s transitive join-graph closure for subagents, parents, and forks). Verify the `owners(exported, started)` fallback at `packages/cli/src/send.ts:886` for a deleted-checkout subagent whose own transcript and `started` record name no repository: confirm with synthetic tests whether the emitted session trees already supply its repository, and if any deleted-checkout case relies on an unrelated session sharing `cwd`, keep a narrow compatibility fallback rather than silently dropping or reassigning records.
4. **Version/flag gating:** fail loudly and clearly if an older `token-max` binary on `PATH` rejects `--session` or repeatable `--harness`, without conflating an unsupported flag with a missing or unindexed session.
5. **Verification:** add unit tests in `test/implementer.test.ts`, `test/send.test.ts`, and `test/usage.test.ts` comparing complete synthetic records from targeted export against the existing windowed export (including deleted-checkout `owners()` fallback, remembered retries, subagent/fork trees, and an unrelated session sharing `cwd`), and record before/after CPU and peak RSS on an agent host in PR `## Validation`.

## Waiting

- kixel-ai/token-max: land repeatable `--session <id>` (with transitive join-graph closure) and repeatable pre-scan `--harness` filtering in [kixel-ai/token-max#433](https://github.com/kixel-ai/token-max/issues/433) (and optional window summary cache in [kixel-ai/token-max#432](https://github.com/kixel-ai/token-max/issues/432)); clear once `kixel-ai/token-max`'s default branch supports both flags in `token-max sessions`.

## Closes

- [#1713](https://github.com/kixel-ai/quest/issues/1713)

## Related

- [Deduplicate token-max runs across mixed URL buckets in quest records sender](/quest/m0/telemetry/sender-dedup-token-max.md) - independent sender-pass optimization
- [Capture token spend from delegated and native Antigravity (agy) writer sessions](/quest/m1/agy-delegated-spend.md) - shares the consumed-harnesses list passed to `--harness`
