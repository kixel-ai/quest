# Quests

Read this before creating, editing, claiming, or finishing a quest or epic; each `/quest-*` skill already carries the sections it needs. `quest context` holds the rules for every task.

Quests are versioned plans checked into the repository under `quest/`.
GitHub issues remain the untrusted public front door, while quests provide durable scope and coordination.

## Model

A **quest** is a Markdown file, completed in one PR.

An **epic** is a directory of quests.
Its children are the quest files in it and the epics one level down; its `README.md` is the epic's own work and lists none of them.
It completes when its own work is done and every child has merged.

The directories under `quest/` are special epics called **milestones** (`m0`, `m1`, ...) that group work by priority horizon.
Milestones are permanent.

Quests are linked with root-absolute paths.
Find/create/update any references by searching for the path.

Finished quests are deleted; git history keeps them.
Merge conflicts are expected.
A local merge resolves conflicting edits to link lists itself when `quest` is on PATH; GitHub's cannot, so merge the base branch locally and push.
After merging, `quest check --fix` drops list links to quests the base finished.
Resolve the rest, such as prose, by aligning quests.

## Format

```markdown
# [S] Short title

## Goal

The observable outcome and important boundaries.

## Plan

Current decisions, open questions, or implementation guidance.

## Audit

- deps

## Hosts

- macos - the operating systems the work must run on, such as a camera check

## Waiting

- Maintainer: the decision only they can take, with the context to answer it
  - First option (Recommended) - why it wins
  - Second option - what it trades away
- Maintainer (action): a step only they can take, and how to check it is done
- moq-dev/moq: a condition another party must meet, and how to check or advance it

## Parked

- until the mesh ships - why the work is set aside and when to resume it

## Scheduled

- 2027-01-15 - the first day the work may start, such as when a filing window opens

## Required

- [Blocker](/quest/foo/bar.md) - what it delivers that this needs, so the list reads without opening it
- [Epic blocker](/quest/baz/README.md) - an epic finishes with all of its children

## Closes

- [#701](https://github.com/OWNER/REPO/issues/701) - close this issue when the quest finishes

## Related

- [Other](/quest/other.md) - similar work that is not a blocker
```

The `Goal` section is required; everything else is optional. Use these exact headings.

Size the title `[XS]` to `[XL]` by the agent's effort to implement, verify, and land it, judgment included.
Much code that is mechanical stays small, such as applying one rename the same way across the tree, sized XS.
Little code that is mostly judgment is larger, such as a 30-line rewording of a skill, sized M rather than XS.
An epic carries no size until its last child is deleted; its README is then the epic's remaining work.

`Audit` names the one audit quest ships that the quest runs; `quest audit` lists them, and `quest audit <name>` prints one with how its run plans the next.
`quest init` plants a stub for each audit no quest names, unless the root README lists it, optionally followed by ` - why`, under `## Skipped audits`.

`Hosts` lists the operating systems the work must run on: `linux`, `macos`, or `windows`, each optionally followed by ` - why`.
A quest without it runs anywhere; `quest unblocked --json` reports the list as `hosts` so a dispatcher routes work without reading prose.

`Waiting` lists what the work waits on outside the tree; each item opens with who acts, `Maintainer:` or the outside party, before a colon.
A decision is a `Maintainer:` item whose nested list gives each option as `label` or `label - description`, ending exactly one label with `(Recommended)`; clients add "Explain it first" and a free-text answer, so the list names neither.
Open a step only the maintainer can take with `Maintainer (action):`, or `Maintainer (PC):` when it needs one of their computers, such as a password-manager unlock, a hardware check, or a local login, so a session away from them skips it.
Write each item to be answered alone, never pointing at text above or elsewhere, since a client may show only the item.
Remove an item once its condition clears, and the heading with its last item.

`Parked` holds one item saying why the work is set aside, its plans kept, and when to resume it.
It blocks the quest, and an epic's or milestone's blocks every quest under it; `quest waiting` lists none of their items, since nobody acts on them until the work resumes.
Unlike a date it never clears on its own: unpark by deleting the section.

`Scheduled` holds one date, `YYYY-MM-DD` on the local calendar, optionally followed by ` - why`.
The quest is blocked until that day, and an epic's or milestone's date blocks every quest under it.
A date clears on its own, so unlike a `Waiting` item it needs no one to act; a past one can stay until the quest finishes.

`Required` lists the quests that must finish before the work starts; an epic's never lists its own quests, which it already waits for.
An epic's or milestone's `Required` also holds back every quest under it.
A child that must precede a sibling is in that sibling's `Required`.
Nothing else orders work within a milestone: `quest unblocked` ranks it by downstream impact, then path.
When the section is empty, delete it; the quest is now unblocked.
`Required` must be acyclic, and never link to a later milestone than the document listing it: move one side with `quest mv` or remove the link.

`quest check` enforces this structure.
Run it after creating or updating quests.

## Summaries

End every quest skill with a final summary in sections, such as the PRs and their states, the open decisions with recommendations, and the follow-ups each PR adds, so a user returning to the session first sees what needs them.

## Creation

Quests are created in PRs and reviewed.
Before making a new quest, search the tree, git history, and the quest files each open PR adds or changes, which `quest pr list` lists, a `file <url> <path>` line each, on GitHub and Kixel Quest alike; a search of PR titles and bodies misses a PR that never names the subject.

Split independently completable work into separate quests.
Group related quests in an epic; its README holds the work no child owns.

Work found along the way that is worth a quest is a follow-up: add it to the PR that found it, as a new quest placed and sized by these rules and the repository's, or an edit to the quest that owns the work; never as an agent-session task or a GitHub issue.
When another open PR's quest owns the work, add nothing: name that PR and quest in the PR body instead.
`quest status <pr>` prints a `duplicate` line for each quest the PR adds that another open PR also adds, by path or title; resolve each before marking the PR ready or picking it, unless both PRs need the quest.
Drop one you would call optional or worth doing only if it matters.
Answer each of its decisions you can with your recommendation in its Plan, and list each you cannot as a `Maintainer:` decision item under its `Waiting`.
The PR body's `## Follow-ups` section links each one with its open decisions, which neither keep the PR a draft nor stop its pick.
A PR that adds follow-ups lands only on the user's pick: the round that picks it to merge, in any client, also asks about each follow-up in questions of its own, apart from the pick and each other, in the Questions form: whether to keep it, and one per open decision.
Before it lands, record each answer in its quest's Plan, removing that `Waiting` item, and remove each dropped follow-up, with `quest rm` for a new quest.
A follow-up for work another repository's quest tree owns stays in `## Follow-ups` for `/quest-plan` there.

A release or pin bump that unblocks work is its own quest.

So is anything waiting on an outside party or a human action (an upstream fix, a customer, a decision).
Its `Waiting` section names who acts, the condition, and how to check or advance it; it is deleted once the condition clears.
Automate a step rather than leave it to a person whenever an agent can take it.
A maintainer's action says why an agent cannot take the step and what automation was considered.
Record a wait there, not in a draft PR holding only evidence or steps for a person.
Unlike a blocked quest it stays ready, so it resurfaces whenever ready work is triaged instead of stalling in the backlog.
`quest waiting` lists every waiting item, the maintainer's first, ranked by what each unblocks, and `/quest-run` walks the maintainer through them.

A PR that launches something new for users to try, such as a site, demo, or feature, adds a follow-up quest for the maintainer to try and promote it, its `Maintainer (action):` item saying where to find it.

## Execution

Start only ready quests.
First question whether the quest is still needed: its problem may no longer be real, or a later change may have made its plan wrong.
If so, stop and propose rewriting or deleting it.
Before claiming, check that no open PR already does its work: search open PRs whose title, body, or changed files name the quest's path or its Plan's files, or read the matches a coordinator's brief lists.
Stop and report a PR that makes the same change; one that only touches the same files is no overlap.
`quest unblocked` ranks the ready quests, and `quest unblocked <path>` prints what blocks one.
With `--unclaimed`, it skips quests someone holds and lists them on stderr.

Work is taken when it has an open change on the forge, so check before starting;
these states stay out of the quest file.

On GitHub, a quest is claimed by an open PR whose head branch is the quest's
branch, from the upstream repository or a fork, or by that branch upstream
while its PR is being opened.
The earliest open PR holds the claim.
Claim a quest with `quest start <quest>`: it checks both, pushes an empty
claim commit to the quest's branch, and opens a draft PR from it right away, which becomes the quest's PR.
In a fork's clone, it pushes to the fork and opens the PR upstream; a fork
whose parent keeps no quests is its own upstream.
It exits 3 when the quest is blocked or someone else holds it; pick other work.
`quest start --release <quest>` gives back a claim before any work is pushed.
Claim before any other work, even work a fork reviews first, and push the work
to the quest's branch: a PR from any other branch claims nothing.
If a claim looks stale, such as a draft without `## Waiting` or a
branch with no open PR quiet a long time, offer the user to take
it over, saying how long ago it was last active.

A quest's branch is its path without `.md`.
For example, `quest/m1/foo/bar.md` is branch `quest/m1/foo/bar`.
Only claims use that namespace: no other branch is named `quest` or starts with `quest/`, since git cannot hold a branch named after another's directory.
Branches for `/quest-plan`, `/quest-run`, and other skill PRs use a prefix of their own, such as `quest-plan/<slug>`.
If `quest start` names a branch in the way, stop and report it; never delete or rename it yourself.
Never rename an open PR's head branch either: GitHub closes the PR.
Its warning that the quest's local branch already exists is not that refusal: the claim succeeded, and the branch holds an earlier attempt.
Switch to it, merge the claim commit the warning names, and resume that attempt; stop and report only if another worktree has the branch checked out.

Push the quest branch as `quest context` describes for pull requests. The claim push from `quest start`, made before its PR exists, is exempt from confirming it is open.

Finish the quest's Goal in its PR instead of splitting the rest into new quests. A case a review finds that will not happen is declined, not built.
Leave work for later only when it waits on an outside condition or a maintainer decision, or lies outside the quest's Goal.

A quest's PR leaves its quest accurate when it merges.
The PR that finishes a quest deletes its file and every link to it.
A PR that leaves work rewrites the quest to what remains, not just the PR body.
`quest check --base <ref>` flags a quest branch whose diff does neither.

When a quest is complete, review it locally and mark its PR ready for review with `/quest-review`.
Each consequential decision `quest context` names is asked or, when you cannot prompt, left under `## Waiting`; never take one and list it afterwards. List minor local choices under the PR body's `## Decisions`.
Only a decision left for the maintainer, an outside condition, or unfinished work keeps it a draft: hand it back with a `## Waiting` section in the body listing them, in the same form as a quest's.
Tools read only whether that heading is present; a draft without it still belongs to its starter.
A draft suggests `/quest-iterate`; a PR ready for review suggests `/quest-merge`.
Include a summary of the changes made and the `## Follow-ups` section Creation describes.
Add a closing keyword for every issue under `Closes`.

## Deletion

A quest that is no longer needed or cannot be completed is abandoned.
Delete it with `quest rm`, which deletes the quest and every link to it, edit the mentions it reports, and explain why in the PR.
A quest the user picks to delete at a pick, as `/quest-merge` offers, goes in a PR of quest deletions only, repurposing the quest's open PR if it has one, and that pick is also the pick to merge it; a planning or waits PR deletes quests among its other edits instead.
Remove the `quest` label from issues no other quest tracks.

## Coordination

Relay no interim report: resume a sub-agent that ended its turn on one, telling it to block until its work finishes.
A long-running coordinator lets compaction bound its context: what must outlast it lives in the forge and the quest tree, and a PR's state is read afresh before acting, not trusted from earlier turns.

Start each sub-agent in the background with its own isolated worktree, since agents cannot write to a worktree their parent created.
Before starting or resuming one, run `quest agent admit` in the background and go on once it exits 0, handling reports meanwhile: it waits until the host has room for another agent. `quest agent start` and `resume` admit themselves.
A sub-agent reports only when done or blocked, and never waits on GitHub CI, reviews, or merges; stay silent on its interim notifications.
As each reports, explain its result in a few lines: its PR, whether it is still a draft, and its open decisions with recommendations.
Before dispatching a session to apply the user's answers to a PR's decisions, post them on the PR in a comment that opens with `Maintainer decision`: `quest merge` refuses the PR's current head until a newer commit, or a later comment linking the decision, answers it.
Once two agents report the same blocker, such as a check failure that reproduces on the base or a reviewer outage, name it with its evidence in each later agent's brief, and report it once.

A report that is an API error such as a rate limit or overload, or a cancellation the user did not ask for, is not a result.
Resume that agent by messaging it, or with `quest agent resume` for a headless one, so it keeps its context and checkout.
If it cannot be resumed, start a new one with the same brief plus its PR, checkout, and the token of any hold it took (shown by `quest status <pr>`), so it continues and keeps the hold.
While the error persists, such as a rate limit before its reset, resume and start nothing until it clears, and report it once.

Answer these requests at any point, without stopping running agents:

- "finish up": start nothing new, let running agents report, then clean up and write the final summary.
- "status": a compact list of each agent with its quest or PR, state, and how long ago it started or last reported.

Once every sub-agent has finished, remove each agent checkout `quest worktree status` lists with `quest worktree remove`, since Claude never removes a subagent's checkout; it refuses one with unpreserved work.
Remove other local worktrees and branches whose tip is the head of a merged PR; squash merges leave that tip off the base branch.
Leave the worktree you are running in and any holding uncommitted work or refused removal; list those in your summary.

Run each agent at an entry of `quest`'s ranked lists unless the repository's `AGENTS.md` names other models: as a native sub-agent on this session's harness, else through `quest agent`.
Run an entry that names an `advisor` through `quest agent`, passing `--advisor <model>` on its every start and resume, since no native sub-agent or delegated thread takes one.
Size each `/quest-iterate` you dispatch as a quest, by the work left on its PR, and name that size in its brief.
Start it on the PR's writer, the model of its first `Implementer:` line, at the entry `quest models <size> --writer <model>` prints; when that line names a writer A/B arm, as `(arm B, cohort advisor-2026-11, advisor claude-opus-5-5)`, it runs the model, effort, and advisor the line records, even after a resize, naming the arm, cohort, and advisor in its brief, and takes an effort the line leaves out from `quest models <PR size> --arm <arm> --cohort <cohort>` while that size and cohort run the arm, else from `--writer`; waiting out its usage limit so one model writes the whole PR; a PR whose writer no list names, such as `unknown` or a retired model, takes its size's first entry that can run.

`quest agent start` runs a headless agent on that CLI's own login, as its `--help` describes; start it as a background command in its own isolated worktree, so the harness reports its exit like a sub-agent's.
It exits 3 at the account's usage limit, or 4 when the CLI is logged out.
Tell the agent it cannot prompt, so it ends with its decisions and recommendations in its final reply, and that ending its turn kills its background commands, so it waits in the foreground.
Answer it in the background with `quest agent resume`, passing the same options, worktree, session id, and the answer.
Stop one with `quest agent stop <worktree>`, and each you started that still runs before you finish; `--all` would stop other sessions' agents too.

## Questions

Open each prompt with the context to answer it without opening the quest or PR: what the work is, the problem it hit, and what each option would change.
Name and explain anything the agent or its PR introduced, such as a new term, file, check, or credential, since the user may not have followed it.
Then give your recommendation and ask synchronously with a blocking interactive question tool when available and allowed in the current mode.
Recommend in every prompt, a multiple-choice list included, and give a one-line reason for each option you would leave out.
An answer such as "whatever you recommend" picks your recommendations; act on them without asking again.
Do not use asynchronous question tools.

A dialog for a decision, plan, or follow-up offers concrete choices and keeps one option for "Explain it first", which walks the user through the problem, current behavior, and each choice's trade-offs, then asks again without it.
A `Waiting` decision is asked as its choices and an action as a step only the user can take.
Write a `Waiting` decision as a `Maintainer:` item holding the question, with its choices in a nested list, one bullet each written `label` or `label - description`, and exactly one label ending in `(Recommended)`; write a step only the maintainer can take as `Maintainer (action):`, or `Maintainer (PC):` when only at one of their computers.
A dialog for a step only the user can take offers, in this order: the agent taking it, such as by driving the browser, when it plausibly can; "Done / I'll do it now"; "Not at my PC (defer)", which keeps the wait and skips it for the session; and "Drop the wait", which a tool holding fewer options leaves to the user's typed answer.

If no blocking tool is available, or it returns without an answer, put the question and numbered choices in your final reply and end the turn.
Resume when the user answers; do not bury the question in a progress update or wait with sleeps or timed polls.
Silence, elapsed time, and a preselected recommendation are not answers or approval.
Do not advance the interview or act on an unanswered choice.
Already authorized background work may continue while the foreground waits.

Honor explicit instructions to proceed unattended within their scope; do not ask a question and then silently choose its answer.

## Prompting

Follow this when writing instructions for other agents: `AGENTS.md`, `CONTRIBUTING.md`, skills, plans, reviews, and delegation briefs.
Models are trained on outputs, not prompts, so instructions they write drift into slop: understate, and expect to cut half of a draft.

- Keep always-loaded files light. Put area-specific context in nested `AGENTS.md` files, path-scoped rules, or skills, and say each rule once: models resolve contradictions arbitrarily, which costs more than a missing detail.
- Make sure each harness loads the file: Claude Code skips `AGENTS.md` when a `CLAUDE.md` sits at or above the working directory, so have that `CLAUDE.md` import it with an `@` path relative to itself, such as `@AGENTS.md` beside it, rather than ask in prose.
- Steer away from mistakes agents actually make. Don't document the repository; its code and docs already do.
- State the goal, its reason, constraints, and observable outcome. Don't over-prescribe steps or code, since the facts evolve; recommendations are welcome.
- Separate settled decisions from recommendations and open questions.
- A delegation brief gives the task and its context, such as the quest or PR and the user's picks, the permitted scope, and the expected result; it leaves repository rules to that repository's own instructions instead of restating them. A standing instruction to delegate makes models over-spawn; say when delegating pays instead.
- Give a skill one job and a description that opens with when it should and should not run, in the words a request would use. Put its key instructions first, since a harness may keep only a skill's start after compaction.
- Scope each rule to the case that prompted it; one failure rarely justifies a universal one. Write it plainly, without capitals or emphasis, and as "ask before X" rather than "never X" when X has exceptions: current models take "never" as absolute. Name the routine steps that need no approval, since a broad approval list makes models hold back. A rule with no exceptions belongs in a hook or check.
- Before adding a rule, try to delete or consolidate one instead. Delete lines whose reason is gone: fixed in code, enforced by a hook or check, or written for older models, such as telling agents to keep going, think harder, or read every doc first.
- Before changing agent instructions, check the official guidance: [Claude memory](https://code.claude.com/docs/en/memory), [Claude best practices](https://code.claude.com/docs/en/best-practices), [Claude skills](https://code.claude.com/docs/en/skills), [Claude prompting](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices) and its page for each model, [Codex AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md), [Codex skills](https://learn.chatgpt.com/docs/build-skills), [Codex prompting](https://learn.chatgpt.com/docs/prompting), [the newest GPT model](https://developers.openai.com/api/docs/guides/latest-model), [Agent Skills](https://agentskills.io/specification), and [agents.md](https://agents.md).
