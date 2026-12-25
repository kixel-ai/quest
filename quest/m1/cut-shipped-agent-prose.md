# [L] Cut shipped agent prose by about two thirds and encode its rules in the CLI

## Goal

Agents load about 66% less shipped prose from `packages/cli/assets/` (99,744 B to 33,939 B when [#2454](https://github.com/kixel-ai/quest/pull/2454) was measured), and the workflow rules that prose enforced are CLI commands and tests instead.

Non-goals: restoring anything [#2457](https://github.com/kixel-ai/quest/pull/2457), [#2495](https://github.com/kixel-ai/quest/pull/2495), or [#2496](https://github.com/kixel-ai/quest/pull/2496) removed or changed, and the command renames planned in [cli-redesign](/quest/m1/cli-redesign/README.md).

## Plan

Decided 2026-12-25 (maintainer, `/quest-run`, [on the PR](https://github.com/kixel-ai/quest/pull/2454)): ✅ accept [#2454](https://github.com/kixel-ai/quest/pull/2454) trimmed (`Kept: accept trimmed`). That PR is the implementation; continue it with `/quest-iterate` instead of starting a second one.

Amended 2026-12-25 (maintainer, `/quest-plan`): ✅ fold [#2510](https://github.com/kixel-ai/quest/issues/2510) (retired advisor exception in `CONTEXT.md`) and [#2515](https://github.com/kixel-ai/quest/issues/2515) (stale `QUEST_GATE_STAGE` instructions in `iterate.md`/`review.md` and `hooks.test.ts`) into this quest so [#2454](https://github.com/kixel-ai/quest/pull/2454) lands them cleanly without asset conflicts (rejected: creating a separate `[XS]` `m0` quest that conflicts with `#2454`).

Amended 2026-12-25 (maintainer, `/quest-plan`): ✅ fold one-line `L`/`XL` split guidance into `packages/cli/assets/skills/plan.md` (maintainer preference: default to splitting `[L]`/`[XL]` work into independently landable `[S]`/`[M]` quests unless a spike or dependency proves it atomic, verified alongside item 4's cross-host transcript audit before landing) so [#2454](https://github.com/kixel-ai/quest/pull/2454) lands it without asset conflicts (rejected: retiring `[XL]` or adding `quest check` enforcement; creating a separate quest conflicting with `#2454`).

Accepted scope:

- **Prose**: shorter `CONTEXT.md`, `AGENTS.md`, `REVIEW.md`, packs, and skills, no `docs` or `shell` packs, one `quest hook` for context and packs, and character budgets in `skills.test.ts` replacing its prose assertions, except the one that no shipped text names the retired advisor.
- **Host ranking**: `quest gate admit --rank <file|->`. [#2520](https://github.com/kixel-ai/quest/pull/2520) has since landed `routeCommand` and a host ranker for `quest next --hosts`, so share that ranker (`packages/cli/src/pr/fleet.ts`) and drop the PR's duplicate. Only one command owns `--rank`: if top-level `quest admit` has [landed first](/quest/m1/cli-redesign/subcommand-cleanup-admit-wait-setup-hook.md), add it there instead; otherwise that quest moves it.
- **Handoffs**: `quest iterate --checkpoint <waiting>`, `quest takeover <pr> [token]`, and `quest iterate` disarming GitHub auto-merge. Disarm only after the merge-queue guard from [#2517](https://github.com/kixel-ai/quest/pull/2517) lets the iterate proceed.
- **Review and gate**: trivial-edit detection in `quest next` and `quest review --if-needed`, `quest next --back [--since <iso>]`, `quest gate --tail <lines>`, and the `Size:` line `quest start` stamps.
- **Retired**: the `quest implementer` command.

Required trims before it lands:

1. Merge `main`, keeping what has landed since the PR branched, in particular:
   - [#2457](https://github.com/kixel-ai/quest/pull/2457): the shortened `REVIEW.md` and `prompt.ts` still ask first whether a PR is worth merging, and still let a reviewer block on a failed spike or net-negative change.
   - [#2495](https://github.com/kixel-ai/quest/pull/2495): drop the inferred `QUEST_GATE_STAGE=finish` stage and its `active-holds` lookup, fit `--tail` to the slot-based gate, and remove the stale `QUEST_GATE_STAGE` sentences from `packages/cli/assets/skills/iterate.md:7`, `packages/cli/assets/skills/review.md:6`, and `packages/cli/test/hooks.test.ts:630` ([#2515](https://github.com/kixel-ai/quest/issues/2515)).
   - [#2496](https://github.com/kixel-ai/quest/pull/2496): drop the uncleared-contributor guard in `quest advise`, `advise.ts`, `skills/advice.md`, every advisor, review-lock, `next decide`/`next revise`, and `QUEST_AFK_UNLOCK` rule in the shipped assets and `docs/`, and the retired `", unless the running skill hands it to the advisor"` exception from `packages/cli/assets/CONTEXT.md:36` and `docs/context.md:36` ([#2510](https://github.com/kixel-ai/quest/issues/2510)). The maintainer settles PR decisions.
   - [#2513](https://github.com/kixel-ai/quest/pull/2513): keep the `Rotation` guide section, which hook messages name, and the `quest loop` steps, in short form.
   - [#2486](https://github.com/kixel-ai/quest/pull/2486): `quest takeover` writes the `Supersedes: #<original>` line that closes the original once its replacement lands.
2. Fix `packages/cli/src/review/trivial.ts`, which skips review for edits that change behavior:
   - An empty `git diff -w` counts as formatting, so `"a b"` to `"ab"` passes. Whitespace changes inside tokens or literals need a review.
   - Any `//` or `#` line counts as a comment, so adding `// @ts-ignore` passes. Directives that tools read (such as `@ts-ignore`, `biome-ignore`, `# type: ignore`) need a review.
   - Test both, and treat anything the classifier cannot prove inert as needing review.
3. Restore these four general rules, in short form, to the shipped assets. Leaving one out takes a `Maintainer:` entry in the PR's `## Decisions`:
   - Get user agreement before changing rules or skills.
   - Read every `AGENTS.md` on a file's path before editing it.
   - Make repo-wide refactors with AST codemods, not text replacement.
   - Keep lasting project facts in the repository, not agent memory.
4. Root `AGENTS.md` requires a cross-host transcript audit before rule or skill changes, and the PR records none. Run it over the removed rules, restore any that transcripts show agents still need, and put the result in the PR's `## Validation`. Keep that requirement in `AGENTS.md`.

Re-measure the size cut after the trims and update the PR body. The 66% is a result, not a gate.

## Waiting

- kixel-ai/quest: https://github.com/kixel-ai/quest/pull/2454 merges and deletes this quest

## Closes

- [#2510](https://github.com/kixel-ai/quest/issues/2510)
- [#2515](https://github.com/kixel-ai/quest/issues/2515)

## Related

- [Promote quest admit and split wait and setup](/quest/m1/cli-redesign/subcommand-cleanup-admit-wait-setup-hook.md) - moves `--rank` to `quest admit` and derives `GATE_VALUES`, which `--tail` joins
- [Consolidate PR lifecycle under quest pr](/quest/m1/cli-redesign/pr-lifecycle-and-session-holds.md) - renames `quest iterate`, which gains `--checkpoint`
- [Delete implementer.ts](/quest/m1/slim-quest/drop-dead-outranking-and-legacy-review-parsers.md) - deletes the `implementer.ts` helpers left after the command goes
