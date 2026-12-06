# [S] Load origin-scoped user rules from ~/.agents/repo-rules and inline unconditional rules in quest context

## Goal

Support origin-scoped user rules under `~/.agents/repo-rules/*.md` (`repos:` YAML frontmatter, composable with `paths:`) and inline matching unconditional rules in `quest context` (with no arguments) within the context budget, so user rules stay scoped to matching GitHub origins across mixed `quest` versions and hookless harnesses receive them in a single call.

Non-goals: non-Quest repositories (repositories without `Quests: ` in root `AGENTS.md`) or changing Claude Code's native `~/.claude/rules` loader.

## Plan

Unblocks the planned `m1` repo-scoped agent rules quest in `kixel-ai/dotfiles` ([kixel-ai/dotfiles#641](https://github.com/kixel-ai/dotfiles/pull/641)).

Decided 2026-12-06 (maintainer, `/quest-import`):

- **Goal:** ✅ Support `~/.agents/repo-rules` with `repos:` frontmatter and inline matching unconditional rules in `quest context` (no args) (rejected: drop).
- **Frontmatter strictness:** ✅ Require `repos:` frontmatter on files under `~/.agents/repo-rules` (string or list of strings matching normalized GitHub `origin` as `owner/repo` or `owner/*`, case-insensitive; no match when a checkout has no GitHub `origin`) and report a rule error if `repos:` appears in `~/.claude/rules`, `~/.agents/rules`, `.claude/rules`, or `.agents/rules` (rejected: allowing `repos:` in other rule dirs or leaving misplaced `repos:` silent, which leaks rules globally on older flake-pinned `quest` binaries).
- **`quest context` (no args) inlining:** ✅ Inline all matching unconditional rules across `.claude/rules`, `~/.claude/rules`, `.agents/rules`, `~/.agents/rules`, and `~/.agents/repo-rules` within the existing context budget (naming overflow rules, matching `startContext`), since hookless harnesses do not load `.claude/rules` natively either and Claude Code / Codex load via hooks (rejected: inlining only `~/.agents/repo-rules` and `.agents/rules` while listing `.claude/rules` by name).

Implementation guidance:

- Discovery & parsing (`packages/cli/src/context.ts`):
  - Walk `~/.agents/repo-rules` recursively for `*.md` alongside the existing rule directories (non-native, user-level, deduplicated by resolved path).
  - Reuse `readRemote` / `remoteRepository` from `packages/cli/src/github.ts` to read the checkout's GitHub `origin`; compose `repos:` with `paths:` so both must match when `paths:` is non-empty.
  - Report missing or malformed `repos:` under `~/.agents/repo-rules`, and any `repos:` key outside `~/.agents/repo-rules`, as a rule error (matching `paths:` error handling).
- CLI & hooks (`packages/cli/src/main.ts`, `packages/cli/src/hooks.ts`, `README.md`):
  - Show `repos:` scopes in `quest context --list` alongside `paths:` / `always`.
  - Reuse `startContext`'s budget/overflow logic when `quest context` runs with no arguments so matching unconditional rule bodies are inlined (and malformed/overflow rules are reported consistently).
  - Keep `quest context --help` and `README.md` in sync.
- Tests: unit/CLI tests covering `repos:` exact (`owner/repo`), org wildcard (`owner/*`), case-insensitivity, missing GitHub `origin`, `repos:` + `paths:` composition, missing/malformed `repos:` under `~/.agents/repo-rules`, forbidden `repos:` in `~/.claude/rules`, `~/.agents/rules`, `.claude/rules`, `.agents/rules`, `quest context --list`, hook injection (`SessionStart` and `PreToolUse`), and `quest context` (no args) inlining + budget overflow.

## Closes

- [#1443](https://github.com/kixel-ai/quest/issues/1443)
