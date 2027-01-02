# The quest log

Quests are Markdown files in a tree under `quest/`. This page covers how the
tree is laid out and the commands that rank, claim, check, and move quests.

## Layout

```text
quest/
  README.md           # The roadmap
  m0/
    README.md         # The first milestone
    export.md         # Ready
    download.md       # Required: export.md
    reports/
      README.md       # Reports (group only)
      csv.md          # Ready
    import/
      README.md       # [S] Verify the round trip (waits for parse.md)
      parse.md        # Ready
```

Use each `##` section heading once per document. Keep `Role`, `Hosts`, `Waiting`,
`Scheduled`, `Required`, `Closes`, and `Related` to lists. Put free-standing
paragraphs, code blocks, and subheadings in `Goal` or `Plan`.

Folders are **epics**. Directory membership defines their children. A README
lists only external blockers, which also hold back its descendants.

Below a milestone, an unsized title like `# Reports` only groups children.
For work left after the children merge, write the final task in the README's
Goal and Plan and size it immediately, for example `# [S] Verify the round trip`.
Count only that task. It becomes eligible after the last child merges and
all other blockers clear. Keep the root and milestone READMEs unsized.

The top folders
are **milestones**, priority buckets run in path order, each run of digits by
value: `m0`, `m1`, ..., `m10`, or release names such as `0.22.0`, `0.22.x`,
`0.23.0`. Names sort as text otherwise, so `backlog` comes before `m0`; pick
names that sort in the order the work should run. Milestones gate nothing, a
release included; they rank ready work.

When finishing the last child, keep a sized README for its own PR. Remove
an empty grouping README with the last child. Root and milestone READMEs stay.

`quest-land` removes an emptied grouping README by default
(`[land] prune_empty_epics` in `quest.toml`). Before enabling it on a base
branch, size every epic README there that holds a final task of its own, or opt
out.

When a quest is complete, its PR removes the plan and the links that depended
on it, so the quests that required it can become ready. A PR that leaves work
rewrites the plan to what remains. Finishing a milestone does not
delete it, so a PR that finishes one (its folder holds no other quest and its
README has no `Required` left) removes the links to that milestone too;
`quest check` flags any it misses. `quest rm` retires an empty one. The
finished plan stays in Git history, beside the code that completed it.

Work is taken through an open change on the forge. On GitHub, a draft PR
opened from the quest's branch, including from a fork, claims the work;
`quest start` opens one. These states stay out of the plan file.

## Prioritize ready work

`quest unblocked` ranks ready quests by milestone priority, descending number
of distinct transitive dependents, then path order, which compares numbers by
value so `m10` follows `m9`. Counts include
later milestones without moving their candidates ahead of earlier milestones.
Structural root, milestone, and epic membership does not add to the count;
real dependencies on an epic still reach its remaining work. Other prerequisites
may remain for a dependent after the selected quest finishes. A ready quest
with a `## Waiting` item on it or an epic above it is left out, since nobody
can finish it until that wait clears; `quest unblocked <path>` names each item
as a `Waiting:` line, and `quest waiting` lists each item under the quest or
epic that holds it.

```console
$ quest --root examples/export unblocked
1	quest/m0/export.md

$ quest --root examples/export unblocked --json --limit 1
[{"path":"quest/m0/export.md","dependents":1,"hosts":{"os":[],"arch":[],"nix":false},"size":"S","role":"code","arm":null,"cohort":null,"models":[{"harness":"claude","model":"claude-opus-5-6","effort":"medium"},{"harness":"codex","model":"gpt-6.3-astra","effort":"medium"}]}]
```

Given a path, `unblocked` shows what blocks that quest instead. It prints them
on stdout, with an explanation on stderr; no blockers means no stdout. It exits zero for both
ready and blocked quests; a nonzero exit means the command failed.

Each plain output line contains the count, a tab, and the path. `--json` prints an ordered array, including `[]`
when no quests are ready, and gives each quest the `hosts` its `## Hosts`
section names as `{os, arch, nix}`, the `size` whose list ranks it, its `role` (`code` by default, or `advice` from `## Role`), its writer A/B `arm` and
`cohort`, and the ranked `models` that run it, as [Route work by size](routing.md)
describes (`quest schema unblocked` prints its fields); `--limit <count>`
requires a positive integer.
In `## Hosts`, put one token per bullet with an optional reason, such as
`- linux - needs namespaces`. Match any listed OS (`linux`, `macos`, `windows`)
and any listed architecture (`x86_64`, `aarch64`). Empty arrays allow any.
Add `- nix` to require Nix. Duplicate tokens, Windows-only with Nix, and a
list that shares no host with those of the epics above are invalid. Omit the section for portable work.
Invalid trees fail with diagnostics and no ranking.
`quest-run` uses the ranking unless you explicitly select work in another order.

`--unclaimed` ranks the fetched upstream default branch's tree rather than
your checkout, so a stale checkout cannot offer a finished or deleted quest.
It then drops quests someone already holds: the quest's branch on the
upstream repository, or an open PR from that branch in any repository, forks
included. A branch is free when its tip landed on the default branch through
GitHub or Kixel Quest's queue (see `quest start`). An open retirement PR
keeps a backport claimed even after GitHub deletes the original branch. It
lists each one it skips on stderr, a held waiting quest included (a
`--cleared` claim leaves its waits on the base until it lands), with its PR and
how long ago that PR was last active, so you can decide whether a stale claim should be taken over.
Claims by PR authors who cannot push to the upstream come last, grouped under
one line per contributor with their newest activity, so you can decide once
per author; where the reading token cannot see collaborator permissions, they
are listed with the rest.
On GitHub, the upstream is found by walking up the remote's fork chain while
each parent's default branch has `quest/README.md`. In a contributor's fork,
the upstream is the project it forked, and the fork's own branches and PRs
count too; a remote that fetches from upstream and pushes to a fork works the
same way. A fork whose parent keeps no quests is its own upstream, and so is a
private fork of a public repository, such as a security advisory's temporary
fork, whether the remote fetches from it or only pushes to it, so its sessions,
PRs, and reviews are never attributed to that parent. A failed
lookup, such as an expired token or a network error, fails the command rather
than picking a different upstream. `--remote` picks a remote other than `origin`.
Off GitHub, only branches are checked.
Neither form inspects outside conditions.

## Schedule work for a date

Work that must not start before a day, such as a yearly filing, says so in a
`## Scheduled` section holding one date, optionally followed by why:

```markdown
## Scheduled

- 2027-01-15 - the filing window opens
```

Until that day on your local calendar the quest is blocked: `quest unblocked`
leaves it out, `quest unblocked <path>` names the date, and `quest start`
refuses it. On an epic or milestone README, the date holds back every quest
under it. A past date no longer blocks. `quest check` rejects anything but one
real `YYYY-MM-DD` date.

## Find what waits on you

A quest waiting outside the tree says so in a `## Waiting` section, one item
per condition, each opening with who acts and saying what kind of answer it
needs:

- `Maintainer:` with a nested choice list, one bullet marked `(Recommended)`,
  is a **decision**; each bullet is a choice, `label` or `label - description`.
- `Maintainer (action):` is an **action**, a step only the maintainer can take,
  and `Maintainer (PC):` one they can take only at one of their computers, such
  as a local login or a hardware check.
- Every other item, the outside party's such as `moq-dev/moq:` and a
  `Maintainer:` item without a choice list, is **prose**.

In quest files, omit checkboxes on open waits and delete settled waits.
Checkboxes belong in PR bodies. Use the maintainer labels above for decisions
and actions. `quest check` rejects aliases such as `Maintainers`, `Human`, `User`,
and `Owner`.

`quest check` rejects an item that names nobody, a maintainer qualifier other
than `(action)` or `(PC)`, a malformed choice list (one outside a plain
`Maintainer:` item, with fewer than two choices, without exactly one
`(Recommended)` ending a label, with an empty or repeated label, or a second
one in the same item), and any `quest-plan` reference in `## Goal` or
`## Waiting` (drop unready ideas and re-file an issue only once ready to
design; historical provenance in `## Plan` and `quest-plan/<slug>` branch
names stay allowed). Only that marker makes a nested list a choice list, so
checklists and detail lists stay prose.

```markdown
## Waiting

- Maintainer: which runner builds the Windows suite? GitHub-hosted runners bill per minute, and a self-hosted one needs a machine.
  - GitHub-hosted (Recommended) - no machine to keep up
  - Self-hosted - free minutes, but a Windows host to maintain
- Maintainer (action): open a Hetzner account; `GET /server` on the Robot API answers 200
- Maintainer (PC): plug in the capture card; `v4l2-ctl --list-devices` lists it
- moq-dev/moq: a release carries the VA-API bindings
```

A draft PR hands itself back to the maintainer with the same heading in its
body.

`quest waiting` lists every item from both, the maintainer's first, then by
milestone and the same downstream impact `quest unblocked` counts; a draft
ranks as the quest its branch carries. Each line gives the dependents, the
blocked quests the quest's own waits stall alone and jointly with other
waits, whether the quest is otherwise ready or still blocked, its path or the draft's URL, and
the item with a decision's choices; `--maintainer` keeps only the
maintainer's, `--no-pc` drops the `Maintainer (PC):` ones for a session away
from your computers, `--limit <count>` caps the output, `--remote <name>` picks
a remote other than `origin`, and `--json` prints an array, whose fields `quest schema waiting`
prints. Quest entries also carry `hosts` as in `unblocked --json`.
The `gates` field is `{alone, jointly}`, `problems` listing a draft's malformed choice lists as
`{line, message}`. Each wait is `{line, party, kind, text}`: a decision adds `choices:
[{label, description, recommended}]` and leaves its choice list out of `text`,
and an action adds `pc`. A draft's item that names no party is the
maintainer's prose, warning when it holds a choice list, and since `quest check` never reads PR bodies, a draft's
malformed choice list reads as prose with a warning, keeping `pc: true`
under `Maintainer (PC):` (so `--no-pc` still drops it) and `action: true` under
`Maintainer (action):` (so it stays human-only). Drafts come from
the upstream's open PRs, found as for `unblocked --unclaimed`; without the
remote, off GitHub, or when GitHub cannot be read, it lists the tree's items
and warns that drafts were skipped. `quest unblocked` names each such gating
wait on stderr: a dependent counts when every quest behind its `## Required`
links is ready but held back by a wait and it waits on nothing itself, so
nobody can move it until those waits clear (the held quests may still have
work of their own) unless its links relax to `## Related`. `/quest-run`
walks you through them.

`quest waiting --check` also flags stale references, reading each item's
text (a decision's question, not its choices) and link destinations: GitHub PRs
and issues (URLs, `owner/repo#N`, and bare `#N` in the outside party's
repository, else the upstream's) merged or closed, a draft's `/quest/...`
paths the upstream default branch deleted (not moved), and dates passed that a condition names with
`until`, `after`, `no earlier than`, or `before`. Each wait gains `evidence:
[{kind, ref, detail}]` (`pr-merged`, `pr-closed`, `issue-closed`, `quest-done`,
or `date-passed`), and plain output adds a column listing it. Evidence shows a
reference went stale, never that the whole condition cleared. It reads GitHub
(via [the configured read credential](pull-requests/github.md)) and fails instead
of skipping drafts.

## Claim a quest

`quest start` claims a ready quest so every claim is visible on GitHub:

```sh
quest start quest/m0/export.md
quest start --abort quest/m0/export.md
```

It pushes an empty claim commit, built on the upstream default branch, to the
quest's branch (its path without `.md`), then opens a draft PR
from it right away and prints the PR's URL. A checkout on the default branch,
such as the main clone, stays there: a second line prints the directory to
work in, the one matching where it ran, in a worktree on the claim's branch:
the one that already has the branch checked out, else a new one under
`.worktrees/` by default. Set `QUEST_WORKTREES_DIR`, or `worktreesDir` in
`$XDG_CONFIG_HOME/quest/config.json`, to use an existing
writable directory outside the main checkout. Quest creates a repository-specific
namespace beneath that directory so checkouts from different repositories do not
collide. The default branch is the one of the
repository the claim was pushed to, a fork's own. Any
other checkout switches to the claim on a new local branch, or fast-forwards
that branch if it is already checked out; when another worktree has the branch
checked out, the checkout stays as it is and the second line prints that
worktree's directory to work in. A local tip landed on the default or selected branch
(including by squash merge) restarts at the claim, keeping uncommitted changes.
Quest refuses commits past a merged PR's head before claiming. Other unlanded
work stays in place. Replay only the intended work onto the claim commit to
avoid merging divergent histories. A fork pushes to itself and opens the PR on its upstream, found
as for `unblocked --unclaimed`, so a fork with its own quests claims on
itself. It reads
readiness from the upstream default branch, not your checkout. It
fails on a tree `quest check` rejects, which can hide a blocker, and refuses a
blocked quest, a waiting one (a `## Waiting` item on it or an epic above it),
and one someone else holds; a rejected push means
another claimer got there first, and when two PRs race, the earliest open one
keeps the claim and the later one is closed. A branch left at a PR head that landed on
the default branch is replaced, with a lease on that tip. A branch named after the claim
branch's directory, such as `quest/m1/epic` for `quest/m1/epic/one`, or inside
it, refuses the claim, since git cannot hold both; the refusal names it and
whether it is a merged PR's head, and leaves it in place. A PR counts as merged
when GitHub marks it so, or when Kixel Quest's queue, or a `quest-land`
running as another App that posted its `quest queue` check on the head it
tested, closed it with its landing comment, at the head the queue tested or the
commit that landed, with that commit on its base; `quest review` reads a saved review's PR
the same way. Pass `--remote <name>` to use a remote other than `origin`. Off GitHub, it pushes the branch without a PR.

`--cleared` claims a waiting quest once you have verified every outside
party's wait on it and its epics has cleared, without first landing a PR that
deletes them; the claim's PR deletes them instead. It still refuses while any
`Maintainer` item remains, decision, action, PC step, or prose: only the
maintainer settles those, by deleting them on the default branch.

It also refuses a host that does not meet the `## Hosts` of the quest or of an
epic above it, unless `--force` is passed.

A quest [parked](pull-requests/park.md) by `quest pr park` names
its kept commits in a `Parked:` line of its `## Plan`. The claim then builds on
that commit instead of the base, which may have moved on, so merge the base
before continuing. Its PR links the parked one, and the `parked/*` branch is
deleted once the PR is open. It refuses when the branch is not at the commit the
line names, and starts from the base with a warning when the branch is gone.
`--abort` puts the branch back first. Deleting a parked quest leaves its
branch for you to delete.

`--base <branch>` builds the claim commit on that upstream branch instead, such
as a release or `stable` branch, and opens the draft PR against it, failing when
the upstream has no such branch. Readiness, the claim's branch, and the claim
check still come from the default branch, so a quest is claimed once whichever
branch it targets. Before that PR lands, `quest pr land` opens the deletion-only
PR retiring the quest on the default branch, whose open PR holds the claim once
GitHub deletes the quest's branch, and lands it only after that PR merges.

```sh
quest start --base stable quest/m2/port-fix.md
```

`--abort` deletes the remote branch, with a lease on its tip, and closes its
PR, only while the tip is still an empty commit on the branch its open PR
targets (the `--base` branch when given, else the default branch), or on the
parked commit it resumed. It leaves any local branch and worktree in place for
reuse or manual cleanup and prints what was deleted or closed remotely alongside
any local branch and worktree kept. A later `quest start` on the same base or
another `--base` reuses an untouched local checkout cleanly without discarding
uncommitted edits or local commits. Once work is pushed to the remote branch,
hand the draft back instead: a `## Waiting` section in its body marks it as
waiting on the maintainer. After an abort that stopped partway, run it again:
with the remote branch already gone, it closes the claim's draft PR.

When the checkout fails, the claim stands and is still recorded as the
session's. The error names the PR and how to continue or abort it.

`quest start` uses Git worktrees and initializes submodules recursively in a
new checkout. At the expected path, it reuses a detached checkout of the
same repository only at an ancestor of the target branch or an empty claim
on the base. An unrelated directory or another branch blocks checkout.
Before `git worktree remove <path>`, check for nested checkouts, including
ignored ones. Keep their parents even when Git reports a clean tree. Quest does not prune checkouts
or their build artifacts.

`quest start` exits 0 when done, 3 when it refuses (blocked, waiting, held, on
the wrong host, a branch in the way, or work on the branch), 2 for invalid arguments, and 1 for other
failures. On GitHub it
uses `GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`.

## Check a quest's PR

A PR from a quest's branch must leave that quest accurate. `quest check --base
<ref>` compares the working tree with its merge base with `<ref>`, and fails
only on what the PR introduces. A finding the merge base already had, such as
one a newer Quest's rule reports on a long-lived `release` branch, prints as a
`warning:` on stderr and exits 0. A finding counts as the PR's once the PR edits
the entry or line it points at. This covers the quest tree, the skill stubs,
root instructions, and `quest.toml`; without `--base`, `quest check` fails on
every finding except a missing stub beside others.

It also checks the PR's own quest, whose findings always fail. When the branch is a quest's path without `.md` (an epic's is
`quest/<path>/README`) and that quest exists at the merge base, the diff must
delete or edit it. A branch under `quest/` also may not add a quest document
(committed, staged, or untracked): file new work as a GitHub issue, and plan
quests on `quest-plan/*` or `quest-import/*`. A `quest-import/*` branch may not
introduce plain `Maintainer:` items in `## Waiting` (decisions or prose); settle
design choices during triage before writing the quest, and reserve
`Maintainer (action):` and `Maintainer (PC):` for genuine human-only steps. Moving a quest is no addition:
each added quest pairs with a deleted one Git detects it renamed, as `quest mv`
to a new name does, or else with a deleted one of the same file name (a README
by its directory's name), whatever its content, as `quest mv` or rolling a
recurring quest over to the next milestone does; a README in a new directory
holding one and a quest the base already has pass too.

On custom branches, the same restriction on new quests applies when the PR
also changes tracked files outside `quest/`. Local untracked files outside
`quest/` do not count until staged. Quest-only plans, initial adoption in a
repository without quests, and quests brought in from another parent during
a sync merge pass. The check exempts planning and automation branches under
`quest-plan/`, `quest-import/`, `quest-run/`, `quest-land/`, `quest-sync/`, and
`takeover/` from this restriction. A `revert-*` branch can restore the exact
quest file from before its last deletion on the base. Use `quest-sync/*`
for queued syncs, since a squash discards the second parent.

The branch defaults to the current one; `--branch <name>` names the PR's head
branch instead:

```sh
git fetch origin main
quest check --base origin/main --branch quest/m0/export
```

Fetch the PR base first. A stale ref can predate the claimed quest or make
quests already merged upstream look like additions. `quest pr land`
runs this on the head it lands. A merge queue's build can run it too; its
checkout is detached, so pass the PR's head branch, as the
[`queue-run`](github-actions.md#build-a-queue-candidate) action's `check-picks` does:
`quest check --base "$BASE" --branch "$head_ref"`. A GitHub Actions pull request
job, whose checkout needs the merge base (`fetch-depth: 0`), passes
`--base "origin/$GITHUB_BASE_REF" --branch "$GITHUB_HEAD_REF"`.

A `quest.toml` task gets the merge base in `QUEST_BASE`, which
[`quest test`](ci.md) sets only when diffing, so a full run checks everything.
It needs `cache = false`, since [the cache's digest](caching.md) leaves that
variable out:

```toml
[tests.quest-check]
tier = "pr"
cache = false
run = """
quest check ${QUEST_BASE:+--base "$QUEST_BASE" --branch "${GITHUB_HEAD_REF:-$(git branch --show-current)}"}
"""
```

A merge queue's detached checkout names no branch there, so this task skips the
check of the PR's own quest, which the queue build above runs.

The check is a floor, not a review: any edit to the quest passes, so reviewers
still judge whether a rewrite matches what remains.

Open each `## Closes` item with a GitHub issue link such as
`[#123](https://github.com/owner/repo/issues/123)`. List each issue once
across the whole tree. `quest check` rejects bare URLs, plain issue numbers,
PR links, and the section on an unsized epic README, which no PR finishes. For
split work, use the sized epic README or the final quest and cite the issue
under `## Related` elsewhere. `quest pr land` refuses a PR body with closing
keywords for an issue whose quest would survive the merge, including a move. It
also refuses a `quest/*` PR that finishes its quest without closing each issue
the quest owned, unless a remaining quest takes the issue over or the PR changes
only quests, as one abandoning its quest does.

`quest check --issues` also lists the upstream's open issues labeled `quest`
that no quest in the checkout mentions, oldest first, for you to close, plan, or
unlabel (pass `--remote <name>` to pick a remote other than `origin`). It reads GitHub and changes nothing, and what it lists fails no check:

```console
$ quest check --issues
quest: 214 documents ok
https://github.com/kixel-ai/quest/issues/1264	pr-merged https://github.com/kixel-ai/quest/pull/1263	Try the dashboards
```

The second column is what the issue links: `pr-merged`, `pr-closed` (unmerged),
or `pr-open` with the PR, `reopened` with when, `transferred` with where from,
or `unverified` when it links no PR or GitHub does not show the link. A merged PR
may only mention the issue, so read it before closing anything.

`quest check` reports missing or invalid skill stubs. Valid stubs from other
versions pass. A stub missing from a directory that holds others is only a
warning without `--base`, so upgrading to a release that adds a skill fails no
repository that has not rerun `quest init`. With `--base`, deleting one fails.
With stubs installed, the check fails if neither root
`AGENTS.md` nor `CLAUDE.md` has a line starting with `Quests: ` or naming
`` `quest context` ``. Without stubs, a repository with `quest/README.md` or
`quest.toml` gets a warning for the same omission, so a tree preserved by
`quest uninstall` can still pass. Until `quest init` restores the reference,
Quest skips context injection and session records. [Routing](routing.md)
still works.

A job that checks a PR with a binary
built from the base passes `--no-stubs`, since that binary's skills would
reject a PR that removes a skill, and its manifest parser a `quest.toml` in a
format it predates; with it, `quest.toml` goes unchecked,
and the PR's own binary checks them in its own `quest check`. This repository's merge queue and `quest pr land` do so, though `quest pr land` still
checks `quest.toml` itself, as [Own a pull request](pull-requests/own.md) describes.

A link into a submodule that is not checked out, as in a fresh worktree or
`actions/checkout` by default, resolves at the commit its gitlink pins when a
local git directory holds that commit, such as the main worktree's. Otherwise
`quest check` notes the submodule and skips its links rather than reporting
them broken.

## Find untriaged issues

Run `quest issues` to list open GitHub issues without the `quest` label.
Other labels are fine. The command reads the upstream default branch and open
PRs, including drafts. Use `--remote <name>` to select a remote other than
`origin`. No issues, labels, or PRs change.

Each issue appears in exactly one group, in this order of precedence.

- `ownedInBase` names the quest whose `## Closes` section owns the issue.
  Add the missing label even if an open PR also covers the issue.
- `coveredByPr` lists the remaining issues covered by open PRs. Leave these
  unlabeled so they return to triage if the last covering PR closes unmerged.
- `untriaged` lists the issues left to [triage](triage.md).

GitHub's closing references count. For writers, Quest also reads closing
keywords such as `Fixes #123` in PR bodies and `## Closes` in quests added or
edited on `quest-import/*` or `quest-plan/*` branches. A `Part of #123`
mention alone leaves the issue in the queue.

Text output shows the triage queue, missing labels and a count of PR-only
issues. Add `--include-covered` to list those issues too. `--json` always
includes all three groups, sorted by issue number. Each record has a number, URL and author login when known. Both
`ownedInBase` and `coveredByPr` include `coveringPrs` with all covering PR URLs. Use `quest schema issues` for the full schema.

For the inverse check, `quest check --issues` lists open issues **with** the
`quest` label that no quest in the local checkout mentions.

## Move and delete quests

`quest mv` and `quest rm` move or delete a quest or an epic with `git mv` and
`git rm`, then fix the links so the tree still passes `quest check`:

```sh
quest mv quest/m0/export.md quest/m1/export.md
quest mv quest/m0/drain quest/m1/drain
quest mv quest/m0/export.md quest/m0/drain quest/m1
quest rm quest/m0/download.md
quest rm -r quest/m1/drain
```

`mv` takes its destination last, as `git mv` does: several sources move into an
existing directory, and a single source moves into one or is renamed to any
other path. It checks every move and claim before changing anything, then
rewrites every root-absolute link to the moved paths, and to everything under
a moved epic, in one pass. `rm` drops each `Required`, `Related`, or `Closes` entry
that links to what it deleted, and the heading if that was the last entry,
and turns any other link to it, such as one in prose, into its plain text.
It also drops every `Required` link to a finished milestone, including one it
just finished, and every epic's `Required` link to a quest in its own folder.
Both stage the change, except edits to untracked drafts, print one line per
file (`R from -> to`, `D path`, or `M path`), and report on stderr any other
mention of the path, such as plain text or files outside `quest/`, without editing
it. They run `quest check` on the result and exit 1 if it fails, for example
when a quest moved into a folder with no README, 2 on a path or name they cannot
use, and 3 when they refuse, as for a claimed quest or a milestone still in use.

An epic is its directory or README; removing one that holds other tracked
quests needs `-r`. The root is never moved or removed, and milestones are
never moved. `rm` retires a milestone only once it holds no other quest
(tracked or untracked) and its README has no claim branch or open PR, as `mv`
checks; an open PR that adds quests into it is not checked. `rm`
deletes only the quest documents git tracks: an epic's other tracked files,
such as designs, and its untracked drafts stay and are named on stderr, and it
refuses an untracked draft on its own. `mv` refuses an existing destination other than a directory to move into,
overlapping moves, untracked sources, and refuses to move a quest while it has a claim branch or open PR on
`origin`, or on the upstream that holds its claims, since the branch would no
longer name it.
Neither command touches branches or PRs.

## Merge quest lists

Concurrent PRs can edit the same link list: the base branch deletes a finished
blocker's line while a branch adds another blocker beside it. `quest init`
routes `quest/**/*.md` through a merge driver in `.gitattributes` and
registers it in the clone's git config,
so a local `git merge` resolves those conflicts.

Inside a conflicting `Required`, `Related`, or `Closes` list, `quest resolve`
keeps the entries neither side removed and adds the ones either side
inserted, ours before theirs at the same place, matching entries by their
opening link; a section this leaves empty loses its heading too. Any other conflict outside those lists' entries, in all three
versions, merges when the sides changed only different `[label](target)` links, as when two PRs each
rewrite the link to the quest they finished on one prose line: its text outside
those links, autolinks such as `<https://...>` included, is the same in all
three versions, and each whole link comes from the side that changed it. A
changed link that opens a list entry or sits in a heading, a link both sides
changed differently, other edits to prose or headings, an entry both sides
rewrote, or one side removed while the other edited, keep the usual conflict
markers. A binary file passed to `quest resolve` is left as ours with exit
status 1, so git records an ordinary binary conflict instead of aborting the
merge. A repository
command such as `quest check` registers the driver in a fresh clone or worktree whose
`.gitattributes` names it. Without `quest` on the merge's PATH, the driver
falls back to `git merge-file` and, when conflicts remain, prints to stderr
that the file's link lists were not auto-resolved. GitHub's merges ignore
drivers, so a PR shows as conflicting until a local merge from its base is
pushed.

The registered driver passes Git's conflict marker length and revision labels
to `quest resolve`, including the ancestor label for `diff3` conflicts. A direct
invocation defaults to seven-character markers and `ours`/`base`/`theirs`;
`--marker-size`, `--ours-label`, `--base-label`, and `--theirs-label` override
them. Labels must fit on one line. The fallback carries the same Git metadata
when `quest` is missing or too old to accept those options.

The next repository command registers the driver when no config sets one; a driver
already configured is preserved.

A clean merge can still leave this branch's list links to quests the base
finished, which `quest check` then flags. `quest check --fix` drops every
`Required`, `Related`, or `Closes` entry linking to a quest deleted in the
history of `HEAD`, and of `MERGE_HEAD` during a merge, that the working tree
lacks, and every epic's `Required` entry naming a quest in its own folder,
which the epic already waits for, turns any other link to such a deleted
quest, such as one in prose, into its plain text, and prints `M path` for each
edited document. It then promotes a section heading written below `##` to `##`
where nothing but its own content follows it before the next `##` heading, and
no `##` section of that name exists. It leaves the edits unstaged and refuses
while a quest file has unresolved conflicts. A quest moved rather than deleted,
a link that never named a quest, and any other misleveled
heading stay for `quest check` to report.
