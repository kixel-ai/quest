# Lazy context packs and standards-based rules bridge

## Goal

Make `quest` the cross-repo engine for lazy-loaded engineering best practices and standards-based path-scoped rules: inject packs on file reads as well as edits, expand built-in `rust` and `ts` packs plus add a `nix` pack and strengthen the deletion/simplification bias in `assets/CONTEXT.md`, and bridge standard `.claude/rules/*.md` and `~/.claude/rules/*.md` (`paths:` YAML frontmatter) for Codex without inventing a Quest-specific rule format or leaking personal/MoQ-specific rules into public `quest`.

## Plan

Decided 2026-11-29 (maintainer, `/quest-plan`):

- ✅ Confirm full goal: `quest` pack engine + cross-repo slimming across all Quest repos (rejected: narrow to `quest` only; narrow to repo cleanup only; drop).
- ✅ Use standards: `~/.claude/rules/*.md` + `.claude/rules/*.md` (`paths:` YAML frontmatter, mirrored via `.agents/rules`) bridged to Codex by `quest hook`, plus standard `SKILL.md` for personal ops (rejected: Quest-specific `~/.config/quest/context/` format with custom `commands:` frontmatter; no custom path rules beyond nested `AGENTS.md`).
- ✅ Expand built-in `rust` and `ts` packs, add a `nix` pack, and strengthen the deletion/simplification bias in `assets/CONTEXT.md` (rejected: expand `rust` and `ts` only; also add a built-in `cloudflare` pack, which belongs in user-level rules instead of public `quest`). Note: keep the 1-line subagent reporting rule in `assets/CONTEXT.md` rather than moving it to `SubagentStart`-only, because `quest agent` workers (`claude -p` and `codex exec`) start via `SessionStart` and never fire `SubagentStart`.
- ✅ Inject lazy packs on `Read` as well as edits (`Write|Edit|MultiEdit|apply_patch`), keeping CLI `quest context <pack>` as the fallback for unhooked harnesses such as Gemini/Antigravity (rejected: add Gemini/Antigravity hook setup now; keep edit-only injection).
- ✅ Rollout shape: dedicated slimming quests in `kixel-ai/quest`, `host configuration`, `moq-dev/moq`, and `a private deployment repository`, plus one cross-repo sweep quest in `host configuration` for the other 13 Quest repos (rejected: 17 separate quest-plan PRs now; deferring the other 13 repos to their existing `audit-instructions` quests).

Follow-up work in downstream repositories tracks slimming once this epic lands on `main`, the host/harness `quest` binary is updated, and hook setup (`quest setup`) is refreshed where needed so Codex and Claude sessions actually run the replacement hooks before inline rules are deleted:

- `host configuration`: slim global `.claude/CLAUDE.md` into standard skills and `~/.claude/rules/`, then sweep the remaining 13 Quest repos.
- `moq-dev/moq`: slim root `AGENTS.md`, move `# Cross-Package Sync` to `.claude/rules/cross-package-sync.md` (with no unhooked `API.md`), and preserve the cross-package review check in `REVIEW.md` so `quest review` (which reads base `AGENTS.md`/`CLAUDE.md`/`REVIEW.md`) still enforces it.
- `a private deployment repository`: slim `REVIEW.md` to extend `quest context review` and deduplicate `AGENTS.md`.

## Related

- [Audit agent instructions](/quest/m1/audit-instructions.md) - broader recurring audit of `assets/`, skills, and hooks after `m0`
