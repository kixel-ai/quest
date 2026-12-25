# [M] Stabilize quest review prompt-cache prefixes across PRs and turns

## Goal

Stop `quest review` from busting Anthropic and OpenAI prompt caches on every PR commit and every `/code-review` Turn-2 schema report so shared `REVIEW.md`, repository instructions, and Turn-1 review context hit prompt caches instead of paying full cache-write or uncached-input rates on every round.

Non-goals: changing review model ladders, seat counts, sandbox confinement guarantees (verified via `just review-sandbox`), or trimming prose length (handled in [cut-shipped-agent-prose.md](/quest/m1/cut-shipped-agent-prose.md)).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after 30-day ClickHouse teardown and local transcript inspection showed 57–63% of review API cost is cache-write/uncached-input, root turns hit only `6,655` static tool tokens before missing on `15K–30K` tokens of instructions/`REVIEW.md`, and Turn-2 `--resume --json-schema` missed cache on 5/5 inspected `/code-review` root transcripts): ✅ stabilize the review system/user prompt prefix, per-repo readable/tmp paths, and `/code-review` Turn-2 formatting.

Implementation:

- **Remove moving commit SHAs from static prefixes (`packages/cli/src/review/instructions.ts`, `packages/cli/src/review/prompt.ts`)**:
  - In `instructionsPrompt()` (`packages/cli/src/review/instructions.ts:74-84`), stop interpolating `${sha}` into line 1 of `--append-system-prompt-file` / `developer_instructions` (write static `"read from the base branch's tip"` so `instructions-${digest}.txt` stays byte-identical across commits to `main` whenever `AGENTS.md`/`CLAUDE.md` are unchanged).
  - In `rulesParts()` (`packages/cli/src/review/prompt.ts:210-224`), stop interpolating `${rules.sha}` into the `REVIEW.md` header. Place `base.sha` only in the dynamic per-PR suffix if needed.
- **Strictly order static prefix before per-PR dynamic suffix (`packages/cli/src/review/instructions.ts`, `packages/cli/src/review/prompt.ts`, `packages/cli/src/review/seats.ts`)**:
  - Move universal static review rules (`packages/cli/assets/REVIEW.md`), base repository `REVIEW.md`, and static rubric constants (`SCALE`, `SEVERITY`, `DECISIONS`, `GATES`, `DEPENDENTS`) into the system/developer instructions ahead of subdirectory `AGENTS.md` files (or keep universal + root `AGENTS.md` + `REVIEW.md` as the stable prefix, and move subdirectory `AGENTS.md` into the user prompt when changed paths enter subdirectories).
  - Reorder `reviewPrompt()` and `laterPrompt()` (`packages/cli/src/review/prompt.ts:248-345`) so static framing comes first and per-PR dynamic blocks (`The branch is now at ${head}`, `scope(change)`, `reading(diff)`, `quest`, `earlier`, `responses`, `past`, `own`, `noted`, `decided`, `writers`, `contributor`) come strictly after.
- **Keep Claude sandbox/readable flags stable per checkout (`packages/cli/src/review/harnesses/claude.ts`, `packages/cli/src/review/seats.ts`, `packages/cli/src/review/claude-sandbox.ts`)**:
  - Stop embedding per-branch diff directory hashes into `--add-dir` and `CLAUDE_CODE_TMPDIR` when they alter Claude Code's system-prompt environment block across PRs in the same checkout; keep per-run isolation under a stable checkout-scoped readable parent (while preserving `denyRead` on `.git/quest` state outside the run's diff dir so one reviewer still cannot read another's findings).
  - Verify all confinement invariants with `just review-sandbox`.
- **Preserve Turn-1 cache on `/code-review` Turn-2 (`packages/cli/src/review/harnesses/claude.ts`, `packages/cli/src/review/prompt.ts`, `packages/cli/src/review/round.ts`)**:
  - Drop `--json-schema` from `claude.resume` (`packages/cli/src/review/harnesses/claude.ts:94-98`) so Turn 2 keeps identical tools and flags to Turn 1 instead of injecting `StructuredOutput` and invalidating Turn 1's cache.
  - Have `reportPrompt()` (`packages/cli/src/review/prompt.ts:268-274`) include the exact JSON schema and request a single JSON object (or fenced JSON block) parsed by `verdict()`, relying on the existing 1-turn `repairPrompt()` fallback (`packages/cli/src/review/round.ts:108-127`) if formatting fails. Keep `--json-schema` on single-turn `claude.ask`.
- **Tests**: add unit tests in `packages/cli/test/` asserting (a) `instructionsPrompt` and static review prompt prefixes are byte-identical across different `base.sha`/`head`/`mergeBase` values when instructions and `REVIEW.md` are unchanged, (b) dynamic per-PR fields appear strictly after all static rule blocks, (c) `claude.resume` passes identical tool/flag prefixes to `claude.review` and parses JSON replies cleanly with `repairPrompt` fallback, and run `just review-sandbox` on Claude and Codex.

## Related

- [Cut shipped agent prose by about two thirds and encode its rules in the CLI](/quest/m1/cut-shipped-agent-prose.md) - trims `REVIEW.md` length loaded in this prefix
- [Split quest review subcommands, fix exit codes, and decouple engine from recorder](/quest/m1/cli-redesign/review-subcommands-and-engine-split.md) - refactors `review.ts` and `report.ts`
