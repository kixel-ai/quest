# [S] Stop session record truncation on subagent completion, session end, and partial flushes

## Goal

`quest`'s record hooks queue uploads on `SubagentStop` and `SessionEnd` in addition to `Stop`, and `quest records sender` refuses to settle a queue entry whose transcript read was incomplete (`complete === false` or `skippedLines > 0`), so late turns, interrupted sessions, and subagents stop freezing stored session records at stale token counts.

Non-goals: building host-level financial or residual-accounting dashboards (rejected during `/quest-import` of [kixel-ai/quest#1193](https://github.com/kixel-ai/quest/issues/1193); deleted-checkout attribution was already fixed by [kixel-ai/quest#1190](https://github.com/kixel-ai/quest/pull/1190) and host coverage belongs to [ui.md](/quest/m0/visibility/ui.md)).

## Plan

Decided 2026-12-02 (maintainer, `/quest-import` of [kixel-ai/quest#1193](https://github.com/kixel-ai/quest/issues/1193)): ✅ narrow to the concrete sender-truncation bugs behind the 1,041-session token-count discrepancy between cached transcripts and stored records (rejected: sprawling host-usage residual-accounting reports).

Introduced by [kixel-ai/quest#718](https://github.com/kixel-ai/quest/pull/718):
- `packages/cli/src/hooks.ts` returns early on `SubagentStop` without queueing, so subagents finishing after their parent's last `Stop` stay missing or truncated until an unrelated parent `Stop` sweeps them.
- Neither `CLAUDE_HOOKS` nor `CODEX_HOOKS` in `packages/cli/src/hooks.ts` registers a `SessionEnd` queue trigger, so a session uploaded after an earlier `Stop` and then interrupted, cancelled, or closed freezes at the earlier turn's token count.
- `sendPass` in `packages/cli/src/send.ts` uploads and immediately calls `settle(q)` even when `session.complete === false` or `skippedLines > 0` (such as a transcript line still flushing to disk), deleting the queue entry without retrying once the flush completes.

Implementation notes:
- Queue the subagent (or parent sweep) on `SubagentStop` and queue the session on `SessionEnd` in `packages/cli/src/hooks.ts` (updating installed hook definitions cleanly for both Claude Code and Codex where supported).
- In `packages/cli/src/send.ts`, keep a queue entry pending (retry on the next sender pass, with a bounded retry ceiling or mtime check so a permanently corrupt JSONL line does not retry forever) whenever `session.complete === false` or `skippedLines > 0`.
- Keep idempotent re-uploads overwriting earlier partial rows cleanly on the ingest server (`ReplacingMergeTree(ingested_at)`).

Tests: hook tests verifying `SubagentStop` and `SessionEnd` enqueue session records; sender test where a transcript has a trailing partial line on pass 1 (`complete === false` / `skippedLines > 0`) and completes before pass 2, verifying pass 1 does not settle the queue entry and pass 2 uploads the full token count and settles it; permanently malformed line eventually stops retrying without wedging the queue.

## Closes

- [#1193](https://github.com/kixel-ai/quest/issues/1193)
