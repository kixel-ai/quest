# [M] Route follow-ups and cross-repo work to GitHub issues

## Goal

Stop agents from creating follow-up quests during PR work or planning quests into sibling repositories: prioritize fixing bugs and cleanups in the current PR, route genuinely out-of-scope or cross-repo work to GitHub issues as a triage inbox for `/quest-import`, and remove in-PR follow-up quest pick prompts and end-of-run follow-up planning from shipped rules, skills, and audits.

Non-goals: changing interactive `/quest-plan` or `/quest-import` inside the current repository; changing `quest land watch`'s flaky-test disabler (`quest/m0/flaky/*.md`); modifying the retiring Cloudflare Worker in `packages/web` (handled by [kixel-ai/quest#1162](https://github.com/kixel-ai/quest/pull/1162)); or adding the CLI refusal and deleting duplicate quest scanning (handled by [Refuse new quest files on quest branches and delete duplicate scanning](/quest/m0/issue-inbox-guard.md)).

## Plan

Decided 2026-12-01 (maintainer, `/quest-plan`), backed by a 14-day audit (2026-11-18 to 2026-12-01 across 4 hosts and 19 repositories: 1,114 of 2,823 added quests came from code PRs, 1,697 of 6,642 decision prompts were follow-ups with 687 of 696 keep-recommended prompts rubber-stamped, 253 quests were later deleted in deletion-only PRs, and [kixel-ai/quest#1099](https://github.com/kixel-ai/quest/pull/1099)'s cross-repo auto-planning collided with [kixel-ai/quest#1162](https://github.com/kixel-ai/quest/pull/1162) across [#1159](https://github.com/kixel-ai/quest/pull/1159), [#1160](https://github.com/kixel-ai/quest/pull/1160), and [#1161](https://github.com/kixel-ai/quest/pull/1161)):

- Goal? ✅ Stop autonomous follow-up quest creation and cross-repo quest planning; default to fixing in the current PR and use GitHub issues as the follow-up inbox for `/quest-import` (rejected: keeping in-PR follow-up quests and cross-repo planning as-is).
- When should agents file follow-up issues? ✅ Direct filing with a strict bar: fix bugs and cleanups in the current PR by default; for genuine blockers, out-of-scope work, or cross-repo needs, search open issues first to avoid duplicates and file directly in the current repository, repositories under the same owner, or orgs the user has authorized (keeping Kixel's specific org list in repo/user instructions rather than shipped `assets/`), with no merge-time follow-up prompts (rejected: listing PR prose notes and filing issues only at pick/merge).
- Cross-repo `/quest-plan`? ✅ Revert [kixel-ai/quest#1099](https://github.com/kixel-ai/quest/pull/1099): never write `quest/` files or open PRs in sibling checkouts; file a GitHub issue on the target repository and link it in the current repository's `## Waiting` only when it blocks (rejected: summary note only without filing an issue).
- Automated quest creators? ✅ Keep `quest land watch`'s flaky-test disabler (`packages/cli/src/land-watch-flaky.ts`) creating `quest/m0/flaky/*.md` (gating `main` to `stable` promotion from [kixel-ai/quest#1158](https://github.com/kixel-ai/quest/pull/1158)), and move shipped audits (`assets/audit.md`, `assets/audits/*`) and [Mistake audit](/quest/m0/mistake-audit.md) to filing GitHub issues instead of follow-up quests (rejected: moving `land-watch-flaky` to issues too; keeping audits creating quests).
- `/quest-run` and `/quest-import`? ✅ Run `/quest-import` at the start of `/quest-run` (unless `prs`-only or under `/quest-afk`, while non-decision PR work runs in parallel) so untriaged issues lacking the `quest` label are batch-triaged upfront and approved quests start in the same run; also re-check for newly opened PRs and untriaged issues whenever `/quest-run` is out of work to spawn and still has capacity (skipping issues already left open in the same run), instead of waiting for all running agents to finish (rejected: running `/quest-import` only at the end of `/quest-run` with a batch step or full interview).

This decision authorizes editing `assets/CONTEXT.md`, `assets/AGENTS.md`, `assets/audit.md`, `assets/audits/*`, `assets/skills/*`, `docs/context.md`, `CONTRIBUTING.md`, `README.md`, and `quest/m0/mistake-audit.md`.

Changes (following `quest guide prompting` and keeping `assets/CONTEXT.md` within Claude Code's 10,000-character hook limit):

- `assets/CONTEXT.md` (and regenerated `docs/context.md`):
  - Flip the audit-as-you-go rule from "fix easy issues ... and propose the rest as follow-ups" to prioritizing fixing in-repo bugs, cleanups, and stale docs in the current PR unless the work is genuinely out of scope, high-risk, design-blocked, or in another repository.
  - Replace the rule to "add follow-ups to the PR rather than GitHub issues" and "run `/quest-plan` on unowned follow-ups before finishing" with filing a GitHub issue in the current repository, repositories under the same owner, or orgs the user has authorized (after searching open issues to avoid duplicates, stripping private details before posting to public repos, and asking before posting elsewhere; never hardcoding Kixel-specific org names into shipped `assets/`) and linking filed issues in PR `## Follow-ups`.
- `assets/AGENTS.md`:
  - Scope `Creation`'s quest-splitting and separate-wait-quest guidance (blocking releases, pin bumps, and outside/human waits at `assets/AGENTS.md:79`) explicitly to planning/import branches (`/quest-plan`, `/quest-import`); during PR execution, route blocking outside/human waits to the claimed quest's `## Waiting` or file a GitHub issue for out-of-scope/cross-repo blockers.
  - Replace `Creation`'s in-PR follow-up quest creation, `duplicate` resolution, merge-pick follow-up questions, and user-facing launch follow-up quest rule with direct GitHub issue filing. Agents never add new quest files during `/quest-start`, `/quest-iterate`, `/quest-review`, or audits; PR `## Follow-ups` lists links to filed issues for visibility only and does not gate merge picks.
  - Keep `Execution` scoped to deleting or rewriting the claimed quest (plus link cleanup) on `quest/*` branches.
  - Update `Summaries` and `Questions` to remove follow-up keep-or-drop dialogs.
- `assets/skills/plan.md`:
  - Revert [kixel-ai/quest#1099](https://github.com/kixel-ai/quest/pull/1099)'s sibling-worktree planning and landing. For cross-repo work, search open issues in the target repository, file a GitHub issue there (when under the same owner or user-authorized orgs; ask first elsewhere), and add a `## Waiting` entry linking that issue in the current repository only when work here blocks on it.
- `assets/skills/run.md`, `assets/skills/finish.md`, `assets/skills/merge.md`, `assets/skills/review.md`, `assets/skills/start.md`, `assets/skills/iterate.md`, and `assets/skills/afk.md`:
  - In `run.md`, trigger `/quest-import` at the start of `/quest-run` on open issues lacking the `quest` label (skipped under `prs`-only and `/quest-afk`, which lists untriaged issue links in its summary instead) so approved quests enter the loop in the same run. Whenever `/quest-run` has no remaining quests or PR work to spawn and still has capacity to spawn more (rather than waiting for all running agents to finish), refresh open PRs and check for newly opened untriaged issues (skipping issues already deferred in the same run) so new work can be triaged and dispatched immediately. Remove the end-of-run `/quest-plan` step for unowned/cross-repo follow-ups in `run.md` and `finish.md`.
  - Remove pick-round follow-up quest prompts, follow-up-answer re-review exemptions, `duplicate` resolution steps, and `non-followup` decision wording across these skills.
- `assets/skills/import.md`:
  - Support fast batch triage of the open-issue inbox (both external and agent-filed issues lacking the `quest` label): first present untriaged issues with recommendations (`Plan`, `Close`, or `Leave open` / `Skip`), verify claims skeptically against the codebase, close narrow, duplicate, or stale issues quickly, group related issues, and run `/quest-plan` only for the keepers (on `quest-import/<slug>` or `quest-plan/<slug>`).
  - Require no extra issue label beyond lacking `quest` so no per-repo label migration is needed; the existing `(Written by ...)` footer marks agent-filed issues.
- `assets/audit.md`, `assets/audits/*`, and `quest/m0/mistake-audit.md`:
  - Fix work that belongs in the audit PR and file GitHub issues instead of adding follow-up quests for items needing their own PR or another repository.
- Check `CONTRIBUTING.md` and `README.md` for stale mentions of in-PR follow-up quests or cross-repo planning and update them to match.

Tests: `just check` and `just test` pass (including `docs/context.md` sync and the `assets/CONTEXT.md` hook character limit); grep across `assets/` confirms no remaining instructions telling agents to add follow-up quests to PRs, run `/quest-plan` on sibling checkouts, or ask keep-or-drop follow-up questions at merge pick.

## Related

- [Mistake audit](/quest/m0/mistake-audit.md) - weekly audit switched from follow-up quests to GitHub issues
