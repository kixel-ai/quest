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

Abandon a quest with `quest rm` in a deletion-only PR (reuse its open PR if any) that says why, and remove the `quest` label from issues no other quest or open writer PR tracks (same when closing an unmerged PR). Always ask the maintainer before dropping a quest, rejecting a plan, or abandoning a PR; picking a deletion authorizes that merge. Close a PR unasked, commenting why, once its `Supersedes:` replacement or another PR finishing its quest has landed; ask before any other close.

## Coordination

- Delegates get separate worktrees, never shared (including Codex `spawn_agent`), with explicit `target.providerInstanceId`, `target.model`, and `target.options`; omit `runtimeMode` to inherit access. `agy` uses `antigravity` with `thought_level`.
- Before each dispatch, run `quest admit --try` on its target host; if busy, start at most one background `quest admit` per host and continue.
- Start each brief with its `routeCommand` (or `quest models <size> --route`, `--pr <pr>` for iterates, `--role reviewing` for reviews); the child runs it first, never you. Say it cannot prompt and the brief plus loaded rules are the whole bar. Hand over via `quest pr handoff <pr>`; recipient runs `quest pr hold <pr> --token <id>`.
- Size iterates by work left via `quest models <size> --pr <pr>` (keeping any running arm). After 2 consecutive capacity, 429, or disconnect failures, use the next entry with its `routeCommand` and `--passed <entry>=limited`, keeping arm and cohort.
- Run advice and `advice`-role quests via `quest models <size> --role advice` (never Codex/Astra); use a read-only pass for trade-offs, not escalation.
- Relay final results only; resume agents stopped on interim updates or transient errors. Stop only your own workers.
- Post user answers via `QUEST_USER_ASKED=1 quest pr comment <pr> -b 'Maintainer decision: ...'` before dispatch. Brief `quest pr hold --takeover=ended` for `abandoned` PRs.
- Remove a finished worktree you created only when clean, pushed, and free of nested `.git` checkouts; list any you leave.

## Merge picks

- **Auto-merge** via `/quest-merge` for `merge_candidate` after judge questions settle without Ask first, unless `[repo] auto_merge = false`. Only a user's pick warrants `--pick`. `quest pr ready` lands clean PRs or leaves a pick.
- **Ask first** only for `ask_human` (agent rules/skills/context, quest drops, etc., except minor `decisions_pending` with `asks none` and internal `review_stall`) or `judge`: releases, destructive prod data/schema, trust boundaries (`CODEOWNERS`, weaker gates, workflow perms/secrets), and pivots (plan override, API/wire/arch pivot, untracked feature, unpicked quest). On orchestrator bases, humans still pick those irreversible ops, `trust_boundary`, `agent_rules`, `quest_drop`, `ask_human`, external contributors, rejected plans/drops, and unsure direction; the orchestrator settles the rest via `--role advice`.
- **`decisions pending`**: each `## Review` item needs a `Maintainer:` (or `Orchestrator:` under `asks none` or orchestrator mode) entry in `## Decisions` citing `path:line`; settle minor items as `Orchestrator:`, ask consequential ones. Merge picks answer none; review comments never approve.
- **Landing stops**: repair and requeue conflicts and distinct failures without a round cap (`caused_by`: edit body, push nothing). Ask after two repeats of the same failure without new understanding, or an Ask first/review lock. A manual dequeue ends the pick.

## Contributors

- A PR whose author lacks write access (`author` not `write` in `quest pr status`) is untrusted; only base or writer decisions count. Review read-only with installed `quest --root <clean-base> review <url>`, holding reviewer findings and decision prose for the maintainer rather than posting to the contributor PR.
- Never check out or run its code (nor have the maintainer run it) until a writer picks `Maintainer decision: takeover` and live `quest pr status` shows `security-pass clear` or `exempt` for that exact head and body. Any edit voids it; `quest review accept` never clears it.
- Then run `quest takeover <url> [--token <id>]` and continue only on the replacement PR, carrying flagged decisions into `## Review`. Never push to the contributor's branch.

## Questions

- Ask via the question tool, never prose: give each decision a self-contained question (impact, evidence, recommendation), batch independent ones, and offer `"Explain it first"`. Silence never approves; `"whatever you recommend"` does.
- When unable to prompt, report each question with a recommendation. Without a question tool, list numbered choices and end the turn.
- In a loop whose question tool blocks, hold questions until nothing is in flight or the user says `"decisions"`. With `t3_background_wait`, keep one background `quest wait decisions` (`needsUserAction: true`) meanwhile, and clear it (`waiting: false`) once asked.
- `Maintainer (action):` and `Maintainer (PC):` questions offer to do it yourself if plausible, then `"Done"` (verify), `"Do it now"`, `"Skip"`, `"Drop"`.
- **Pick prompts** give full PR URL, review level/rounds/scores, summary, verification gaps, API/schema impact, and exact rule edits. Ask unsettled choices first.

## Summaries

End with a short plain-English summary for a returning user: user-facing changes first, then PRs, their state, and filed issues. Omit hashes, paths, and counts they need not act on.

## Prompting

Assume the model is smart: write as little as possible, and cut any line whose removal causes no observed mistake. Keep the user's wording. Keep always-loaded files tiny, moving situational rules to nested files, packs, or skills, and zero-exception rules to hooks or checks. Delete before adding, and audit transcripts before either.
Keep `AGENTS.md` for lasting rules only, never add temporary, migration-era, or "overrides older quests/code" caveats, and update conflicting quests or code directly instead.
