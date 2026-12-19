# [M] Exclude T3 async-answer replies, ingest T3 user_input dialogs, and map deleted T3 worktrees

## Goal

Exclude `async-answer:` rows from `readT3Messages()` in `packages/cli/src/transcript-parse.ts`, parse resolved T3 `user_input` structured-question dialogs (joining `orchestration_v2_projection_runtime_requests` with `orchestration_v2_projection_turn_items` for full questions, options, recommendations, `dialogId`, and wait times) as a deduplicated fallback in both `messages()` and `sessionAnswers()` (`packages/cli/src/decisions.ts` -> `quest records flush` -> ClickHouse `decisions`), and resolve deleted T3 worktrees to their verified repository in `readT3Projects()` / `repositories()`.

Non-goals: guessing repositories from directory basenames, exporting question wording or option labels to ClickHouse, or reading real host transcripts in unit tests.

## Plan

Decided 2026-12-19 (maintainer, `/quest-import`): ✅ Bundle `async-answer:` filtering, full T3 `user_input` dialog ingestion for both `messages()` and ClickHouse `decisions` (`decisions.ts`), and deleted-worktree repository mapping in one `[M]` quest (rejected: audit-only parser fix without ClickHouse `decisions` wiring; deferring). Kept at `quest/m1/` top level rather than inside `quest/m1/telemetry/` so it does not gate that epic's sized `README.md`.

Observed evidence (2026-12-12 to 2026-12-19 weekly mistake audit): 796 of 2,073 raw baseline `kind: "message"` rows (38.4%: 571 Antigravity, 225 Claude) were leaked `async-answer:` replies, 573 resolved Antigravity dialogs (1,463 answered questions) were omitted from `kind: "answer"` and ClickHouse `decisions`, and 65 baseline answers fell back to raw deleted T3 worktree paths instead of `owner/repo`.

Implementation steps:
1. **Exclude `async-answer:` rows in `readT3Messages()`:** In `packages/cli/src/transcript-parse.ts`, skip rows whose `message_id` starts with `"async-answer:"` so structured-question replies never pollute typed human turns. Extend `T3_DRIVERS` so T3's Antigravity driver maps consistently to `"agy"`.
2. **Read resolved T3 `user_input` dialogs:** Add a T3 dialog reader in `packages/cli/src/transcript-parse.ts` joining `orchestration_v2_projection_runtime_requests` (`kind = 'user_input'`, `status = 'resolved'`) with `orchestration_v2_projection_turn_items` (and run/provider/thread/project tables) to recover each answered question's text, header, options, `(Recommended)` options, picked answers, shared `dialogId` (preserving `#2051`'s per-question identity and shared dialog ID), `askedAt` / resolution time (for `answerMs`), harness, session ID, and repository.
3. **Wire as a deduplicated fallback in `messages()` and `sessionAnswers()`:**
   - In `messages()` (`packages/cli/src/transcript-parse.ts`), merge resolved T3 `user_input` answers where native Claude/Codex logs did not already emit them, deduplicating by provider/session, dialog, and question index (never by reply text or timestamps) so excluding `async-answer:` never drops the only answer record while sessions present in both native logs and T3 SQLite are never double-counted.
   - In `sessionAnswers()` (`packages/cli/src/decisions.ts`, called from `groupDecisions()` in `packages/cli/src/send.ts`), fall back to the T3 `user_input` dialog reader for sessions without native answers (including Antigravity `agy` sessions, checking how `session.files` and T3 SQLite path discovery interact), preserving repository admission, decision-upload opt-in (`read.consented`), privacy (no question text or option labels leave the host), and idempotent re-flushes via `firstSent()`.
4. **Resolve deleted T3 worktrees from verified project metadata:** Inspect why deleted T3 worktree paths missed `readT3Projects()` / `repositories()` in `packages/cli/src/transcript-parse.ts` (for example symlinked paths vs `realpathSync`, archived/unlinked threads, or session-key mismatches) and map deleted worktrees back to their project root strictly via verified T3 project metadata, never by guessing from directory names.
5. **Tests (synthetic fixtures only):** Add unit tests in `test/transcript-parse.test.ts` and `test/decisions.test.ts` covering: (a) typed T3 human turns retained while `async-answer:` rows are excluded, (b) a multi-question Antigravity dialog emitted by both `messages()` and `sessionAnswers()` -> `sessionDecisions()` with accurate `dialogId`, `recommended`, `answer`, and `answerMs`, (c) Claude and Codex sessions present in both native logs and T3 SQLite deduplicated without double-counting, (d) deleted T3 worktree resolution from verified project metadata (including canonical/symlink path cases), and (e) idempotent re-flush behavior via `firstSent()`.

## Closes

- [#2248](https://github.com/kixel-ai/quest/issues/2248)

## Related

- [Mistake audit](/quest/m1/mistake-audit.md) - re-evaluates cross-harness decision agreement once Antigravity dialogs land
- [T3 worktree PR attribution](/quest/m0/t3-worktree-pr-attribution.md) - companion T3 worktree session telemetry fix
