# [M] Bridge standard .claude/rules and ~/.claude/rules paths frontmatter for Codex

## Goal

Codex sessions automatically load standard path-scoped Markdown rules (`paths:` YAML frontmatter) from user-level `~/.claude/rules/*.md` and repo-level `.claude/rules/*.md` (plus `.agents/rules/*.md` mirrors, deduplicated by realpath) via `quest hook`, giving Codex the same progressive-disclosure rules Claude Code loads natively with zero Quest-specific rule format and zero double-injection in Claude Code.

## Plan

Decided 2026-11-29 (maintainer, `/quest-plan`, see the [context-packs epic](/quest/m0/context-packs/README.md)):

- ✅ Use standards: `~/.claude/rules/*.md` and `.claude/rules/*.md` (`paths:` YAML frontmatter, mirrored via `.agents/rules`) bridged to Codex by `quest hook`, plus standard `SKILL.md` for task-triggered personal ops (rejected: Quest-specific `~/.config/quest/context/` format with custom `commands:` frontmatter; no path-scoped rules beyond nested `AGENTS.md`).
- ✅ Keep `quest context --list` and `quest context <pack>` able to inspect and print discovered rules so unhooked harnesses (such as Gemini/Antigravity) and people can read them explicitly.

Implementation guidance:

- Discovery order: user-level (`$CLAUDE_CONFIG_DIR/rules` or `~/.claude/rules`, plus `~/.agents/rules`) and repo-level (`<repo>/.claude/rules`, plus `<repo>/.agents/rules`), walking `*.md` recursively and deduplicating symlinks by resolved realpath so `.agents/rules -> ../.claude/rules` never loads twice.
- Parse standard Claude Code YAML frontmatter (`paths:` array of glob strings; strip frontmatter from injected body). Ignore malformed frontmatter safely or warn cleanly without breaking hook execution.
- Harness behavior:
  - **Claude Code:** skip injecting `.claude/rules/` and `~/.claude/rules/` in `quest hook` because Claude Code loads them natively on Read/Edit (inject `.agents/rules/` only if it does not resolve to `.claude/rules/`).
  - **Codex:** on `SessionStart`, inject unconditional rules (those without `paths:` frontmatter); on `PreToolUse` (`apply_patch`, plus `Read`/path-bearing calls where available), match touched repo-relative (and absolute) paths against `paths:` globs and inject matching rules once per session via `claimSessionPacks`.
- Trust boundary: follow existing `usesQuest(cwd)` scoping; never execute anything from rule files, only match globs and return Markdown as `additionalContext`.
- Add unit tests in `test/hooks.test.ts` covering: YAML `paths:` glob matching, symlink deduplication between `.claude/rules` and `.agents/rules`, no double-injection under Claude Code, Codex injection on `apply_patch` and once-per-session caching/reset on compact, and `quest context --list` output.
