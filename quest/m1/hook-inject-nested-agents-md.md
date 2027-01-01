# [M] Auto-inject unread nested AGENTS.md before Claude Code edits

## Goal

Automatically inject unread nested `AGENTS.md` files (strictly below the repository root, ordered top-down from root-child to target parent) via `additionalContext` on Claude Code `PreToolUse` for the write tools `Edit`, `Write`, `MultiEdit`, and `NotebookEdit` targeting a canonical path inside a Quest checkout, tracked per `(harness, agent_id || session_id)` with locked state reset on `clear`/`compact` and bounded size/depth.

Non-goals: hooking `Read` (it stays out of `CLAUDE_HOOKS`, so reads never spawn `quest hook`), modifying `CODEX_HOOKS` (Codex has no file-tool `PreToolUse` hook and changing its matcher invalidates `/hooks` trust hashes), modifying `AGY_HOOKS` (Antigravity `PreToolUse` cannot emit `additionalContext`), removing `CONTEXT.md`'s nested-`AGENTS.md` prose reminder (still required for Codex and Antigravity), or injecting root `AGENTS.md`.

## Plan

Decided 2026-12-31 ([maintainer, `/quest-import` `#3025`](https://github.com/kixel-ai/quest/pull/3035#issuecomment-8270976658)): ✅ supersede `#1828` (`94fdb7b15`) for write tools only (`Edit|Write|MultiEdit|NotebookEdit`) on Claude Code, so unread nested `AGENTS.md` files are injected on the first edit in a subtree without spawning `quest hook` on every `Read` (rejected: also matching `Read`, which makes up most file-tool calls and would spawn a hook on each; the prose-only reminder `#1828` relied on, which measured a 30–70% nested `AGENTS.md` miss rate across ~185 sessions in 7d). This matches `CONTEXT.md`'s rule, *"Before editing, read every `AGENTS.md` on the file's path"*.

- **Keep the rest of `#1828` (`94fdb7b15`):**
  - `#1828` removed all `Read`/`Write`/`Edit`/`MultiEdit`/`apply_patch` `PreToolUse` hook spawns and per-session seen-state tracking. Only the four write tools come back; `Read` and `apply_patch` stay unhooked. Each edit then costs one `quest hook` process, kept cheap by running no `git` subprocess, exiting early outside Quest checkouts, and reading one small per-session state file.
  - Update the pinned test in `packages/cli/test/hooks-rules.test.ts:548` (`"PreToolUse adds no context to reads and edits an older setup still sends it"`): `Read` and `apply_patch` still add no context even when an older setup sends them, and so do write tools outside Quest checkouts or with only root or already-seen `AGENTS.md` files on the path, while the first write under an unread nested `AGENTS.md` injects it.
- **Extend `CLAUDE_HOOKS` `PreToolUse` matcher (`packages/cli/src/quest/hooks/claude.ts:31`):**
  - Add `Edit|Write|MultiEdit|NotebookEdit`, never `Read`.
  - Leave `CODEX_HOOKS` (`packages/cli/src/quest/hooks/codex.ts:28-32`) and `AGY_HOOKS` (`packages/cli/src/quest/hooks/agy.ts:25-29`) unchanged.
  - Note in hook docs/release notes that existing hosts must re-run `quest setup` to pick up the updated Claude Code matcher.
- **Resolve checkout root and target containment with zero `git` spawns on the hot path:**
  - Use `questRoot(value.cwd)` (`packages/cli/src/quest/rules.ts:105-110`) to fast-exit outside Quest checkouts.
  - Canonicalize both root and target paths with `realpathSync` containment checks mirroring `readVision` (`packages/cli/src/quest/skills.ts:163-179`) to reject symlink or traversal escapes outside `realRoot`. A `Write` may create the target and its parent directories, so canonicalize the nearest existing ancestor.
- **Discover unread nested `AGENTS.md` top-down:**
  - Walk directory ancestors strictly below `realRoot` from root-child down to the target's parent directory, excluding root `AGENTS.md`, and collect unread `AGENTS.md` files in top-down order.
  - When the edit directly targets a nested `AGENTS.md`, still inject the unread ancestors strictly above it (excluding root), but not the file being edited; mark it seen.
  - With `Read` unhooked, a file the agent already read itself is injected once more on its first edit there. Accept that bounded repeat instead of tracking reads.
- **Persist per-session seen paths with locked state and lifecycle resets:**
  - Store seen canonical relative paths per `(harness, agent_id || session_id)` under `$XDG_STATE_HOME/quest/` using `lockedSync`/`saveText` and a daily sweep mirroring `packages/cli/src/review/routing.ts:53-150,253-270`.
  - On `SessionStart` (`packages/cli/src/quest/hooks/dispatch.ts:54-95`), reset the session's seen set when `source === "clear" || source === "compact"` and preserve it when `source === "resume"`.
- **Bound depth and byte budget, emit visible warnings, and merge cleanly:**
  - Bound directory traversal depth and total injected byte budget well under `CONTEXT_LIMIT` (`10_000` in `packages/cli/src/quest/hooks/shared.ts:21`).
  - Emit a visible warning in `additionalContext` when a nested `AGENTS.md` is unreadable, oversized, or escapes `realRoot`.
  - Never mutate `tool_input`, and merge cleanly with `RUNAWAY_ROTATION_NOTICE` in `respond()` (`packages/cli/src/quest/hooks/dispatch.ts:121-126`) so neither notice overwrites the other.
  - Keep `CONTEXT.md`'s nested-`AGENTS.md` prose line (required for Codex and Antigravity).
- **Verification:**
  - Add unit and hook tests covering first `Edit`/`Write`/`MultiEdit`/`NotebookEdit`, a `Write` into a new directory, multiple nested `AGENTS.md` ordered top-down, duplicate suppression on subsequent calls, a direct edit of a nested `AGENTS.md` injecting only its unread ancestors, `Read` absent from the matcher and adding no context, symlink/traversal escape rejection, oversized/unreadable warnings, concurrent hook calls, `SessionStart` `clear`/`compact` reset vs. `resume` preservation, non-Quest repo fast exit, untouched `tool_input`, and merging with `RUNAWAY_ROTATION_NOTICE`.
  - Run `just gate`.

## Closes

- [#3025](https://github.com/kixel-ai/quest/issues/3025)

## Related

- [Streamline CONTEXT.md, language packs, and root AGENTS.md and tighten budgets](/quest/m1/streamline-base-context-and-agents-md.md) - retains `CONTEXT.md`'s nested-`AGENTS.md` reminder because this hook covers Claude Code write tools only
