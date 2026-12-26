# Own a pull request

Before pushing to an existing PR, a session runs `quest iterate` to check
the PR and usually take a hold:

```sh
quest iterate 128            # add quest:active, printing a hold token
quest iterate --takeover 128 # take a starter-held draft without editing its body
quest iterate --takeover-ended 128 # take your own hold once its session is proven ended
quest iterate --interrupt-queue 128 # take a PR the merge queue is testing, once the user asks to cancel its build
quest iterate 128 <token> --hand-off # before giving the token to another session
quest iterate 128 <token> --checkpoint "pick a retry policy" # save unfinished work and hand it back
quest takeover 128 <token>   # continue a cleared contributor PR on a branch of your own
quest ready 128 <token>      # drop "Waiting", mark it ready, release the hold, and land it if nobody must pick it
quest ready 128 <token> --no-land # only mark it ready, keeping the hold
quest release 128 <token>    # hand it back
quest merge 128 --land <sha> # prints queued, armed, or merged and the head SHA
```

Taking a hold turns GitHub's auto-merge off, so a push cannot land by itself.

Pass `--auto` to `quest merge` for a coordinator auto-merge pick. A user pick
defaults to manual. This records how the PR was picked, independently of how
GitHub lands it. A coordinator's pick is also refused while the review that
counts flagged decisions (`decisions pending`) that `## Review` does not list
or no `Maintainer:` entry in `## Decisions` settles, and always when the PR's
author cannot push; a user pick still lands it. A PR that only parks a quest
(`quest-park/*`) skips this. One `Maintainer:` entry is enough here; `quest next`
still asks `flagged_decisions` until an entry names each item's `path:line`. With ingest configured, successful picks queue for
`quest records flush` at `/ingest/merges`. Upload failures never block landing.

`quest ready 128` without a token refuses while any session holds the PR, for a
draft its starter reviewed without taking a hold. It works on a PR already
ready.

Before writing, `quest ready` runs the same quest and issue closure checks as
`quest merge --land` on the fetched PR head and base. A `quest/*` branch must
delete or edit its quest if it existed at the merge base. Local edits do not
count. It also refuses a PR whose `## Caused by` section names a culprit
without an allowed finder. Landing repeats the checks.

A PR with a `## Waiting` section is first marked ready, then labeled
`quest:awaiting-pick`, and only then loses the section. Rerun it after a failure
at any step: the section or the label is still there, so the rerun does not land
the PR either. The label is no hold, and pushes keep it. `quest merge` removes it
when a person picks the PR, or they remove it on GitHub; `quest merge --auto`
refuses the PR while it is on.

### Checkpoint unfinished work

`quest iterate <pr> [token] --checkpoint <waiting>` saves what a session cannot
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

`quest takeover <pr> [token]` continues a contributor's PR once a writer commented
`Maintainer decision: takeover` and the [security pass](../review/contributors.md)
is clear on that exact head and body. It checks the head out in a worktree under
`.worktrees/`, pushes it to a branch of yours (retrying past failed checks as a checkpoint does), opens a draft PR whose body credits the
author and carries a [`Supersedes:`](supersede.md) line, links it on
the original, turns the original's auto-merge off, and releases its hold. It refuses an original that lands or moves meanwhile. The contributor's `## Waiting`,
`## Decisions`, and `## Models` are left out, so give the replacement its own `Size:`.

## Land without a pick

Once the PR is ready and its hold released, `quest ready` lands the head as
`quest merge --land --auto` does and prints `queued`, `armed`, or `merged` with
the SHA, when all of these hold. Otherwise it prints `not landed: <why>`, exits
0, and leaves the PR for a pick.

- You and its author can push to the base repository, whose `quest.toml` does
  not set `[repo] auto_merge = false`.
- It is one of three kinds:
  - a `quest/*` branch whose quest the base has;
  - a `quest-plan/*` or `quest-import/*` branch that only adds quests, each
    sized one either named by its path in a `Maintainer:` or `Triage:` entry of
    the PR's `## Decisions`, or carrying a `Maintainer:` decision in its own
    `## Waiting`, and whose `## Decisions` has no `Agent:` or `AFK:` entry;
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
  landing waits for no other. A base that requires none also needs one reported,
  except for a `quest-park/*` PR.
- A `quest review` of this exact head passed, attesting that no
  [`Ask first` gate](../review.md) was tripped, with no decision flagged there or
  listed in the PR's `## Review`. A `quest-park/*` PR skips only this.
- Nothing is open on it: no `## Waiting` (even one this call just dropped), `quest:awaiting-pick`, `AFK (unsure)`, review lock, requested
  change, signal, or review thread the base requires resolved.
- It changes no `.github/workflows/`, `.github/actions/`, `CODEOWNERS`, or
  `quest.toml`, its title marks no breaking change (`feat!:`), and no migration
  drops a table or column or truncates one.
- Its merge method is not in doubt: the base has a merge queue or `quest land`,
  or the repository allows a single method.

The PR's own build never lands it, so run an installed `quest`.

A taken PR carries the `quest:active` label while an agent works on it.
Sessions often share a GitHub account, so taking it prints a hold token: the
ID of the timeline event that added the label. Every command refuses while a
`quest:active` label it holds no token for is on the PR; a draft its starter still holds, one without a
`## Waiting` section (unless `quest iterate --takeover` is passed); and a merged or closed PR, since a push after
the merge brings the branch back. `quest iterate` also refuses a PR its merge queue, GitHub's or `quest land`'s, is
testing, since working on it cancels the build, unless a check on its head failed or, when the user asks to cancel
the build, `--interrupt-queue` is passed. `quest release` alone works on a merged or
closed PR, and counts a label already off the PR as released, with a warning. The refusal names the holder's label and
age, never its token, so a refused session is not handed the means to carry
on. That is a prompt to stop, not a lock: `quest status` still shows the token,
for whoever the user asks to release a stale hold. When two
sessions add the label at once, the first added keeps the PR; GitHub records no
event for adding a label already on the PR, so two takes in the same moment
are not told apart.

With ingest configured, `quest start` and `quest iterate` record which session
holds the PR and post it to Kixel Quest. Once that session's process is gone,
`quest records flush` on its host says so, until the session is resumed. `quest iterate --takeover-ended`
then takes the hold, voiding the old token and naming the previous session and
host, whose checkout may hold unpushed work. It refuses, with the reason, a hold
that is not yours both on GitHub and by its ingest token, and any end it cannot
prove: a shared Codex app server, Antigravity, Windows, a sandbox, a server
without the data, or a host without an ingest token.

On GitHub, an author who cannot label their own fork PR can run `quest iterate`
without a token. It still checks whether the PR is open and unheld, then
reports the skip on stderr and prints no token. The author can edit the body
once decisions are settled and run `quest ready` without a token. There is
no hold to release, so fork sessions must coordinate before editing a shared
PR. A contributor's review can still be recorded, with the upstream
review status left to a maintainer.

`quest merge` takes no label: the head-pinned auto-merge or merge-queue entry
it creates is the queue signal, so a queued PR shows no hold. It refuses while
any session holds the PR, so release your own hold first. `--land` needs the full 40-character
head SHA and refuses once the head moves, or while any check on it that
counts in `quest status` failed, required or not, naming each; pending checks do not block.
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
`review_required` or `changes_requested`), it only arms auto-merge, which waits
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
`quest merge`. A head is protected when its change from its merge base with the
base touches a [protected path](../review/protected-paths.md) or reaches GitHub's 300-file
compare limit. A protected head lands only once the newest `quest review`
status, by when it was set, that a user with write access set on that head or on
another of the PR's commits with an identical diff from the base, its target the
diff from the head's merge base, passes. So any push after the last review that
changes the diff, a person's or a helper's, waits for a new round.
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
once, pinned to its SHA, without waiting for pending checks, so wait for them
to pass before landing.
On such a base, it also compares the live base against that head and refuses a
head that is behind or diverged: merge the base, rerun the repository's checks,
and land the new head. This is a preflight check; GitHub can still move the base
between that comparison and its head-pinned merge mutation. A PR that leaves
the queue unmerged shows why under `landing-stopped` in `quest status`.
GitHub keeps auto-merge across a writer's push, so disable it before pushing
to the PR; `quest status` and `quest wait` report a head that moved since.
The commands accept the same PR argument and authentication as
`quest wait`, and exit 0 when done, 3 when refused, 2 for invalid arguments,
and 1 for other failures.
