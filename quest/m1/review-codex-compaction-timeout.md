# [S] Mitigate Codex review context compaction timeouts with read-only levers

## Goal

Confirm what triggered context compaction on long Codex review turns (starting from the `moq-dev/studio#450` session rollout log) and prevent compaction-driven restart loops via minimal read-only mitigations—bounded command output, search-scope and post-compaction guidance in `packages/cli/src/review/prompt.ts`, and/or compaction fail-fast detection—without weakening Codex's read-only confinement or fail-closed verdict contract.

Non-goals: timeout salvage via a short resume turn, scraping interim `agent_message` text into verdicts, adding a writable scratch directory to Codex's sandbox profile, restricting `/nix/store` readability on Nix hosts, or editing `packages/cli/assets/REVIEW.md`.

## Plan

Decided 2026-12-26 (maintainer, `/quest-import`): ✅ read-only mitigation (`[S]`) — audit the `moq-dev/studio#450` rollout log first, then apply the smallest verified read-only lever (tool-output cap, `prompt.ts` scope/no-restart guidance, and/or compaction fail-fast) preserving Codex's read-only confinement and fail-closed verdict contract (rejected: timeout salvage via short resume turn, writable scratch dir, close).

Implementation:

1. **Audit root cause first**:
   - Inspect the recorded Codex JSONL rollout log for `moq-dev/studio#450` (or equivalent timed-out compaction runs from rollout archives/telemetry if local logs are gone) to confirm which tool calls bloated context and what JSONL event(s) Codex emits when context compaction occurs.
2. **Apply the smallest verified read-only lever(s)**:
   - **Bound per-command tool output (`packages/cli/src/review/harnesses/codex.ts:300-333`)**: Verify against the installed/pinned Codex CLI version whether Codex supports a native config key to bound tool output (such as `tool_output_token_limit`). If supported, pass it via `-c` in `codexFlags()` so broad searches cannot fill the context window in one shot. Do not pass unverified or unsupported config keys.
   - **Scope and post-compaction guidance (`packages/cli/src/review/prompt.ts:266-296,327-349`)**: Add concise guidance in `packages/cli/src/review/prompt.ts` (unprotected—do NOT edit protected `packages/cli/assets/REVIEW.md`) instructing reviewers to scope searches to the repository and specific dependency files rather than broad recursive greps over `/nix/store`, `~/.cargo`, or `~/.rustup`, cap shell output (`head`/`rg -m`), and after any context compaction continue from remaining unread areas instead of restarting from `change.patch` line 1.
   - **Compaction restart-loop fail-fast (`packages/cli/src/review/harnesses/codex.ts:71-140`, `packages/cli/src/review/harnesses/types.ts:49-79`, `packages/cli/src/review/runner.ts:169-212,257-315`)**: If the rollout log confirms Codex emits a recognizable compaction event (or repeats its opening `change.patch` read after compaction), detect the restart loop in `codex.reader()` and return `"end"` to stop the CLI early, mapping it through `Reply` in `runner.ts:failure()` to `ReviewerUnavailableError` so `seatTogether()` (`packages/cli/src/review/seats.ts:227-241`, `packages/cli/src/review/round.ts:62-97`, `packages/cli/src/review/review.ts:696-705`) replaces the seat immediately instead of burning 20–45 minutes to `TURN_TIMEOUT_MS`.
3. **Hard invariants**:
   - Keep Codex's bwrap/seatbelt/MXC filesystem profile strictly read-only (`packages/cli/src/review/harnesses/codex.ts:157-290`), with zero writable paths and `codexSandbox()`'s write-denial probe passing unchanged.
   - Keep `/nix/store` and `/usr` readable on non-Windows hosts (`packages/cli/src/review/harnesses/codex.ts:169`, `packages/cli/src/review/claude-sandbox.ts:56-65`) so `codex`, `git`, `rg`, `sh`, `node`, and shared libraries remain usable.
   - Keep verdicts strictly fail-closed (`--output-schema` JSON with `reviewed: true`).
4. **Tests (`packages/cli/test/review-prompt.test.ts`, `packages/cli/test/review-turn.test.ts`, `packages/cli/test/review-stall.test.ts`)**:
   - Add unit tests for any new `codexFlags()` config override, the added `prompt.ts` search-scope/post-compaction guidance, and (if added) `codex.reader()` compaction/restart-loop fail-fast mapping to `ReviewerUnavailableError` and seat replacement.
   - Confirm existing sandbox confinement tests (`codexSandbox` write-denial probe) and `just check` / `just test` pass.

## Closes

- [#2762](https://github.com/kixel-ai/quest/issues/2762)
