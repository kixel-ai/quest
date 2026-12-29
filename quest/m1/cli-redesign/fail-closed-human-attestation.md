# [M] Default quest pr land to auto-land and require QUEST_USER_ASKED=1 for human-only CLI overrides

## Goal

Flip `quest pr land <pr> <sha>` to enforce automatic-landing gates by default (replacing `--auto` with an explicit `--pick` flag for human picks), enforce `QUEST_USER_ASKED=1` inside agent sessions directly in the CLI for all human-only override commands, and close matching `quest hook` bypasses (`quest review accept --user-asked`, `quest pr decide --by maintainer` / `--settle-afk`, `quest pr hold --interrupt-queue`, `Maintainer decision:` comments, `gh pr merge`, and `tool_call` delegation wrappers).

Non-goals: changing merge-queue policies in `quest-land`, adding a `quest next --apply` step (evaluated separately in [zero-llm-coordinator-step.md](/docs/spikes/zero-llm-coordinator-step.md)), or requiring `QUEST_USER_ASKED=1` when a human runs commands directly in a shell outside an agent session.

## Plan

Decided 2026-12-28 (afk, `/quest-afk`):

- ✅ **Flip `quest pr land` default to safe auto-land and drop `--auto` in favor of `--pick` (breaking CLI change).** Today `quest pr land <pr> <sha>` defaults to a manual human pick (`auto = false` in `packages/cli/src/commands/pr/land.ts` and `packages/cli/src/pr/hold.ts:505`), which silently bypasses `awaiting_pick`, `decisions_pending`, `ask_first`, `breaking`, and `agent_rules`, posts `Maintainer decision: land <sha>`, strips `quest:awaiting-pick`, and writes `MANUAL_PICK`. Live replay in [zero-llm-coordinator-step.md](/docs/spikes/zero-llm-coordinator-step.md) measured 168 coordinator calls omitting `--auto` and `QUEST_USER_ASKED=1`. Per `AGENTS.md` pre-production rules and `CONTEXT.md` ("default to the safe common path"), remove `--auto`, default both the CLI and internal `LandRequest.auto` to `true`, and require `--pick` for a human pick (rejected: keeping `--auto` as a deprecated alias, which leaves two spellings and lets callers keep guessing which is safe; keeping manual pick as the default and relying only on hooks).
- ✅ **Enforce `QUEST_USER_ASKED=1` inside the CLI whenever an agent session invokes a human-only override, without burdening human terminals.** Add a shared `requireUserAsked(env, action)` check using `envSessions(env).length > 0` (`packages/cli/src/sys/session.ts` — pure env check, zero subprocesses, uniform across Linux/macOS/Windows). Apply it to `quest pr land --pick`, `quest pr land --direct`, `quest review accept --user-asked`, `quest pr decide --by maintainer` (covering mutating `--settle-afk`), `quest pr comment` when the comment body opens with `Maintainer decision:` (closing the unhooked bypass where an agent posts `Maintainer decision: land <sha>` or `takeover` and then runs plain `quest pr land` or `quest takeover`), and `quest pr hold --interrupt-queue`. Keep `--allow-unreviewed` unconditionally requiring `QUEST_USER_ASKED=1` even outside agent sessions (emergency override) and implying manual-land mode (rejected: relying on `quest hook` alone, which can be uninstalled, untrusted in Codex, or bypassed via subshells; requiring `QUEST_USER_ASKED=1` in plain human terminals outside agent sessions).
- ✅ **Extend `quest hook` (`packages/cli/src/quest/rules.ts`) to cover every human-only override, all `Maintainer decision:` comments, `gh pr merge`, and `t3-code` `tool_call` delegation wrappers.** Today `rules.ts` leaves `quest review accept --user-asked`, `quest pr decide --by maintainer` / `--settle-afk`, `quest pr hold --interrupt-queue`, `Maintainer decision: takeover` (and other non-`land` `Maintainer decision:` comments), and `gh pr merge` completely unguarded, letting agents forge maintainer approvals that clear `decisions_pending`, `afk_unsure`, `unsettled_choices`, and `quest takeover` gates. Also match `t3-code`'s `tool_call` wrapper (`name === "delegate_task"`) in Claude, Codex, and Antigravity hooks so `max` effort and remote-target checks cannot be bypassed through `tool_call` (rejected: leaving non-`land` `Maintainer decision:` comments or `gh pr merge` unblocked).

Implementation details:

1. **Shared CLI attestation helper (`packages/cli/src/commands/arguments.ts`):**
   - Add `requireUserAsked(env: NodeJS.ProcessEnv, what: string): void`: if `envSessions(env).length > 0 && env.QUEST_USER_ASKED !== "1"`, throw `UsageError` naming `what` and `QUEST_USER_ASKED=1` (PowerShell-aware hint on `win32`).
2. **`quest pr land` default flip (`packages/cli/src/commands/pr/land.ts`, `packages/cli/src/pr/hold.ts`, `packages/land/src/land-gates.ts`):**
   - Remove `--auto` from `registerLand` and add `--pick` ("Record a maintainer's pick of this head, clearing Ask first, breaking-title, agent-rule, and awaiting-pick gates").
   - Default `LandRequest.auto` in `packages/cli/src/pr/hold.ts:505` to `true`; `registerLand` passes `auto: !(options.pick || options.allowUnreviewed)` and records merge mode `"manual"` iff `options.pick || options.allowUnreviewed`, else `"auto_merge"`.
   - Call `requireUserAsked(process.env, "quest pr land --pick")` when `options.pick` is set, and `requireUserAsked(process.env, "quest pr land --direct")` when `options.direct` is set; keep the unconditional `QUEST_USER_ASKED=1` check on `--allow-unreviewed`.
   - Update all refusal messages in `packages/cli/src/pr/hold.ts` and `packages/land/src/land-gates.ts` from "without `--auto`" / "cannot land with `--auto`" to "with `--pick`" / "cannot land automatically".
3. **Human-only CLI gates (`packages/cli/src/commands/review.ts`, `packages/cli/src/commands/pr/decide.ts`, `packages/cli/src/commands/pr/comment.ts`, `packages/cli/src/commands/pr/hold.ts`):**
   - `review.ts`: call `requireUserAsked(process.env, "quest review accept --user-asked")` when `options.userAsked` is true.
   - `pr/decide.ts`: call `requireUserAsked(process.env, "quest pr decide --by maintainer")` when `by === "maintainer"` and the call mutates the PR (exempting read-only `quest pr decide <pr> --settle-afk` with no `--index`, which only lists unsettled `AFK (unsure)` items).
   - `pr/comment.ts`: call `requireUserAsked(process.env, "quest pr comment (Maintainer decision)")` whenever the comment body's first line opens with `Maintainer decision:` (sharing the pattern with `packages/core/src/land-pick.ts` / `packages/github/src/signals.ts`, while leaving `Orchestrator decision:` allowed).
   - `pr/hold.ts`: call `requireUserAsked(process.env, "quest pr hold --interrupt-queue")` when `options.interruptQueue` is true.
4. **Hook parity (`packages/cli/src/quest/rules.ts`, `packages/cli/src/quest/hooks/{agy,claude,codex,dispatch,shared}.ts`):**
   - Update `questLandPick` in `rules.ts` to deny (without `QUEST_USER_ASKED=1`):
     - `quest pr land` with `--pick`, `--direct`, or `--allow-unreviewed` (plain `quest pr land <pr> <sha>` passes),
     - `quest review accept --user-asked`,
     - `quest pr decide` with `--by maintainer` / `--by=maintainer` or `--settle-afk` paired with `--index` (keeping read-only `--settle-afk` without `--index` allowed),
     - `quest pr hold` with `--interrupt-queue`,
     - `quest pr comment` posting any body whose first line opens with `Maintainer decision:` (not only `land <sha>`, keeping `Orchestrator decision:` allowed).
   - Update `ghLandPick` in `rules.ts` to deny (without `QUEST_USER_ASKED=1`) `gh pr merge` and any `gh pr comment` / `gh issue comment` / `gh api` comment whose first line opens with `Maintainer decision:`.
   - In `hooks/{claude,codex,agy,dispatch,shared}.ts`, add `t3-code`'s `tool_call` tool name to each harness's `PreToolUse` matcher (`mcp__t3-code__tool_call`, `mcp__t3_code__tool_call`, and `call_mcp_tool` with `ToolName === "tool_call"`), forwarding `args.arguments` to `delegationDenied` when `args.name === "delegate_task"`.
5. **Docs, shipped skills, and tests:**
   - Update `packages/cli/assets/AGENTS.md`, `packages/cli/assets/skills/{merge,run,afk,back,review,iterate}.md`, `docs/pull-requests/*.md`, and `docs/review.md` to reflect default safe `quest pr land`, `--pick`, and `QUEST_USER_ASKED=1` for human-only overrides. (Touching `packages/cli/assets/` triggers `agent_rules` for a maintainer pick at merge time, as intended.)
   - Update and expand unit tests in `packages/cli/test/{rules,hooks-rules,land,review-accept,decide,hold}.test.ts` and `packages/land/test/` to cover agent-session vs plain-shell behavior, PowerShell attestation, `tool_call` wrapping, and all new denials.
   - Run `just check` and `just test`.

## Related

- [Protect PR governance sections in quest pr edit and validate PR bodies at write time](/quest/m1/cli-redesign/safe-pr-body-edits.md) - closes raw PR body overwrite bypasses of `## Decisions` and `## Waiting`
- [Prevent quest review --size downgrades and unasked --new resets over open findings](/quest/m1/cli-redesign/review-level-and-reset-guards.md) - companion review-gate anti-misuse guards
- [Zero-LLM mechanical coordinator step spike](/docs/spikes/zero-llm-coordinator-step.md) - transcript baseline showing 168 coordinator `quest pr land` calls omitting `--auto`
