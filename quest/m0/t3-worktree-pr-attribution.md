# [M] Attribute t3/* and detached worktree sessions to their PR and role

## Goal

Attribute delegated worktree sessions (including Codex JS `exec` sessions running on `t3/*` branches or detached HEAD) to their target PR and true workflow role (`implementing`, `iterating`, `reviewing`, `planning`) from explicit `quest` invocations (`quest iterate <pr>`, `quest start`, `quest skill`, `quest records route`), so PR spend caps (`spend ... exceeded`), writer A/B attribution, and per-PR cost views include them instead of dumping them into `role = 'interactive', pulls = []`.

Non-goals: attributing genuine ad-hoc human interactive sessions that touch no PR or quest workflow.

## Plan

Decided 2026-12-19 (maintainer, `/quest-plan`): ✅ Attribute `t3/*` and detached worktree sessions from `quest iterate`/`start`/`route` commands (including inside Codex JS `exec` scripts) so PR spend caps and writer tracking cover them (rejected: drop).

Observed evidence (2026-12-18 to 2026-12-19 after `#2216` began emitting `interactive` sessions):
- `interactive` spend jumped from `$0/day` on Dec 17 to **`$1,126.81` on Dec 18** and **`$1,005.75` (partial day) on Dec 19** (`$2,133` in 36 hours).
- Of 581 `interactive` sessions in that window, **554 were Codex (`$2,072.80`)** and **484 ran on `t3/*` worktree branches (`$1,829.28`)**.
- Inspecting the single largest `interactive` session (`$77.32` on `kixel-ai/rind`) confirmed it ran `quest records route --size L --harness codex ...` and `quest iterate 2242` inside Codex's `custom_tool_call` (`name: "exec"`) JS sandbox, stayed in a `t3/*` worktree (because `quest iterate` refused on a starter hold or detached checkout), and therefore fell through `packages/cli/src/records.ts` with `own = undefined`, `skills = []`, and `branch = "t3/..."` to `role = "interactive", pulls = []` — completely bypassing PR spend caps and writer tracking.

Implementation steps:
1. **Extract Codex `exec` commands and skills in `packages/cli/src/transcript.ts`:** Reuse `posted.ts`'s Codex `function_call` / `custom_tool_call` (`name: "exec"` JS `cmd: "..."`) command extraction in `readCodex` (matching `readAgy` and Claude) so `quest skill <name>`, `quest iterate <pr>`, `quest start <quest>`, `quest ready <pr>`, and `quest review --pr <pr>` invocations are recovered into `TranscriptFacts` (both skills and referenced PR numbers/URLs).
2. **Resolve PR ownership and role from explicit `quest` PR commands in `packages/cli/src/send.ts` and `packages/cli/src/records.ts`:**
   - Keep `reachedBranches` and explicit routing pins primary; only when `ownOf(s)` finds no PR via `reachedBranches` (e.g., `t3/*` branch or detached HEAD), fall back to resolving the session's PR from unambiguous same-repo PR references in its `quest iterate <pr>` / `quest ready <pr>` / `quest review --pr <pr>` calls against the repository's fetched `pulls`, preserving multi-repo isolation (`elsewhere` / private-fork rules).
   - Ensure `roleOf` classifies sessions invoking `quest-iterate` / `quest iterate <pr>` as `iterating`, `quest-start` / `quest start` as `implementing`, and `quest review --pr <pr>` (or a reviewer's `quest ready <pr>` when no `quest-iterate`/`quest-start` skill or command ran) as `reviewing` — so a Codex review session on a `t3/*` branch is never mislabeled as a writer (`implementing`/`iterating`).
3. **Tests:** Add regression tests in `test/` covering a Codex `custom_tool_call` (`exec` JS sandbox) session on a `t3/*` branch running `quest records route` and `quest iterate <pr>` (including detached checkout and refused-hold cases), verifying it emits the target PR in `pulls`, the right non-`interactive` role, and counts toward `spendStatus` / `v_session_pulls`.

## Related

- [Eliminate Codex 1-second write_stdin polling burn](/quest/m0/codex-write-stdin-polling.md) - shares Codex JS `exec` transcript parsing
- [Deduplicate resumed sessions](/quest/m0/dedup-resumed-sessions.md) - companion spend-cap accuracy fix
