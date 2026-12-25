# Add `quest advise` and trial writer advisors

Status: Superseded

Superseded by:

- [Retire the review courtroom, `quest advise`, and the Neon reviewer](2026-12-24-retire-review-courtroom.md)

Supersedes:

- [Ship one fixed model ladder per quest size](2026-11-22-fixed-model-ladder.md)

## Record

Amended 2026-11-26 (maintainer, `/quest-plan`): ✅ Routine writes stay on Claude
and routine reviews stay on Codex+Claude, while read-only `quest advise`
runs (`gemini-4-neon` via `agy` → `gpt-6.2-astra` via
`codex` → `claude-fable-5-2` via `claude`) for stuck agents, and
the routine advisor A/B ([kixel-ai/quest#934](https://github.com/kixel-ai/quest/pull/934)) runs Claude `--advisor` writer
A/B arms across `XS`–`XL` (rejected: `opencode` for Neon; T3-only advisor;
skipping routine `--advisor` arms). Ended 2026-11-29 (maintainer): dropped the
`advisor-2026-11` writer A/B and `quest agent --advisor` (unsupported by T3
`delegate_task` and Claude native subagents, and worse on cost/hand-backs/review
sessions across 169 PRs in six repos), preferring T3 `delegate_task` for
background worktree workers.
