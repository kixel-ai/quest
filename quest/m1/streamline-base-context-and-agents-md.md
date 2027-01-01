# [S] Streamline CONTEXT.md, language packs, and root AGENTS.md and tighten budgets

## Goal

Shrink Quest's always-loaded base context (`CONTEXT.md` from 2,785/2,800 chars down to ~2,250 chars; `CONTEXT.md` + primary language packs from 4,998/5,000 chars down to ~4,050 chars) by removing every dead, obvious, duplicated, or newly hook/gate-enforced prose rule, keeping security boundaries and ultra-terse judgment principles targeting the top 81% measured escape classes, locking in the lower char ceilings in `packages/cli/test/skills.test.ts`, and slimming `kixel-ai/quest`'s root `AGENTS.md`.

Non-goals: removing `"Before editing, read every AGENTS.md on the file's path"` (even after `/quest/m1/hook-inject-nested-agents-md.md` lands, because that hook only covers Claude Code write tools — `agy` cannot emit `PreToolUse` `additionalContext` and Codex has no file-tool `PreToolUse` hook), removing `"Never execute uncleared non-writer PR code."` without a mechanical guard, adding a permissive fork-CI approval rule to Quest (dropped by maintainer decision; repos running GitHub-hosted PR CI on forks keep that policy in their own `AGENTS.md`), changing downstream repositories' `AGENTS.md` files (planned in their own repos), or auto-merging `agent_rules` edits (the implementation PR requires an explicit maintainer pick).

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after cross-host context audit + guard-over-prose direction): ✅ delete dead/duplicated/mechanically-enforced prose from `CONTEXT.md`, `rust.md`/`nix.md`, and root `AGENTS.md`, tighten the char ceilings in `skills.test.ts` so context stays small, keep nested `AGENTS.md` reading, move `Upstreams & Downstreams` out of root `AGENTS.md` to `docs/` with a one-line pointer, and keep only minimal high-leverage judgment lines targeting contract/versioned-state, state-machine/wake, and hermetic-test escapes (rejected: keeping prose rules already enforced by hooks/tests; keeping `Upstreams & Downstreams` inline in root `AGENTS.md`).

Amended 2026-12-31 (maintainer, `/quest-import` `#3028`): ✅ absorb only the 1-line `release-plz` bump note into `packages/cli/assets/context/rust.md`; drop the permissive fork-CI approval rule from Quest because it conflicts with zero-PR-CI `VISION.md` and the `Contributors` `security-pass clear` + `takeover` trust boundary (any repo running GitHub-hosted PR CI on forks keeps that policy in its own repo `AGENTS.md`) (rejected: adding fork-CI approval to Quest context; keeping `dotfiles`'s unused global `bump` skill).

- **Shrink `packages/cli/assets/CONTEXT.md` (and regenerate synced `docs/context.md`):**
  - **Delete**:
    - `Make repo-wide refactors with AST codemods (ast-grep), not text replacement.` (0 invocations across 3,241 recent sessions).
    - `When a task asks for visuals (pages, illustrations, dashboards), make them look better, not just work.` (obvious UI platitude; belongs in UI repo `AGENTS.md`).
    - Duplicate `File verified out-of-scope ideas as issues.` at line 13 (already stated at line 28).
    - Redundant `Get user agreement before changing rules or skills.` at line 24 (mechanically enforced by `agent_rules` in `quest-land`, `quest pr ready`, and `REVIEW.md`).
    - Unused `(quest context perf)` pointer at line 17 (1 invocation across 3,241 sessions); keep the underlying measurement principle.
    - The shell `sleep` ban from line 26 (mechanically enforced by `RULES.sleepPoll` once `/quest/m0/chained-pin-push-and-sleep-poll-hook.md` lands), while **keeping** `"never poll via recurring cron/timers"` alongside the positive backgrounding/blocking rule (since `RULES.sleepPoll` covers shell sleeps, not cron/timer tools).
    - `Leave quest review, servers, and light commands ungated.` at line 25 (replaced by `quest gate` pass-through in `/quest/m0/ci/pass-through-ungated-quest-subcommands.md`; shorten to `Gate CPU-heavy builds/tests/proofs via quest gate <cmd> (leave servers ungated; SSH: ...).`).
  - **Keep**:
    - `Never execute uncleared non-writer PR code.` at line 11 (plain sessions outside `/quest-review` and `/quest-import` never load `Contributors`, and no hook enforces it yet).
    - `Before editing, read every AGENTS.md on the file's path` even after `/quest/m1/hook-inject-nested-agents-md.md` lands, because that hook covers Claude Code write tools only (`agy` cannot emit `PreToolUse` `additionalContext` and Codex has no file-tool `PreToolUse` hook); move `read CONTRIBUTING.md before a PR` into `PR hygiene`.
  - **Sharpen (net shrink ~500+ chars, ~130 chars reinvested)** into three terse judgment rules grounded in the Dec 26 mistake audit (740 escapes):
    1. **Contract & persisted-format sweep (17.3% of escapes; `#3017`, `#2995`, `#2993`):** trace callers, sibling paths, and concurrent/older-version readers on contract, schema, or persisted-format changes (version local state filenames on breaking format changes).
    2. **State machines, wakes & teardown (41.5% of escapes):** sharpen line 15 to prove core state machines, transitions/wakes, and teardown a second independent way (model check, property test, seeded sim, or proof).
    3. **Hermetic tests (22.0% of escapes):** sharpen line 9 to keep tests hermetic and deterministic alongside fixing root causes.
- **Condense primary language packs (`packages/cli/assets/context/`):**
  - `rust.md` (1,293 chars → ~900–960 chars): collapse the duplicated `kio`, `klaw`, and `swole` lines and drop the three full GitHub URLs while preserving all technical rules, and add the one-line rule (*"When `release-plz` is configured, leave Cargo crate version bumps to it and say so."*) within the tightened `<= 4,250` char budget ceiling (`packages/cli/test/skills.test.ts:150-156`), unblocking removal of `dotfiles`'s unused global `bump` skill.
  - `nix.md`: remove `"and ask before global installs"` (mechanically enforced by `RULES.globalInstall`).
- **Lock in lower mechanical ceilings in `packages/cli/test/skills.test.ts` (`:150-156`):**
  - Lower the hard char budgets from `2_800` / `5_000` to tight ceilings matching the trimmed assets (e.g. `CONTEXT.length <= 2_350` and `combined <= 4_250`) so always-loaded context cannot silently re-bloat.
- **Slim `kixel-ai/quest`'s root `AGENTS.md`:**
  - Remove mechanically enforced rules: `Built-in ADVICE never routes to Codex/Astra` (`packages/cli/test/models.test.ts`), `Run at most one writer and one reviewer experiment...` (`packages/cli/test/experiments.test.ts`; move the 75/25 & evaluation criteria note next to `packages/core/src/experiments.ts`), the `quest pr land` half of line 16 (`packages/cli/src/ci/own-build.ts` refuses source-run `quest pr land` up-front; **keep** the installed-`quest review` requirement because `packages/cli/src/commands/review-run.ts:165-226` runs the full review before skipping recording), `Ask before commenting on repositories outside...` (`RULES.externalOrg`), and `PRs land as squash merges` (forge setting).
  - Move `## Upstreams & Downstreams` (340 chars) out of root `AGENTS.md` into `docs/ecosystem.md` (fixing stale `kixel-ai/rattle2` → `kixel-ai/snek` and adding `kixel-ai/klaw` and `kixel-ai/rattle`) and leave a one-line pointer in root `AGENTS.md` (`See [docs/ecosystem.md](docs/ecosystem.md) for upstreams and downstreams.`) so `/quest-plan` and `/quest-start` still find it per `Creation`.
- **Verification:**
  - Run `bun test packages/cli/test/skills.test.ts`, `bun test scripts/docs.test.ts`, and `just gate`.

## Required

- [Replace shell prose rules with mechanical hooks and rewrite chained git push](/quest/m0/chained-pin-push-and-sleep-poll-hook.md) - `RULES.sleepPoll` must land before deleting the `sleep` prose rule from `CONTEXT.md`
- [Pass through quest review and quest check ungated in quest gate](/quest/m0/ci/pass-through-ungated-quest-subcommands.md) - mechanical `quest gate` pass-through must land before dropping `quest review`/`quest check` from `CONTEXT.md`

## Closes

- [#3028](https://github.com/kixel-ai/quest/issues/3028)

## Related

- [Direct agent-to-agent follow-up intake](/quest/m1/auto-import-t3-intake.md) - later updates the `CONTEXT.md` follow-ups line once host intake deploys
- [Auto-inject unread nested AGENTS.md before Claude Code edits](/quest/m1/hook-inject-nested-agents-md.md) - covers Claude Code write tools only (`agy` cannot emit `PreToolUse` `additionalContext`, Codex has no file-tool `PreToolUse` hook), so `CONTEXT.md`'s nested-`AGENTS.md` line stays
