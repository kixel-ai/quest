# [M] Bridge standard .claude/rules and ~/.claude/rules paths frontmatter for Codex

## Goal

Codex sessions automatically load standard path-scoped Markdown rules (`paths:` YAML frontmatter) from user-level `~/.claude/rules/*.md` and repo-level `.claude/rules/*.md` (plus `.agents/rules/*.md` mirrors, deduplicated by realpath and confined inside the checkout for repo rules) via `quest hook`, giving Codex the same progressive-disclosure rules Claude Code loads natively with zero Quest-specific rule format, zero double-injection in Claude Code, and bounded `SessionStart` context size.

## Plan

Decided 2026-11-29 (maintainer, `/quest-plan`, see the [context-packs epic](/quest/m0/context-packs/README.md)):

- ✅ Use standards: `~/.claude/rules/*.md` and `.claude/rules/*.md` (`paths:` YAML frontmatter, mirrored via `.agents/rules`) bridged to Codex by `quest hook`, plus standard `SKILL.md` for task-triggered personal ops (rejected: Quest-specific `~/.config/quest/context/` format with custom `commands:` frontmatter; no path-scoped rules beyond nested `AGENTS.md`).
- ✅ Keep `quest context --list` and `quest context <pack>` able to inspect and print discovered rules so unhooked harnesses (such as Gemini/Antigravity) and people can read them explicitly.

Implementation guidance:

- Discovery order: user-level (`$CLAUDE_CONFIG_DIR/rules` or `~/.claude/rules`, plus `~/.agents/rules`) and repo-level (`<repo>/.claude/rules`, plus `<repo>/.agents/rules`), walking `*.md` recursively and deduplicating symlinks by resolved realpath so `.agents/rules -> ../.claude/rules` never loads twice.
- **Checkout confinement (security):** every discovered repository rule directory and file must resolve (`realpath`) inside the repository root before traversing or reading it, preventing a repo-controlled symlink from leaking private files outside the checkout into `additionalContext` while still allowing the in-tree `.agents/rules -> ../.claude/rules` symlink.
- **Session tracking namespace:** namespace discovered rule keys in `claimSessionPacks` (for example `rule:<realpath>`) separately from built-in pack names so a file like `~/.claude/rules/rust.md` never collides with or suppresses the built-in `rust` pack (or a repo rule of the same basename). Document how `quest context <name>` resolves a name shared by a built-in pack and a discovered rule (print the built-in pack plus matching user/repo rules in precedence order, or support explicit `rule:<name>`).
- Parse standard Claude Code YAML frontmatter (`paths:` array of glob strings; strip frontmatter from injected body). Handle malformed frontmatter safely without breaking hook execution.
- Harness behavior:
  - **Claude Code:** skip injecting `.claude/rules/` and `~/.claude/rules/` in `quest hook` because Claude Code loads them natively on Read/Edit (inject `.agents/rules/` only if its realpath does not resolve inside `.claude/rules/`).
  - **Codex:** on `SessionStart`, budget the entire `additionalContext` payload (`CONTEXT.md`, any stub diagnostic note, unconditional rule bodies without `paths:` frontmatter, and any omission notice) within `CONTEXT_LIMIT` (10,000 chars): keep `CONTEXT.md` and diagnostics intact, reserve space for the omission notice, and when unconditional rules do not fit, append a compact list of omitted rule paths/names (falling back to a short `quest context --list` pointer if even the names cannot fit) instead of spilling past Codex's truncation limit. On `PreToolUse` (`apply_patch`, plus path-bearing calls where available), match touched repo-relative (and absolute) paths against `paths:` globs and inject matching rules once per session via `claimSessionPacks`.
- Trust boundary: follow existing `usesQuest(cwd)` scoping; never execute anything from rule files, only match globs and return Markdown as `additionalContext`.
- Add unit tests in `test/hooks.test.ts` covering: YAML `paths:` glob matching, symlink deduplication between `.claude/rules` and `.agents/rules`, rejection of repo symlinks resolving outside the checkout, `rule:<realpath>` namespace isolation from built-in packs, Codex `SessionStart` `CONTEXT_LIMIT` overflow handling, no double-injection under Claude Code, Codex injection on `apply_patch` with once-per-session caching and reset on compact, and `quest context --list` output.
