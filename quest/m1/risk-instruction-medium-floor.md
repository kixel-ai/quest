# [S] Enforce a built-in medium review floor for agent-instruction changes

## Goal

Any add, edit, rename, or deletion touching core agent-instruction files (`**/AGENTS.md`, `**/CLAUDE.md`, `**/REVIEW.md`, `**/SKILL.md`, and `.claude/`/`.agents/` `rules`, `repo-rules`, `skills`, `agents`, and `commands`) is automatically floored at `medium` risk and excluded from `## Low` auto-landing (`NEVER_LOW`), while preserving `high` whenever `RISK.md`, `ALWAYS_HIGH`, or the classifier calls for it.

Non-goals: adding a new `## Medium` section to `RISK.md`, or elevating ordinary documentation Markdown files to `medium`.

## Plan

`assets/audits/instructions.md` already instructs repositories to rate agent-instruction changes at least `medium`, yet `packages/core/src/core/risk.ts` and `packages/cli/src/review.ts` enforce a built-in `medium` floor only for `quest/` additions (`addsPlans`). As a result, an `AGENTS.md`-only PR (such as [kixel-ai/token-max#383](https://github.com/kixel-ai/token-max/pull/383)) can classify as `low`, and any repository with `**/*.md` under `## Low` can treat instruction edits as auto-landable.

Decided 2026-12-06 (maintainer, `/quest-import` of [kixel-ai/quest#1473](https://github.com/kixel-ai/quest/issues/1473)): ✅ enforce a built-in medium floor and `NEVER_LOW` for core agent-instruction paths without adding a `## Medium` section to `RISK.md` (rejected: also adding a declarative `## Medium` path section to `RISK.md`).

- Define the built-in instruction path rules in `packages/core/src/core/risk.ts` beside `addsPlans` using the existing risk path matcher covering `**/AGENTS.md`, `**/CLAUDE.md`, `**/REVIEW.md`, `**/SKILL.md`, and `.claude/{rules,repo-rules,skills,agents,commands}/**` / `.agents/{rules,repo-rules,skills,agents,commands}/**` (matching `packages/cli/src/context.ts`'s prompting surfaces, excluding ordinary docs like `README.md`/`CONTRIBUTING.md`), and update every caller that applies the built-in floor (including `packages/cli/src/review.ts`, plus `packages/web/src/forge.ts` and `packages/web/src/repository.ts` if `packages/web` is still present when this lands).
- Trigger the `medium` floor on **any** touch (add, modify, delete, or either side of a rename) because deleting or weakening an instruction file carries the same risk as adding one; keep `quest/`'s existing additions-only rule (`addsPlans`) unchanged.
- Add the same instruction paths to `NEVER_LOW` in `risk.ts` so broad `**/*.md` `## Low` rules cannot auto-land instruction changes, and include the new built-in rule in `review.ts`'s classification `defaults` cache key so cached `low` classifications invalidate cleanly.
- Pass the instruction-floor reason through `floorSchema("medium")`, `floored(...)`, and `classifyPrompt()` while always taking the maximum of all path floors (`ALWAYS_HIGH`, `RISK.md ## High`, built-in medium floors) and the classifier's tier.
- Tests: cover an `AGENTS.md`-only edit (like `token-max#383`), a deletion, a rename into and out of a protected instruction path, overlap with `## High` / `ALWAYS_HIGH` (stays `high`), a repo with `**/*.md` under `## Low` (blocked by `NEVER_LOW`), `quest/` deletion still allowed as `low`, and an ordinary `docs/*.md` change staying `low`.

## Closes

- [#1473](https://github.com/kixel-ai/quest/issues/1473)
