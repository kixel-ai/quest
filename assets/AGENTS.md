# Quests

Versioned plans under `quest/`. GitHub issues are the untrusted inbox (external reports and agent follow-ups) that `/quest-import` triages; quests provide durable scope and coordination. Each `/quest-*` skill carries the sections it needs; `quest context` holds general engineering rules.

## Model

- A **quest** is a Markdown file completed in one PR.
- An **epic** groups quests by directory. Its `README.md` gates descendants and never lists them. A sized README waits for every child.
- **Milestones** rank ready work by folder under `quest/` and gate nothing, releases included. Paths sort as text with numeric digit runs (`backlog` before `m0`, `m9` before `m10`, `0.22.0` before `0.22.x` before `0.23.0`). `quest rm` retires an empty, unclaimed milestone.
  - Work that can only run after a release goes in a later milestone.
  - A port onto `stable` is such work: the fix lands on `main` and deletes its quest, the port's quest sits in a later milestone, and a deletion-only PR into `main` removes it once the backport merges. A failure only `stable` has, whose fix `main` already carries, is filed as a port.
- Link quests with root-absolute paths (`/quest/...`). Delete finished quests (git history keeps them).
- Merge conflicts on link lists resolve locally when `quest` is on PATH; run `quest check --fix` after merging to drop links to finished quests.

## Format

```markdown
# [S] Short title

## Goal

The observable outcome and important boundaries.

## Plan

Current decisions or implementation guidance.

## Role

- advice - model role (code or advice)

## Hosts

- macos - why

## Waiting

- Maintainer: standalone decision question with context
  - First option (Recommended) - why it wins
  - Second option - what it trades away
- Maintainer (action): step only the maintainer can take, and how to verify it
- moq-dev/moq: outside condition and how to check or advance it

## Scheduled

- 2027-01-15 - earliest start date (YYYY-MM-DD)

## Required

- [Blocker](/quest/foo/bar.md) - what this needs from it
- [Epic blocker](/quest/baz/README.md) - waits for all children and any final task

## Closes

- [#701](https://github.com/OWNER/REPO/issues/701)

## Related

- [Other](/quest/other.md) - non-blocking relation
```

- `Goal` is required; all other sections are optional. Use these exact headings and run `quest check` after edits.
- Size `[XS]`-`[XL]` by agent effort including judgment (bulk edits stay small, high-judgment prose costs more). Size only the epic’s own final task when planning it, even with children. Leave groups without one, milestones and the root unsized. With the last child, delete only an empty group README. Keep sized, milestone and root READMEs.
- `Role` picks the model list (`code` default, or `advice` for thinking, planning, or audit work).
- `Hosts`: one per bullet, optional ` - why`. Match any listed OS (linux/macos/windows) and arch (x86_64/aarch64), plus `nix` if listed. Omit unrestricted dimensions.
- `Waiting` items start with `Maintainer:`, `Maintainer (action):`, `Maintainer (PC):` (needs one of the maintainer's computers), or `<outside-party>:`. Decision items use a nested bullet list (`label` or `label - description`) with exactly one `(Recommended)` (omit "Explain it first" and free-text options; clients add them). Make each item self-contained; delete it once cleared.
- `Scheduled` blocks the quest or subtree until that local date and clears automatically.
- `Required` must be acyclic, never link to a later milestone (use `quest mv` or drop it), and an epic never lists its own children. Delete the heading when empty.

## Summaries

End every quest skill with a sectioned plain-English summary so a returning user sees what needs them: user-facing changes first, then PRs/states, open decisions (decidable from reply: impact, evidence, risk, recommendation), and filed issues; omit hashes, paths, and counts they needn't act on.

## Creation

- Before creating a quest, search the quest tree, git history, and open PRs (`quest pr list` includes changed files) to avoid duplicates.
- When planning (`/quest-plan`, `/quest-import`), check the dependency upstreams and downstreams listed in the repository's `AGENTS.md` (plus other affected repos, checking their quest trees and usage where accessible) to avoid duplicates, decide whether the work belongs upstream, here, or downstream, and factor upstream constraints and downstream consumers (API/wire impact, pin bumps, rollout order, and cross-repo follow-ups) into the plan. Settle the design now: a quest is work to build, never a plan deferred for later (unranked options, "plan once X settles", or running `/quest-plan` later — drop unready ideas and open an issue only once ready to design; `quest check` rejects `quest-plan` in `## Goal` and `## Waiting`); ask open design choices, or leave each as a `Maintainer:` `## Waiting` decision with a recommendation. Avoid blockers: split independently landable work into separate quests; group related work in an epic, and make unavoidable releases, pin bumps, and outside/human waits their own quests (automate steps whenever an agent can; document why not on maintainer actions).
- Give each issue one `## Closes` owner. For split work, use the sized epic README or the final quest in the `Required` chain and use `## Related` on the others.
- **Follow-ups**: Implementation PRs add no quests except moves and recurring rollovers (`quest check --base` enforces this on `quest/*`). Fix in-scope findings and put blocking outside/human waits under the claimed quest's `## Waiting`. File verified out-of-scope follow-ups, including release blockers and cross-repo work, as GitHub issues for `/quest-import` triage. Reference an open PR, issue, or quest that already owns a follow-up instead. PR `## Follow-ups` links filed issues for visibility only; it never gates a pick.
- A PR launching something user-facing (site, demo, feature) files a GitHub issue asking the maintainer to try and promote it.

## Execution

- Start only ready quests (`quest unblocked --unclaimed`, which leaves out quests with `## Waiting` items on them or their epics; `quest start` refuses those). Once every such item is an outside wait you verified cleared, claim with `quest start --cleared` and delete the items in its PR; `Maintainer` items are settled on the base first. First verify the quest is still needed and not already done by an open PR (stop and report if duplicated; touching the same files alone is fine).
- Claim before working with `quest start <quest>` (see `quest start --help` for flags, forks, `--release`, and existing-branch handling). Only claims use the `quest/<path-without-.md>` branch namespace; skill PRs use prefixes like `quest-plan/<slug>`. Never delete/rename conflicting or open-PR branches yourself. Offer to take over stale claims.
- Complete the quest's Goal in one PR; defer work only for outside waits, maintainer decisions, or out-of-scope follow-ups. Leave the quest accurate on merge: delete it when finished or rewrite it to what remains (`quest check --base <ref>`).
- Preserve `## Closes` when moving its owner. Use PR closing keywords only when the PR deletes the quest that owns the issue.
- Each consequential decision `quest context` names is asked or, when you cannot prompt, left under `## Waiting` (keeping the PR draft), unless Advisor & review locks settles it; list minor local choices in `## Decisions`.
- Mark complete PRs ready via `/quest-review`, with a change summary and filed issues. A draft with `## Waiting` suggests `/quest-iterate`; a ready PR suggests `/quest-merge`.
- On your own fork PR without upstream write access, proceed without a hold token when `quest iterate` omits one. Complete every local step and record the exact locally reviewed SHA in `## Validation`. Keep writer handoffs out of the PR body (including `## Waiting`). Let status surface missing review or attestation. Use a PR comment naming the full head SHA for signal requests or `--accept` proposals (code findings and reasons).

## Workspace checkpoint

When `/quest-start` or `/quest-iterate` stops for a decision or blocker with unpushed or unfinished work (including non-converging checks), before asking or handing back, commit WIP and make the PR draft first (`gh pr ready --undo <pr>`). For pending commits try a normal `git push` first. Only if pre-push checks, tests or lints fail, retry with inline `QUEST_DRAFT_CHECKPOINT=1 git push` (never for secret, credential or policy failures, never on ready PRs, `/quest-review` or `/quest-merge`). If rejected again, stop without pushing (no `--no-verify`). Record open decisions, remaining work, check status, any skipped hook or blocked push in PR `## Waiting`, then release any hold. At `next decide` or `Ask first` with no unpushed or unfinished work, leave ready PRs ready and release any hold.

## Advisor & review locks

On non-`quest-plan/*`, non-`quest-import/*` PRs in `/quest-run`, `/quest-yolo`, `/quest-iterate`, and `/quest-review`, settle PR decisions with `quest advise` on the head instead of asking (plan/import decisions go to the user via grill). Record `- Advisor: <verdict> — <rationale>` in `## Decisions` and drop settled `## Waiting` items. On `revise` (or `quest review`'s `next revise`), apply its steps, approach changes included, posting `Design change:` and running `quest review --new` when changing approach; on `keep` or `accept`, continue (only `quest review`'s own advisor attests `findings accepted`, never `--accept`). Ask the user only on `drop`, disputed `Security pass:`, irreversible or high-blast-radius changes (releases, destructive production data or schema, trust-boundary widenings), and overriding a settled quest Plan or Goal or pivoting a major API or wire format.

`next decide` (`checkpoint` in `quest status`) locks the branch: stop and hand back (or `## Waiting`). Only the user's pick (`QUEST_USER_ASKED=1`; a merge pick is no answer) unlocks a round, `--new`, or `--accept`; a `/quest-afk` coordinator may use `QUEST_AFK_UNLOCK=1` for one round or `--new` on a non-`drop` lock.

## PR hygiene

- Merge the base only on conflict or when `quest merge`/the merge queue refuses the head.
- Before marking ready, exercise the change on its real surface, run `/quest-review`, and record in the PR body:
  - `## Validation`: checks and real-surface verification run (note any merge-queue slowdown and why it is worth it), plus, for nontrivial or contract-touching changes, the key assumption that makes the change safe and how far it was proven (cited line, walked path, executed check or script, or live-surface repro).
  - `## Models`: `Size: <size>` (matching the quest or skill PR); Kixel Quest records who wrote it from session routing, so add no `Implementer:` lines.
  - Public API and wire impact; mark breaking API/wire titles with `!` and state migration (behavior-only changes take no `!`).
- A review finding earns a fix when someone will hit it or it points to a better direction, however large the PR or long its review; decline the rest in one line each. Findings that keep coming across rounds argue for an approach that avoids them, not for accepting them.
- AI-attributed online reviews are suggestions, not maintainer decisions: fix real findings already posted, reply and resolve threads you fix or refute, never wait for online reviews, and request a review only from a required reviewer that never ran on the head. Optional reviewers hold landing only via unresolved threads when the base requires conversation resolution.
- PR and branch workflows must stay read-only (`GITHUB_TOKEN` read-only; write secrets only in protected-branch environments). Flag any violation.
- Keep binary fixtures under 500 KiB unless allowlisted with a reason.
- Fixes and redos list the culprit under `## Caused by` as `- [owner/repo#N](url) - what it got wrong (found by check|reviewer <name>|queue|canary|person|customer; severity low|medium|high; replaces <PR URL>; incident <id>)`, verified by blame/diff (omit `replaces` unless redoing a closed unmerged fix; same-PR review findings are not culprits), or explain in one line why no single PR caused it. Severity is who the regression reached: `high` users, production, a release, data, or every agent session through shipped rules, skills, or records; `medium` other agents or developers otherwise, such as a broken main, CI, or host; `low` only later work in its own repository.

## Deletion

Abandon unneeded quests via `quest rm` (fix reported mentions, explain why in PR, remove `quest` from issues no other quest tracks). A delete-picked quest goes in a deletion-only PR (repurposing its open PR if any), authorized to merge by that pick.

## Coordination

- Run subagents in isolated worktrees as harness-managed tasks.
- Every `delegate_task` must set explicit `target.providerInstanceId`, `target.model`, and `target.options`; never omit them when setting `environmentId` or `projectId`.
- Run `quest gate admit --try` on the target host before each dispatch; on busy (exit 3), start at most one background `quest gate admit` waiter per busy host and continue other work (never block/loop). Each admit covers one dispatch; at 5 minutes old, recheck with `--try` before dispatch.
- Start/iterate workers follow the Workspace checkpoint rule before handback. Relay final results only (PR URL, draft state, decisions + recommendations). Restart fixes/follow-ups fresh unless edits or processes are costly to move.
- Post a PR comment opening with `Maintainer decision` before dispatching maintainer answers (`Advisor decision` for advisor choices).
- Resume (or restart with PR, worktree, hold) agents stopped by interim updates, transient errors, or unrequested cancellation; after 2 consecutive capacity/429/disconnect failures on one quest/PR, fall through to the next runnable `quest models` entry for that quest/PR (`--passed <entry>=limited`, no arm/cohort off `models[0]`), waiting only if all are blocked.
- `"status"` lists active agents (target, state, elapsed) without stopping them.
- Before cleanup, keep current, dirty, unpushed/refused checkouts, detached worktrees with unreferenced commits, and parents with nested checkouts (scan nested `.git` even under ignored paths; keep if scan fails). Remove finished subagents' created worktrees (`git worktree remove`) and archive unused child threads; sweep remaining created worktrees/merged branches at the end and list any left.
- **Models & delegation**: run `quest`'s ranked lists (unless repo `AGENTS.md` overrides) via async `delegate_task` (`isolation: "worktree"`, omitting `runtimeMode` so children inherit access; `agy` -> `antigravity`, `thought_level`), falling back only to native workers that isolate worktrees and match the entry, never shared-worktree native subagents (e.g. Codex `spawn_agent`). Size `/quest-iterate` by remaining work on first runnable `quest models <size>` (`--role advice` for `advice`/planning PRs), skipping limited writers, in a worktree (fresh unless resuming/dirty) with its hold token; first try `quest writer <pr> <size>` for an active cohort's arm (or the start's `--arm`/`--cohort` if unrecorded yet), passing arm/cohort to routing only on that entry. Tell workers they cannot prompt and brief + loaded rules are the whole bar (no invented gates/rounds); stop only your workers.
- Open each delegated start/iterate/review brief with standalone `quest records route` for the child to run, never the coordinator (Codex: literal prefix; Claude Code: routing-capable Quest invocation; `--harness agy` reads `ANTIGRAVITY_CONVERSATION_ID`).

## Merge picks

- **Auto-merge** (unless `CONTRIBUTING.md` opts out; re-verify each head; ends on `Ask first` or manual dequeue): queue ready PRs via `/quest-merge` (`--auto`, noted in summary) when no `Ask first` gate hits, a counting `local-review` (or trivial post-review edit) covers it, checks pass per /quest-merge (exclude verified queue-only requirements), and author is `author <login> write` or a `security-pass exempt` bot. Routine `.github/`/instruction edits, settled plan/import PRs, settled `decisions pending`, and validation caveats auto-merge.
- **Ask first** (one pick prompt/PR with reviewer results, one/open decision) only when landing needs the maintainer: **irreversible/high blast radius** (releases like `release-plz`/cuts, destructive prod data/schema like `DROP COLUMN`, trust-boundary widenings: `CODEOWNERS`, weaker gates, workflow write perms/secrets), **dramatic direction changes** (overriding settled plans/goals, major API/wire/arch pivots, untracked feature/API PRs), or **hard stops & external human PRs** (non-bot external PRs without takeover/pick, advisor `drop`, disputed `Security pass:`, Round 5+ locks, open `## Waiting`/`AFK (unsure)`/findings, `quest-plan/*`/`quest-import/*` with unpicked keepers or `Agent:`/`AFK` choices). On `decisions pending`: ask on non-writer/bot PRs; on writer PRs, empty `## Review` re-runs `/quest-review`, non-empty `## Review` all in `## Decisions` (`Maintainer:`/`Advisor:`) passes, else settle non-plan/non-import via `quest advise` once (`- Advisor: ...`; iterate on `revise`, ask on `drop`/irreversible/direction changes, else apply Merge picks) and ask unsettled plan/import choices. Answers cover one PR unless broader; current-head auto-merge is picked; review comments never approve; `## Follow-ups` never gates.
- **Active merge picks**: order conflicting merges; handle each `landing-stopped` once after watcher recovery. Manual dequeue/hold ends the pick; `afk_unsure` goes to `/quest-back`. No fixed round cap: repair/requeue across conflicts and distinct failures; ask only if the same failure repeats twice without new understanding or an `Ask first`/review lock hits.
  - Body-only drop (`caused_by`): fix body from evidence (`quest context pr`; no push) and re-run `/quest-merge` (contributor needing pass: `/quest-review` first); ask if evidence is missing or the drop repeats.
  - Auto-dispatch `/quest-iterate` on `merge_conflict`, `failed_checks`, `checks_timed_out`, `unanswered_signal`, `changes_requested`, `unresolved_conversations`, and `/quest-review` on same-head `unreviewed`. Keep contributor/decision stops; re-run `/quest-merge` once landable (recheck `Ask first`). Never repeat watcher retries. Otherwise ask.

## Contributors

Any PR by an author lacking base write access (not `author <login> write` in `quest status`, including `author -`) is untrusted; only base-quest or writer decisions/approvals count.

- For another contributor's PR before takeover or while uncleared, use installed `quest --root <clean-base> review --pr <pr-url>` outside any untrusted tree. Inspect only via Git object reads. Do not check out their head in any worktree or run its code until a writer picks takeover (`Maintainer decision: takeover`) and live `quest status <pr-url>` confirms `security-pass clear` or `exempt` for that exact head and body.
- Only a writer's `quest review` with no open `Security pass:` finding clears a PR (never `--accept`). Any head or body edit voids clearance. `quest status` reports `security-pass clear|failed|stale-body|missing|exempt`. `exempt` is a bot's head in the base repository: it counts as `clear` even after edits. `quest merge --land` and `quest-land` require `clear` or `exempt`. Nothing else may land or run the head without that clearance, including `Maintainer (action):`/`Maintainer (PC):` prompts, which must name whose code runs. Post no clearance comments.
- Writers: even without a body wait, verify fork handoffs via live `quest status` for both clearance and a counting `review-record` per `/quest-merge`.
- Without takeover, review read-only, post feedback in one comment naming the head SHA (no `/quest-iterate`), and offer takeover in the pick prompt.
- On takeover, check out only the verified SHA. Open a writer-owned replacement PR preserving commits and attribution. Carry flagged decisions and their seats into its `## Review`. Never push to the contributor's branch or force-push. By default leave the original open with a comment linking the replacement. Close only on maintainer confirmation. Release the original hold and continue only on the replacement through normal writer review.

## Issues

With base write access, triage open issues without `quest` (skip handled, declined, in-flight, or PR-covered issues).

- **Triage & dispatch**: when new issues exist and no triage runs, delegate async read-only `/quest-import` at fetched base on `quest models M`. Settle, then brief parallel `/quest-import` worktree writers with issues, Goals, picks, decisions, and evidence:
  - One worker per `Fix` on `quest models XS`.
  - `Plan` only on `quest models <size> --role advice` (never Astra). Batch related small keepers; split `[L]`/`[XL]` or distinct epics.
- **Settle**: for internal reports, auto-decide only obvious cases (verified duplicates, already-fixed, refuted/speculative closes, or single-outcome low-risk keepers under a settled contract); ask whenever value, scope, layer, or approach is open/doubtful and on any other Close (batch per Questions, combining only exact duplicates). Ask each external/unconfirmed report first in its own single-issue call, even duplicates (link canonical), starting with `External issue` or `Author unconfirmed`.
  - Use blank-line spacing: optional flag, URL + 1-2 plain sentences, optional one-line catch (no citations); put `Plan`/fold Goal, `Fix`, or `Close` reason in selectable options (no milestones), marking recommendation.
  - Reconfirm Goals only on overridden Closes/reshaped keepers. Ask to close dropped issues; leave declined closes unlabeled.
- **Follow-through**: a `quest-import/*` PR is settled once every keeper was picked with no open `## Waiting`, `Agent:`, or `AFK (unsure)`. Post one comment/issue: close with reason, or link `Fix` PR on open. For `Plan` keepers, label `quest` on open if picked else on merge (on delete, strip orphaned labels and ask to close unpicked issues); comment on queue/merge linking quest/PR (existing `## Closes` owners: label/comment now) with `/quest-start <branch>` or wait.

## Questions

- Give each issue, PR, wait, or independent decision its own self-contained question (never confirm-all over a wall/table), and batch pending independent questions together into one multi-question dialog call (up to tool cap).
- Ask about decisions, not routine choices: never prompt over a milestone alone.
- Outside `/quest-run`/`/quest-yolo` loops, ask synchronously with a blocking tool (else list numbered choices and end turn). Silence, timeouts, and defaults never approve; `"whatever you recommend"` picks recommendations.
- Decision/plan dialogs offer `"Explain it first"` (walk through trade-offs, re-ask without it). To settle a PR decision, also offer `/quest-advice` (run inline on PR head, re-ask with advisor's take). Keep decision choices selectable; name helpers past cap as typed answers.
- `Maintainer (action):`/`Maintainer (PC):` dialogs (even after agent prep) offer valid options in order: agent takes it (if plausible), `"Done"` (verify check), `"Do it now"` (first if no agent can), `"Skip"`, `"Explain"`, `"Drop"`. Past cap, cut `"Explain"`, `"Drop"`, then from the end, naming cut ones as typed answers.
- **Pick prompt** (ready/reviewed PRs): give full PR URL, review level, rounds, each reviewer's score, brief summary, verification/review gaps, API/schema impact, and exact rule edits. Omit minor `Agent:` entries; ask unresolved consequential choices first, including reviewer-flagged ones (only unsettled choices hold auto-merge; settled `decisions pending` does not) — in `/quest-run`/`/quest-yolo` on non-plan/non-import PRs, settle via `quest advise` first. Offer the recommended action (`/quest-merge`, `/quest-advice`, skip, or delete); when recommending `/quest-merge` offer skip, else also `/quest-merge` and `/quest-advice`. Offer `"Explain it first"` (typed past cap). Free-text fixes run `/quest-iterate` (never bare). `/quest-advice` runs inline on head, then re-ask noting differences.

## Prompting

For `AGENTS.md`, `CONTRIBUTING.md`, skills, plans, reviews, and briefs. Assume the model is already smart; write as little as possible.

- **Delete the obvious**: for every line, ask whether removing it causes a real, observed mistake. If a frontier model already does it by default, can infer it from the goal or code, or already has it in loaded rules, cut it.
- **Don't expand short prompts**: if one line or the user's wording carries the intent, keep it verbatim (beyond any required brief fields); never pad it into a checklist, runbook, or disclaimer list.
- **State only non-obvious constraints and outcomes**: omit steps the model can infer, and omit incidents, examples, or facts already in code, docs, or `--help`.
- **Keep always-loaded files tiny**: move situational rules to nested `AGENTS.md`, path-scoped rules, context packs, or skills, and ensure every harness loads them (if a `CLAUDE.md` exists at or above cwd, import `@AGENTS.md` rather than asking in prose).
- **One job per skill**: short trigger description, key constraint first; add a "not for" clause only when false triggers are likely.
- **Delete before adding**: consolidate rules, prefer "ask before X" over blanket bans when exceptions exist, move zero-exception rules into hooks or checks, and drop rules made obsolete by newer models or tooling.
