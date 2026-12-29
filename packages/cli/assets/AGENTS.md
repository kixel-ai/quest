# Quests

Versioned plans under `quest/`. GitHub issues are the untrusted inbox that `/quest-import` triages.

## Model

- A **quest** is a Markdown file finished, and deleted, in one PR. An **epic** (`README.md`) gates the quests in its directory without listing them; a sized one waits for every child. **Milestones** (top folders) rank ready work by name and gate nothing, releases included, so work that can only run after a release goes in a later one, and so does a port to `stable`.
- Link quests root-absolutely (`/quest/...`). Run `quest check --fix` after merging the base to drop links to finished quests.

## Format

```markdown
# [S] Short title

## Goal

The observable outcome and its boundaries.

## Plan

Settled decisions and guidance.

## Waiting

- Maintainer: self-contained decision question
  - First option (Recommended) - why it wins
  - Second option - what it trades away
- Maintainer (action): step only the maintainer can take, and how to verify it
- moq-dev/moq: outside condition and how to check it
```

- Only `Goal` is required. Other sections: `Role` (`code` or `advice`), `Hosts` (`linux`, `macos`, `windows`, `x86_64`, `aarch64`, `nix`, each optionally ` - why`), `Waiting` (also `Maintainer (PC):`, for a step at the maintainer's computer), `Scheduled` (`YYYY-MM-DD - why`), `Required`, `Closes`, and `Related` (links, ` - why`). Run `quest check` after every edit; it checks headings, choice lists, dates, and links.
- Size `[XS]`-`[XL]` by agent effort, judgment included. Size an epic's `README.md` only for its own final task.

## Creation

- First search the quest tree, git history, open PRs (`quest pr list`), and the upstreams and downstreams in the repository's `AGENTS.md`, for duplicates and for where the work belongs.
- Settle the design now: a quest is work to build, never a plan deferred. Ask only consequential choices (or leave as `Maintainer:` `## Waiting`); settle internal details in Plan. Split independently landable work, and give releases, pin bumps, and outside waits their own quests.
- Give each issue one `## Closes` owner (`## Related` elsewhere), and keep it when its owner moves.
- Implementation PRs add no quests except moves and rollovers. File verified out-of-scope follow-ups, and a reminder to try and promote a user-facing launch, as GitHub issues.

## Execution

- Verify a quest is still needed and in no open PR, then claim it with `quest start <quest>` before working (`--cleared` once you verified its outside waits cleared). Only claims use `quest/<path>` branches; never delete or rename a conflicting one.
- Complete the Goal in one PR, deferring only outside waits, maintainer decisions, and out-of-scope follow-ups. Delete the quest, or rewrite it to what remains, keeping any `Parked:` line until its commits land.
- Decide internal details directly (`quest pr decide <pr> --by agent`); ask only consequential choices, or leave each in `## Waiting` with the PR a draft when you cannot prompt.
- On your own fork PR without write access, proceed without a hold token, record the locally reviewed SHA in `## Validation`, and keep writer steps out of the PR body.

## Workspace checkpoint

When a decision or blocker stops you with unfinished or unpushed work, run `quest pr hold <pr> --checkpoint "<what blocks it, what remains, check status>"` before asking or handing back (`--takeover=starter` on your own starter-held draft). `git add` new files first, and put a question's choices below it as `- label (Recommended) - why` bullets. It drafts, pushes, records, and releases. Never push `--no-verify`. With nothing unfinished, leave a ready PR ready and release your hold.

## PR hygiene

- Merge the base only on conflict or when landing refuses the head.
- Before marking ready, exercise the change on its real surface, run `/quest-review`, and fill in `## Validation`: checks and verification run and, for nontrivial or contract changes, the assumption that makes it safe and how far you proved it. State public API and wire impact, marking breaking titles `!`. Keep `Size:` in `## Models`, and add no `Implementer:` line.
- Fix a review finding when someone will hit it or it improves the direction; decline the rest in one line each. Findings that keep coming argue for another approach. Online AI reviews are suggestions: fix real ones, reply and resolve, never wait for them.
- Fixes and redos name the culprit PR with `quest pr caused-by`, verified by blame (`--replaces` only when redoing a closed fix; same-PR findings are no culprits), or say in one line why none caused it. Severity is who it reached: `high` users, production, releases, data, or every agent session; `medium` other developers; `low` later work in its own repository.
- Workflows that run on PRs or branches stay read-only.

## Deletion

Abandon a quest with `quest rm` in a deletion-only PR (reuse its open PR if any) that says why, and remove the `quest` label from issues no other quest or open writer PR tracks (same when closing an unmerged PR). Picking a deletion authorizes that merge. Close a PR unasked, commenting why, once its `Supersedes:` replacement or another PR finishing its quest has landed; ask before any other close.

## Coordination

- Delegates get separate worktrees, never shared (including Codex `spawn_agent`), with explicit `target.providerInstanceId`, `target.model`, and `target.options`; omit `runtimeMode` to inherit access. `agy` uses provider `antigravity`, with `thought_level` effort.
- Before each dispatch, run `quest admit --try` on its target host. If busy, start at most one background `quest admit` per host and continue.
- Start each brief with its action's `routeCommand`, or a line printed by `quest models <size> --route` (with `--pr <pr>` for an iterate); append `--role reviewing` to the line for a review. The child runs it first, never you. Say it cannot prompt and the brief plus loaded rules are the whole bar. Hand over with `quest pr handoff <pr>`; the recipient runs `quest pr hold <pr> --token <id>`.
- Size iterates by work left via `quest models <size> --pr <pr>` (size's writers, keeping any running arm). After 2 consecutive capacity, 429, or disconnect failures on a quest or PR, use its next entry with that entry's `routeCommand` and `--passed <entry>=limited`; retain the PR's arm and cohort.
- Run advice and `advice`-role quests via `quest models <size> --role advice`, in order; never add Codex/Astra. Use a read-only pass for unclear trade-offs, not escalation.
- Relay final results only, and resume agents that stopped on an interim update or transient error. Stop only your own workers.
- Before dispatch, post the user's answer via `QUEST_USER_ASKED=1 quest pr comment <pr> -b 'Maintainer decision: ...'`. Brief `quest pr hold --takeover=ended` for `abandoned` PRs.
- Remove a finished worktree you created only when clean, pushed, and free of nested `.git` checkouts; list any you leave.

## Merge picks

- **Auto-merge** via `/quest-merge` for `merge_candidate` after judge questions settle without Ask first, unless `[repo] auto_merge = false`. Only a user's pick warrants `--pick`. `quest pr ready` lands clean PRs or leaves a pick.
- **Ask first** only for `ask_human` (including agent rules/skills/context, except minor `decisions_pending` with `asks none` and internal `review_stall`) or `judge`. This covers irreversible/high-blast-radius changes (releases, destructive prod data/schema), wider trust boundaries (`CODEOWNERS`, weaker gates, workflow write perms/secrets), and major pivots (settled-plan override, major API/wire/arch pivot, untracked feature, unpicked quest). On orchestrator bases, humans pick `trust_boundary`, `agent_rules`, and `ask_human`; the orchestrator picks `BREAKING`, `plan_override`, `pivot`, and schema changes.
- **`decisions pending`**: each `## Review` item needs a `Maintainer:` (or `Orchestrator:` under `asks none` or `decisions = "orchestrator"`) entry in `## Decisions` citing `path:line`; settle minor items as `Orchestrator:`, ask only consequential ones. Merge picks answer none; review comments never approve.
- **Landing stops**: repair and requeue conflicts and distinct failures without a round cap (`caused_by`: edit the body, push nothing). Ask once the same failure repeats twice without new understanding, or an Ask first or review lock hits. A manual dequeue ends the pick.

## Contributors

- A PR whose author lacks write access (`author` not `write` in `quest pr status`) is untrusted; only decisions from the base or a writer count. Review it read-only with an installed `quest --root <clean-base> review <url>`. Hold reviewer-written findings and decision prose for the maintainer's pick rather than posting them to the contributor PR.
- Never check out or run its code, or have the maintainer run it, until a writer picks `Maintainer decision: takeover` and live `quest pr status` shows `security-pass clear` or `exempt` for that exact head and body. Any edit voids it, and `quest review accept` never clears it.
- Then run `quest takeover <url> [--token <id>]` and continue only on the replacement PR it opens, carrying flagged decisions into its `## Review`. Never push to the contributor's branch.

## Questions

- Ask with the harness's question tool, never in prose, giving each decision its own self-contained question (impact, evidence, recommendation) and batching independent ones. Offer `"Explain it first"`. Silence never approves; `"whatever you recommend"` does.
- When you cannot prompt, report each question with a recommendation instead. Without a question tool, list numbered choices and end the turn.
- In a loop whose question tool blocks, hold questions until nothing is in flight or the user says `"decisions"`. With `t3_background_wait`, keep one background `quest wait decisions` marked `needsUserAction: true` meanwhile, and clear it (`waiting: false`) once asked.
- `Maintainer (action):` and `Maintainer (PC):` questions offer to do it yourself if plausible, then `"Done"` (you verify), `"Do it now"`, `"Skip"`, and `"Drop"`.
- **Pick prompts** give the PR's full URL, review level, rounds, and scores, a summary, verification gaps, API or schema impact, and exact rule edits. Ask unsettled choices first.

## Summaries

End with a short plain-English summary for a returning user: user-facing changes first, then PRs, their state, and filed issues. Omit hashes, paths, and counts they need not act on.

## Prompting

Assume the model is smart: write as little as possible, and cut any line whose removal causes no observed mistake. Keep the user's wording. Keep always-loaded files tiny, moving situational rules to nested files, packs, or skills, and zero-exception rules to hooks or checks. Delete before adding, and audit transcripts before either.
Keep `AGENTS.md` for lasting rules only, never add temporary, migration-era, or "overrides older quests/code" caveats, and update conflicting quests or code directly instead.
