# [M] Replace PR-body regex scrapers with a typed codec and atomic quest pr mutators

## Goal

Consolidate all PR-body Markdown parsing and editing into one typed `@kixel-ai/quest-core` codec and expose atomic `quest pr decide` and `quest pr caused-by` mutators, eliminating read-modify-write body corruption, backtick-wrapped `AFK (unsure)` bypasses, and malformed `## Caused by` rejections late in landing.

Non-goals: changing quest document format under `quest/` or renaming existing PR lifecycle verbs (handled in [pr-lifecycle-and-session-holds.md](/quest/m1/cli-redesign/pr-lifecycle-and-session-holds.md)).

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan`): ✅ introduce one canonical `@kixel-ai/quest-core/pr-body` codec plus atomic `quest pr decide` and `quest pr caused-by` mutators under `quest pr` (rejected: leaving 8 independent PR-body regex scrapers across `core`, `github`, `cli`, and `land` and forcing agents to hand-edit full PR bodies via `quest pr view` + `quest pr edit`).

Implementation:

- **Canonical PR-body codec (`packages/core/src/pr-body.ts`)**:
  - Parse and patch every structured PR section (`## Waiting`, `## Decisions`, `## Caused by`, `## Models`, `## Review`, `## Validation`) from one AST-backed module (ignoring headings and items inside code fences).
  - Unify `## Decisions` actor matching across `AFK (unsure)`, `AFK`, `Maintainer`, `Advisor`, `Agent`, and `Triage` with consistent emphasis/backtick stripping, fixing the bypass where `packages/core/src/decisions.ts:181` misses backtick-wrapped `` `AFK (unsure):` `` while `packages/cli/src/pr/next.ts:247,255` matches backticks.
  - Delete duplicate fence-ignoring `## Models` regexes in `packages/core/src/review.ts:72-83` and `packages/cli/src/telemetry/models-record.ts:6-15`, legacy `parseReview`/`parseCounts` regexes in `packages/cli/src/review/record.ts:135-210`, and ad-hoc section/prose scrapers in `packages/cli/src/pr/next.ts:245-259`, `packages/core/src/decisions.ts:181-185`, and `packages/cli/src/pr/retire.ts:14-19`.
  - Provide `patchPrBody(markdown, ops)` that edits only targeted sections while preserving all other prose byte-for-byte.
- **Atomic CLI mutators (`packages/cli/src/commands/pr.ts`, `packages/cli/src/pr/writes.ts`)**:
  - Add `quest pr decide <pr> --by maintainer|advisor|afk|afk-unsure|agent|triage --text <text> [--verdict <keep|revise|accept|drop|split|redesign|continue>] [--comment]` and `--settle-afk --index <n> --by maintainer` (replaces `AFK (unsure):` in place for `/quest-back` and optionally posts the corresponding `Maintainer decision:` / `Advisor decision:` comment in one command).
  - Add `quest pr caused-by <pr> <owner/repo#N> --found <finder> [--reviewer <name>] --severity <low|medium|high> --why <text> [--replaces <url>] [--incident <id>]` validating every enum at CLI parse time so malformed `## Caused by` lines are unrepresentable.
  - Read the live PR body right before patching so stale context never clobbers concurrent edits.
- **Skills, docs & tests**: update `packages/cli/assets/AGENTS.md`, `packages/cli/assets/skills/back.md`, `packages/cli/assets/skills/afk.md`, `packages/cli/assets/skills/iterate.md`, and `docs/pull-requests.md`; add unit tests in `packages/core/test/` (including backtick `AFK (unsure)`, fenced `## Models`, and round-trip preservation) and `packages/cli/test/`.

## Related

- [Consolidate PR lifecycle under quest pr with session-bound holds](/quest/m1/cli-redesign/pr-lifecycle-and-session-holds.md) - sibling PR CLI consolidation
- [Unify PR landability evaluation into one pure policy in core](/quest/m1/cli-redesign/pr-policy-evaluator.md) - consumes parsed PR body facts
