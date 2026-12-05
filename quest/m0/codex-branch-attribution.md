# [S] Attribute Codex sessions that switch branches after starting

## Goal

`quest usage` (local and `--ssh`) and `quest records` attribute Codex writer sessions that start on one branch and later switch to or push a PR's head branch, restoring accurate cross-vendor writer cost readouts.

## Plan

Claude Code transcripts record `gitBranch` on every message, whereas Codex rollouts write `git.branch` only once in `session_meta` at start. When T3 Code starts a Codex writer on an initial worktree branch and the agent switches to `quest/...`, neither `quest usage` nor `quest records` attributes the writer session (0 of 78 Sol-written `quest/` PRs matched their writer in the 2026-11-29..2026-12-05 readout).

Once the `## Waiting` design choice is settled, implement the chosen branch-capture path across `packages/cli/src/usage.ts` (including `--ssh`) and `packages/cli/src/records.ts`.

Tests: unit/integration tests covering a Codex session that starts on one branch and switches to or pushes another, verifying PR attribution in both `quest usage` and `quest records`.

## Waiting

- Maintainer: How should Quest capture post-start branch switches for Codex sessions (used by both `quest usage` local/`--ssh` and `quest records`)?
  - Record in Quest state + file token-max issue (Recommended) - Quest's Codex Stop hook and `quest start` append reached branches to `$XDG_STATE_HOME/quest/started` (authoritative going forward, already fetched over `--ssh` via `readRemoteStarts`), and file a `kixel-ai/token-max` issue to parse `git push`/branch-switch commands from Codex rollouts so historical sessions recover retroactively
  - Quest state only - update `$XDG_STATE_HOME/quest/started` from hooks and `quest start` for future sessions without heuristic rollout parsing
  - token-max only - file a cross-repo issue in `kixel-ai/token-max` to extract branch switches from Codex rollouts into `session.branches`, covering past and unhooked sessions with no Quest state change

## Closes

- [#1428](https://github.com/kixel-ai/quest/issues/1428)
