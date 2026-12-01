# [S] Implementer lines record the session's real effort

## Goal

An agent writes its PR's `## Models` `Implementer:` line from what `quest` reads of the running session, so the line names the effort the session actually ran at (`Claude Code, claude-opus-5-5, high`) instead of `unknown` whenever the harness records it. The same read gives review the running session's own writer, which [implementer cutover](/quest/m0/telemetry/implementer-cutover.md) needs before the lines go.

## Plan

Found 2026-12-01 by moq-dev/kodecs' instructions audit ([moq-dev/kodecs#28](https://github.com/moq-dev/kodecs/pull/28)): every `Implementer:` line read `Claude Code, claude-opus-5-5, unknown`, though T3's delegate options carry `effort`. The effort is not hidden: Claude Code exports `CLAUDE_EFFORT` and writes `effort` and `perTurnEffort` on each assistant message, Codex records the turn's effort, and `token-max sessions` already reports each session's per-model effort (so session records sent to Kixel Quest carry it). Only the hand-written line loses it, because `assets/context/pr.md` tells agents to write `unknown` when unreported and nothing reports it to them.

- Add a `quest` command (name settled in review, e.g. `quest models self`) that finds the running session from `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID` (as `packages/cli/src/waits.ts` does), reads its local transcript through token-max, and prints `Implementer: <harness>, <model>, <effort>` for the model and effort with the most spend so far, taking the effort from the transcript rather than `CLAUDE_EFFORT`, which keeps the startup value after `/effort` or a model switch. It errors outside an agent session or when the transcript names neither, rather than printing `unknown`.
- Update `assets/context/pr.md`'s `## Models` rule and the iterate and run skills' `Implementer:` guidance to paste the command's line, keeping their size, arm, and cohort tags; this quest is the maintainer's request for those edits.
- Implementer cutover's same-turn review path (review reads the running session's own writer from its local record) reuses this reader instead of adding its own.
- Tests: a Claude transcript and a Codex rollout each yield the right harness, model, and effort; a mid-session effort change reports the one with the most spend; no session or no effort fails loudly.

## Waiting

- Maintainer: How should `Implementer:` lines learn the session's effort? Today agents write `unknown` because nothing tells them, though transcripts and session records hold it.
  - A `quest` command prints the running session's line from its transcript (Recommended) - fixes PR bodies now, and the cutover's same-turn review read reuses it after the lines go
  - SessionStart hook context states the effort - cheapest, but stale after `/effort` or a model switch, and Codex's SessionStart input does not carry it
  - Nothing interim: leave lines `unknown` until implementer cutover removes them - no new code, but the `m-writer-effort` trial keeps excluding `unknown` rows until the Worker rollout the cutover waits on

## Related

- [Implementer cutover](/quest/m0/telemetry/implementer-cutover.md) - replaces the lines with Kixel Quest's writer read and reuses this session reader
- [M writer effort readout](/quest/m0/m-writer-effort-readout.md) - sets `unknown` effort rows apart from its arms
