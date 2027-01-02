# Own a pull request

Before pushing to an existing PR, a session runs `quest pr hold` to check
the PR and usually take a hold:

```sh
quest pr hold 128            # add quest:active, printing a hold token
quest pr hold 128 --takeover=starter # take a starter-held draft without editing its body
quest pr hold 128 --takeover=ended # take your own hold once its session is proven ended
quest pr hold 128 --interrupt-queue # take a PR the merge queue is testing, once the user asks to cancel its build
quest pr handoff 128         # print the token for another session, which then runs:
quest pr hold 128 --token <token>
quest pr hold 128 --checkpoint "pick a retry policy" # save unfinished work and hand it back
quest takeover 128 # continue a cleared contributor PR on a branch of your own
quest pr ready 128      # drop "Waiting", mark it ready, release the hold, and land it if nobody must pick it
quest pr ready 128 --keep-hold # only mark it ready, keeping the hold
quest pr release 128    # hand it back
quest pr land 128 <sha> # prints queued, armed, or merged and the head SHA
```

Taking a hold turns GitHub's auto-merge off, so a push cannot land by itself.

Quest keeps each agent session's token under
`$XDG_STATE_HOME/quest/session-holds/`, so the session never passes its own.
`--token` acts on a hold handed over by another session, or taken outside an
agent session, where no session can be told apart. After `quest pr handoff`,
this session acts on the hold only with the token. A Claude Code session and its
sub-agents count as one session, so hand a hold off before a sub-agent uses it.

By default, `quest pr land <pr> <sha>` applies the automatic landing gates.
Pass `--pick` to record a maintainer's explicit pick of that head. Inside an agent
session, prefix the command with `QUEST_USER_ASKED=1` only when the user
explicitly asks for `--pick`, `--direct`, or `quest pr hold --interrupt-queue`.
Outside an agent session, these commands need no prefix.
`--direct` alone still applies the automatic gates.

The pick records who authorized landing independently of how
GitHub lands it. A `## Waiting` section refuses either, until `quest pr ready`
removes it. A coordinator's pick is also refused while the PR has
`quest:awaiting-pick`, while its files need a pick
([file gates](#file-gates)), and for
[what only a person may land](#what-only-a-person-may-land).
With ingest configured, successful picks queue for
`quest records flush` at `/ingest/merges`. Upload failures never block landing.

`quest pr ready` refuses while another session holds the PR. It works for a
starter that never took a hold on its draft, and on a PR already ready.

Before writing, `quest pr ready` runs the same quest and issue closure checks as
`quest pr land` on the fetched PR head and base. A `quest/*` branch must
delete or edit its quest if it existed at the merge base. Local edits do not
count. It also refuses a PR whose `## Caused by` section names a culprit
without an allowed finder. Landing repeats the checks.

On a base whose root holds `release-plz.toml` or `.release-plz.toml`, or whose
`quest.toml` sets `[repo] conventional_titles = true`, `quest pr ready` and
`quest pr land` (even with `--pick`) also refuse a title that is not a
[Conventional Commit](https://www.conventionalcommits.org/en/v1.0.0/), such as
`feat(api): add x`. The scope is lowercase. `conventional_titles = false` opts
out, and a value nothing can read counts as `true`. Only the live base decides,
never the PR. Branch syncs, release-plz releases, and bots' PRs, each from the
base repository itself, are exempt. Rename a PR with
`quest pr edit <pr> --title "<type>(<scope>): <summary>"`. `quest start` takes any
quest heading and only hints at the rename.

It refuses while an item under `## Waiting` still asks something of the
maintainer: a `Maintainer:` item, or one naming no party, not checked off as
`- [x]`. A PR with a settled `## Waiting` section is first marked ready, then labeled
`quest:awaiting-pick` (skipped when the base's `quest.toml` sets `[repo] decisions = "orchestrator"` and no dropped item is a `Maintainer (action):` or `Maintainer (PC):` step), and only then loses the section. Rerun it after a failure
at any step: the section or the label is still there, so the rerun does not land
the PR either. The label is no hold, and pushes keep it. `quest pr land --pick` removes it
when a person picks the PR, or they remove it on GitHub; `quest pr land`
refuses the PR while it is on.

### Dropped quests

A PR that changes only quest trees and documentation (`docs/`, root `*.md`)
and removes a quest waits for a person's `quest pr land --pick` (`quest_drop`),
even when the base sets `[repo] decisions = "orchestrator"`, unless each removed
quest is accounted for:

- An added quest moves it (the same name elsewhere) or splits it (`<quest>/...`
  or `<quest>-...`). Each added quest stands in for one removal. GitHub's own
  renames within a quest tree count as moves.
- It is the quest the PR's `quest/*` branch claims, or a `README.md` of an epic
  holding it, and the PR also changes documentation or adds a quest that stands
  in for no other. A claim that only deletes, even with the link edits `quest rm`
  makes, abandons its quest.

A retirement qualifies only when it deletes just its claimed quest on the
default branch and the backport it names has merged into the specified base.
Other verified review exemptions include promotions, syncs, and an unmixed
bot's PR. Review judges PRs that also change code.

### What only a person may land

`quest pr land` and [`quest-land`](../merge-queue.md) both refuse a PR,
until a person picks its head, when:

| Refusal | Why |
| --- | --- |
| `decisions_pending` | `## Review` contains [unrecognized content](pr.md), or `## Decisions` leaves a choice flagged by the body or the counted review unsettled. An entry settles an item by naming its `path:line`, or a code span or link around the path for a whole-file decision. It is a `Maintainer:` entry, or an `Orchestrator:` one when no `Ask first` gate tripped or the base's `quest.toml` sets `[repo] decisions = "orchestrator"`. Nothing in the body of an author who cannot push settles one. |
| `ask_first` | The review that counts attested a tripped `Ask first` gate (`plan_override`, `pivot`, `trust_boundary`, or `irreversible`), or attests none at all, as when none counts for the head or it is a contributor's. With `decisions = "orchestrator"`, `trust_boundary` and `irreversible` still do. |
| `breaking` | Its title marks a breaking change (`feat!:`), unless the base sets `decisions = "orchestrator"`. |

A person's pick is a comment whose first line is exactly
`Maintainer decision: land <40-character SHA>`, by an account that can push and
is no bot, with any reason on the lines below. `quest pr land --pick`
posts it before landing a head that needs one, and lands nothing if it cannot.
It picks that head and any the watcher proves it only
[regenerated](../merge-queue.md#signals-that-hold-a-head) from it, and no later push. It clears these
three refusals alone, never a missing review of the current head, a security
pass, a `## Waiting` section, or a [signal](../merge-queue.md#signals-that-hold-a-head).

A landing comment never clears a [file gate](#file-gates).

For an urgent hotfix or revert, a maintainer can run
`QUEST_USER_ASKED=1 quest pr land <pr> <sha> --allow-unreviewed`. It records
`Maintainer decision: land unreviewed <sha>` to waive missing review coverage
for that head. This flag implies a manual pick and requires `QUEST_USER_ASKED=1`
even in a human terminal. The command refuses it on a
[protected head](../review/protected-paths.md). The queue
also ignores the override if a regenerated head is protected.

The first two never apply to a PR no review judges, as long as it comes from the
repository itself and touches no `protected_path` file:
a valid `quest-park/*` or `retire/*` one, a `quest-sync/*` one between the
branches the base's `quest.toml` names, and a bot's whose branch GitHub's push
activity shows only that bot pushed.

### File gates

What a PR changes can need a pick by itself. `quest pr ready`, `quest pr land`,
and [`quest-land`](../merge-queue.md), its recovery included, refuse it, and
`quest next` returns `ask_human` with the same code:

| Refusal | The PR |
| --- | --- |
| `protected_path` | changes a file under `.github/workflows/` or `.github/actions/`, or a `CODEOWNERS` GitHub reads (root, `.github/`, or `docs/`) |
| `repo_decisions` | changes `[repo] decisions` or `[repo] review` in the root `quest.toml`, or leaves either unreadable. Other `quest.toml` edits need no pick |
| `agent_rules` | changes agent instructions, skills, or context, or Quest's own hook, prompt, and landing-gate sources (`INSTRUCTIONS` in `packages/core/src/paths.ts`) |
| `quest_drop` | [drops a quest unfinished](#dropped-quests) |
| `destructive_migration` | drops or truncates stored data in a migration, or has one whose diff GitHub omits |

Both sides of a rename count, and a file list GitHub cuts short refuses too. No
landing comment, `Orchestrator:` entry, or `decisions = "orchestrator"` clears
one, and only `quest_drop` has exemptions. A writer reviews the files and runs
`quest pr land <pr> <sha> --pick`, which clears that exact head.
The [watcher](../merge-queue.md) can retry that pick only with evidence of
the separate authorization. A direct GitHub queue entry alone provides none.

### Checkpoint unfinished work

`quest pr hold <pr> --checkpoint <waiting>` saves what a session cannot
finish. It commits tracked and staged changes, refusing while an untracked file outside `.tmp/`, which may be a secret or someone else's
work, is neither added nor ignored. It then turns auto-merge off, makes the PR a
draft, pushes, adds `<waiting>` to the body's `## Waiting` (as `Maintainer:` unless it names a party, which a path in the checkout never does),
and releases the hold. A question for the maintainer may carry its choices as bullets on the lines below, one label ending `(Recommended)`,
which `/quest-afk` needs to decide it. When only the pre-push hook's checks refuse the push, it
retries once with `QUEST_DRAFT_CHECKPOINT=1`, and never for a secret, credential,
or policy refusal. A push that stays blocked keeps the commits local, and a commit a hook
refuses keeps the changes in the worktree. Either says so in `## Waiting` and exits 1. Without a token it refuses a PR its queue is testing. `--remote` names the head's remote when it is not
`origin`.

### Take over a contributor's PR

`quest takeover <pr> [--branch <name>] [--remote <name>] [--token <id>]` continues a contributor's PR once a writer commented
`Maintainer decision: takeover` and the [security pass](../review.md#review-a-contributors-pr)
is `clear` (or `exempt`) on that exact head and body. It checks the head out in a worktree under
`.worktrees/` or the configured worktree root, pushes it to a branch of yours (default `takeover/pr-<number>` on `origin`, retrying past failed checks as a checkpoint does), opens a draft PR whose body credits the
author and carries a [`Supersedes:`](../pull-requests.md#supersede-a-pull-request) line, links it on
the original, turns the original's auto-merge off, and releases its hold. It refuses an original that lands or moves meanwhile. The contributor's `## Waiting`,
`## Decisions`, `## Review`, `## Models`, and `Supersedes:` lines are stripped (hidden `Supersedes:` lines are refused). Give the replacement its own `Size:` and copy over the decisions flagged by the writer’s review.

### Land without a pick

Once the PR is ready and its hold released, `quest pr ready` lands the head as
`quest pr land` does and prints `queued`, `armed`, or `merged` with
the SHA, when all of these hold. Otherwise it prints `not landed: <why>`, exits
0, and leaves the PR for a pick.

- You and its author can push to the base repository, whose `quest.toml` does
  not set `[repo] auto_merge = false`.
- It is one of three kinds:
  - a `quest/*` branch whose quest the base has;
  - a `quest-plan/*` or `quest-import/*` branch that only adds quests, each
    sized one either named by its path in a `Maintainer:`, `Triage:`, or (when
    the base sets `[repo] decisions = "orchestrator"`) `Orchestrator:` entry of
    the PR's `## Decisions`, or (on `quest-plan/*` only) carrying a
    `Maintainer:` decision in its own `## Waiting`, with no plain `Maintainer:`
    wait on `quest-import/*` (where `quest check` refuses them), and whose
    `## Decisions` has no `Agent:` or `AFK:` entry (or
    `Orchestrator:` entry on a maintainer-decides base unless it cites a flagged
    `## Review` location when the review attests no Ask first gate tripped)
    left to [settle](pr.md#settle-a-decision);
  - a `quest-park/*` branch that changes one quest, only to add `## Waiting` or
    `## Scheduled` and name its `parked/<path>` ref (a `Parked:` line must pin the
    draft's head), keeping every `Maintainer:`
    wait it had, with one
    `Supersedes: #<draft> (head <sha>)` line in its body naming an open draft on
    that quest's branch, still at that head.
- It is mergeable, unheld, not queued or armed, and nobody took it out of the
  queue, or turned off its auto-merge, even an agent: who meant to stop it
  cannot be told apart. No check failed. Any may still run when the base has a
  merge queue or `quest land`, and otherwise only those it requires, since
  landing waits for no other. A base that requires none also needs one reported
  and every PR workflow expected for its files to have reported, except for a
  `quest-park/*` PR.
- A `quest review` of this exact head passed (`current` status; `diff-identical` and regenerated heads require `quest pr land`), except for a valid `quest-park/*` PR, which needs no review. When review coverage is required, it must attest that no
  [`Ask first` gate](../review.md) was tripped (under
  `[repo] decisions = "orchestrator"`, `trust_boundary` and `irreversible` gates still block here),
  with no decision flagged there or listed in the PR's `## Review` unless
  settled by `Maintainer:` or `Orchestrator:` entries naming each `path:line` or a
  code span or link around the path for a whole-file decision when the review
  attests no Ask first gate tripped or on an orchestrator-decides base.
- Nothing is open on it: no `## Waiting` (even one this call just dropped,
  unless the base sets `[repo] decisions = "orchestrator"` and no dropped wait
  was `Maintainer (action)` or `(PC)`), `quest:awaiting-pick`, `AFK (unsure)`,
  review lock, requested change, signal, or review thread the base requires
  resolved.
- It trips no [file gate](#file-gates): it changes no `.github/workflows/`,
  `.github/actions/`, `CODEOWNERS`, `[repo] decisions` or `[repo] review` in
  `quest.toml`, or agent instructions, skills, or context (`AGENTS.md`,
  `CLAUDE.md`, `GEMINI.md`, `REVIEW.md`, `VISION.md`, `SKILL.md`, `AGENTS.override.md`,
  `.claude/settings.json`, `.claude/settings.local.json`, `.claude/`, `.agents/`, `.codex/`, and `.gemini/`
  rule/skill directories, `packages/cli/assets/{CONTEXT.md,context/,skills/}`, or a
  Quest source `INSTRUCTIONS` in `packages/core/src/paths.ts` lists),
  does not [drop a quest unfinished](#dropped-quests),
  and no migration drops a table or column, truncates one, or has an unread diff
  (when GitHub omits `patch`), and (unless `[repo] decisions = "orchestrator"`)
  its title marks no breaking change (`feat!:`).
- Its merge method is not in doubt: the base has a merge queue or `quest land`,
  or the repository allows a single method.

The PR's own build never lands it, so run an installed `quest`.

## Hold tokens and fork PRs

A taken PR carries the `quest:active` label while an agent works on it.
Sessions often share a GitHub account, so taking it prints a hold token: the
ID of the timeline event that added the label. Every command refuses while a
`quest:active` label it holds no token for is on the PR; a draft its starter still holds, one without a
`## Waiting` section (unless `quest pr hold --takeover=starter` is passed); and a merged or closed PR, since a push after
the merge brings the branch back. `quest pr hold` also refuses a PR its merge queue, GitHub's or `quest land`'s, is
testing, since working on it cancels the build, unless a check on its head failed or, when the user asks to cancel
the build, `--interrupt-queue` is passed. `quest pr release` alone works on a merged or
closed PR, and counts a label already off the PR as released, with a warning. The refusal names the holder's label and
age, never its token, so a refused session is not handed the means to carry
on. That is a prompt to stop, not a lock: `quest pr status` still shows the token,
for whoever the user asks to release a stale hold.

GitHub records no event for adding a label already on the PR, so two sessions
adding it at once see the same token. Each therefore also posts a comment
opening with `<!-- quest:hold <nonce> -->`, whose nonce names that token. The
earliest claim from an account with write access wins. The other session
deletes its own claim and stops. Releasing or landing deletes the winner's, and `quest wait`
ignores them. A take that failed midway is finished by running `quest pr hold`
again in the same session.

With ingest configured, `quest start` and `quest pr hold` record which session
holds the PR and post it to Kixel Quest. Once that session's process is gone,
`quest records flush` on its host says so, until the session is resumed. `quest pr hold --takeover=ended`
then takes the hold, voiding the old token and naming the previous session and
host, whose checkout may hold unpushed work. It refuses, with the reason, a hold
that is not yours both on GitHub and by its ingest token, and any end it cannot
prove: a shared Codex app server, Antigravity, Windows, a sandbox, a server
without the data, or a host without an ingest token.

On GitHub, an author without upstream write access can run `quest pr hold`
on their own fork PR without a token. It still checks whether the PR is open and unheld, then
reports the skip on stderr and prints no token. The author can edit the body
once decisions are settled and run `quest pr ready` without a token. An author
with triage access can still set `quest:awaiting-pick` when clearing a settled
`## Waiting` section that needs a maintainer’s pick. There is
no hold to release, so fork sessions must coordinate before editing a shared
PR. A contributor's review can still be recorded, with the upstream
review status left to a maintainer.

## Landing with `quest pr land`

`quest pr land` takes no label: the head-pinned auto-merge or merge-queue entry
it creates is the queue signal, so a queued PR shows no hold. It refuses while
another session holds the PR, and releases this session’s hold after the checks pass. It needs the full 40-character
head SHA and refuses once the head moves, or while any check on it that
counts in `quest pr status` failed, required or not, naming each; required
pending checks do not block. Without `--pick`, automatic landing also refuses
when the base sets `[repo] auto_merge = false`, when GitHub reports
`changes_requested`, when an optional check is still running on a base without a
queue, or when an ungated base has a PR workflow matching the PR's changed files
whose checks have not reported yet (unless it is a `quest-park/*` PR).
Disarm an existing auto-merge request and pick again if its head differs or
cannot be verified, or if the Quest-managed queue needs a missing head pin.
It also refuses a head that fails `quest check --no-stubs --base <base> --branch
<head branch>`, which it runs on git objects it fetches, so nothing from the
head runs, and ignores findings the base or the head's merge base with it
already has in a list entry or line the head left unchanged, so being behind
the base adds none, while an entry the head edits owns its findings. It also
refuses a head whose `quest.toml` fails the check `--no-stubs` skips, read the
same way; run a `quest` the PR
cannot modify, since the head's own build could skip the check. A head without
quests skips it when the base or its merge base has none, and one whose quest
documents cannot be read is refused. While the base requires an approval the PR lacks, such as an
online reviewer's that a ruleset requires (GitHub's review decision is
`review_required`, or `changes_requested` with `--pick`), it only arms auto-merge, which waits
for the approval, and refuses where nothing would wait, since an admin's token
would merge or enqueue past the requirement.
It also refuses while a [signal](../merge-queue.md#signals-that-hold-a-head) holds the head,
naming each. Before a PR from a quest's branch lands on another base, such as
one `quest start --base` opened, it opens that quest's retirement PR from
`retire/<quest branch>` into the default branch, built on its tip and only
deleting the quest in whichever quest tree on that tip holds it, or reuses the
open one, and lands only once that PR is listed open, since it holds the claim
after GitHub deletes the quest's branch. If deleting the quest would break
`quest check`, fix the reported links on the default branch before landing
the backport. Keep the retirement PR open until it merges. Closing it early
can release the claim. It refuses a retirement PR until the
PR its body names merges into another base. Kixel Quest's merge tap refuses
both kinds of PR, and its queue never picks one on its own, leaving them to
`quest pr land`. A head is protected when its change from its merge base with the
base touches a [protected path](../review.md#protected-paths) or reaches GitHub's 300-file
compare limit. Every non-exempt head lands only once the newest `quest review`
status, by when it was set, that a user with write access set on that head or on
another of the PR's commits with an identical diff from the base, its target the
diff from the head's merge base, passes. Protected heads disallow exemptions and
`--allow-unreviewed` (two-seat review for guarded paths and contributors is
enforced by `quest review` itself). So any push after the last review that changes the
diff, a person's or a helper's, waits for a new round.
It enables auto-merge bound to that SHA, or merges at once when nothing is
left to wait for. `--squash` or `--rebase` picks the method, and it refuses one
the repository disallows; otherwise it uses the only method the repository
allows, or else a merge commit, and refuses when merge commits are off and more
than one method remains. On a base that requires the `quest land` check, it
queues the PR for [`quest-land`](../merge-queue.md#the-watchers-own-queue) instead, with
auto-merge in the named method, or else squash, or else any method the
repository and the base's rulesets both allow. That request only signals the
queue; `quest-land` applies its own method.
On a base with GitHub's merge queue, which applies its own method, it enqueues
that head, or arms auto-merge bound to it while required checks may still be
pending. The queue builds each PR on the current base, so a head behind it is
enqueued as is. When GitHub refuses to enqueue the head, such as after the
base moved into a conflict, the command fails: fix the PR, for example with
`/quest-iterate`, and land it again.
On a base with neither the `quest land` check nor a merge queue, it refuses
while repository auto-merge is disabled. Follow the repository’s own landing
instructions in CONTRIBUTING.md or AGENTS.md, such as its label queue; never
retry with `--direct` unless the user asks. `--direct` merges such a head at
once, pinned to its SHA, without waiting for pending required checks (automatic
landing still refuses running optional checks and unreported PR workflows
without `--pick`), so wait for checks to pass before landing.
On such a base, it also compares the live base against that head and refuses a
head that is behind or diverged: merge the base, rerun the repository's checks,
and land the new head. This is a preflight check; GitHub can still move the base
between that comparison and its head-pinned merge mutation. A PR that leaves
the queue unmerged shows why under `landing-stopped` in `quest pr status`.
GitHub keeps auto-merge across a writer's push, so disable it before pushing
to the PR; `quest pr status` and `quest wait` report a head that moved since.
The commands accept the same PR argument and authentication as
`quest wait`, and exit 0 when done, 3 when refused, 2 for invalid arguments,
and 1 for other failures.
