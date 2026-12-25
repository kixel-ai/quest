# [M] Confine external-issue triage and harden review/import/afk skills

## Goal

Run external GitHub issue triage inside Quest's native-sandboxed read-only runner via a new `quest triage` command over pre-fetched escaped issue JSON, hold all reviewer-written prose on external contributor PRs for maintainer review instead of auto-posting it (regardless of `securityPass`), and queue external or unconfirmed-author `/quest-import` recommendations for `/quest-back` under `/quest-afk` instead of automatically dispatching worktree writers — keeping triage latency low via single batched GitHub reads and lightweight native sandboxing.

Non-goals: changing `/quest-import`'s standalone session ownership ([2026-12-06 decision](/docs/decisions/2026-12-06-standalone-issue-import.md)), changing verified-writer issue triage autonomy, or adding a separate sandbox wrapper outside the shared reviewer confinement runner.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan`, amended after review): ✅ add a confined `quest triage` command reusing the native-sandboxed reviewer runner (Claude Code native sandbox + Codex native permission profile and `shell_environment_policy`) over pre-fetched escaped issue JSON, never auto-post reviewer-written findings/decisions prose to an external contributor PR regardless of `securityPass`, and disable `/quest-afk` automatic `Fix`/`Plan` writer dispatch for external or unconfirmed-author issues (queueing them for `/quest-back`) (rejected: gating auto-posting only on `securityPass === "failed"`, which still trusts the reviewer's own verdict flag; keeping external triage in unsandboxed harness subagents; deferring skill edits).

Performance constraint: pre-fetch issue metadata, bodies, comments, and author repository permissions in one batched read outside the sandbox (using cached read tokens and existing GraphQL batching) before invoking the confined runner so triage adds no per-issue shell overhead or extra API round trips.

Implementation:

- **Confined `quest triage` CLI command (`packages/cli/src/commands/`, `packages/cli/src/review/`)**:
  - Add `quest triage <issue-url...>` (and `--json`) reusing the shared native-sandboxed reviewer runner from [codex-and-windows-reviewer-sandbox](/quest/m0/security/codex-and-windows-reviewer-sandbox.md) so tool subprocesses run offline, read-only against the clean fetched base, and with allowlisted env and hidden `$HOME`/credential paths while the CLI itself connects to its model API.
  - Pre-fetch issue metadata, bodies, comments, and verified author write access (`canPush`) outside the sandbox, serialize non-writer issue text as bounded escaped JSON inside delimited untrusted blocks (same escaping discipline and size caps as `contributorBody`), and return structured JSON triage output (`Plan` / `Fix` / `Close`, rationale, verified `file:line` evidence, and untrusted-content flags).
  - Fail closed on any host where no seat's sandbox can confine tool subprocesses when triaging an external or unconfirmed-author issue.
  - Document `quest triage` in `--help`, `docs/`, and register its JSON schema in `quest schema`.
- **Transcript audit & skill updates (`packages/cli/assets/skills/review.md`, `packages/cli/assets/skills/import.md`, `packages/cli/assets/skills/afk.md`)**:
  - Per `AGENTS.md`, run a cross-host transcript audit of recent `/quest-import` and contributor `/quest-review` sessions before editing `packages/cli/assets/skills/` (the maintainer explicitly approved these planned skill changes during `/quest-plan`).
  - `packages/cli/assets/skills/review.md`: never auto-post reviewer-written findings or flagged-decision prose onto an external contributor PR unasked, whatever `securityPass` reports; hold reviewer output for the maintainer's pick/manual response (posting at most a fixed non-prose status notice such as a body-length refusal).
  - `packages/cli/assets/skills/import.md` & `packages/cli/assets/skills/afk.md`: run external or unconfirmed-author issue triage through confined `quest triage` instead of unsandboxed `delegate_task`, and under `/quest-afk` leave external/unconfirmed `Plan`/`Fix` recommendations queued for `/quest-back` instead of automatically dispatching full-privilege worktree writers.
- **Tests**:
  - Add unit tests covering issue-JSON escaping, body-length truncation/refusal, untrusted-author fail-closed gating without a supported sandbox, and structured triage schema parsing; update skill consistency tests in `packages/cli/test/skills.test.ts`.

## Required

- [Confine Codex tool subprocesses natively, tighten contributor confinement, and escape review prompts](/quest/m0/security/codex-and-windows-reviewer-sandbox.md) - provides the shared native-sandboxed runner that `quest triage` reuses
