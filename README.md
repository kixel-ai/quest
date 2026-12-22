<p align="center"><img src="design/theme/logo.svg" alt="" width="96" height="96"></p>


# Quest

**A quest log for your repo and your agents.**

Readable plans, explicit dependencies, and reviewable Git changes. Quest keeps
your plans in your repository, so you and your agents read, claim, and finish
the same work. Each **quest** is a Markdown file scoped to one pull request: its
goal, what has been decided, and what stands in the way. A small TypeScript CLI
checks the links and dependencies. Skills help Claude Code and Codex plan the
work and set out on it.

It grew out of [MoQ](https://github.com/moq-dev/moq). This is the standalone
version, being built for use in other repositories.

**Early days:** validation, readiness, init/uninstall, and the planning,
execution, and merge skills are here. Release binaries are still being
built.

## Every plan is a file

```markdown
# [S] Add a download button

## Goal

People can download their data as a CSV from the settings page.

## Plan

Use the export endpoint. Show progress and let the user retry a failed download.

## Required

- [CSV endpoint](/quest/m0/export.md) - the button needs something to call
```

That file sits in your quest log, a tree under `quest/`:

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

Before enabling automatic cleanup for any existing or newly enrolled repository,
update the planning instructions agents actually use, then audit every queued
base branch and size outstanding final tasks. A CLI pin alone cannot tell
the queue watcher whether that audit happened.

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

## Try it

Install once per host with `nix profile add github:kixel-ai/quest` or
`mise use -g github:kixel-ai/quest@latest`. For a standalone install, use
[the shell installer](SETUP.md#install-once-per-host) or the [verified Windows ZIP](docs/windows.md).
Check `quest --version` from inside your repository.

To build from source with [Bun](https://bun.sh), run

```sh
git clone https://github.com/kixel-ai/quest.git
cd quest
bun install --frozen-lockfile
bun run build
bun --no-env-file dist/quest.js --version
```

Run the built CLI with `bun --no-env-file /path/to/quest/dist/quest.js`
from the repository you want to work on. For a host-wide `quest` command,
use one of the installers above.

With Nix, `nix run github:kixel-ai/quest -- --help` builds and runs it instead.
Native Windows needs no WSL for Quest: see [installation and removal](docs/windows.md).
Releases from v0.3.0 on ship Windows ZIPs; v0.1.0 is macOS/Linux-only.
Current macOS releases require Apple Silicon. Earlier [releases](https://github.com/kixel-ai/quest/releases)
retain their Intel macOS (`x86_64-apple-darwin`) archives.

For a standalone installer or archive build, run `quest upgrade --check`
to see the latest release, then `quest upgrade` to install it. To select a
specific release, use `quest upgrade --version <tag>` (for example, `v0.39.14`).
Add `--check` to preview the change. Quest labels older releases as downgrades.
On Windows, even a check removes unlocked images left by earlier upgrades.
Quest verifies the platform archive against the release’s `SHA256SUMS` before
extracting it with `tar`. Use your package manager for Nix or mise installs
and rebuild source checkouts.

The [CSV export example](examples/export/quest/README.md) is a small, working
quest tree. Run these examples from the checkout root. If you built from
source, replace `quest` in each command with `bun --no-env-file dist/quest.js`.

```console
$ quest --root examples/export check
The quest log is in order: 4 documents checked.

$ quest --root examples/export unblocked
1	quest/m0/export.md

$ quest --root examples/export unblocked quest/m0/download.md
! [S] Add a download button        quest/m0/download.md
  Blocked by:
    [S] Add a CSV export endpoint  quest/m0/export.md
```

With no path, `unblocked` ranks every ready quest. Given a path, it shows what
blocks that quest. On a terminal, a yellow `!` marks a ready quest and a grey
`!` a blocked one, and each size label takes its colour, like loot rarity: XS
grey, S green, M blue, L purple, and XL orange (your terminal's yellow). Set
`NO_COLOR` to keep the layout without colours.

Scripts and agents read the piped form, which is plain text:

```console
$ quest --root examples/export unblocked quest/m0/download.md | cat
quest/m0/export.md
```

Piped, a path prints that quest's blockers, with an explanation on stderr; no
blockers means no stdout. It exits zero for both ready and blocked quests; a
nonzero exit means the command failed.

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
[{"path":"quest/m0/export.md","dependents":1,"hosts":{"os":[],"arch":[],"nix":false},"size":"S","role":"code","arm":null,"cohort":null,"models":[{"harness":"claude","model":"claude-opus-5-6","effort":"medium"},{"harness":"codex","model":"gpt-6.3-astra","effort":"medium"},{"harness":"agy","model":"gemini-4-neon","effort":"medium"}]}]
```

Each plain output line contains the count, a tab, and the path. On a terminal,
a heading explains the count. `--json` prints an ordered array, including `[]`
when no quests are ready, and gives each quest the `hosts` its `## Hosts`
section names as `{os, arch, nix}`, the `size` whose list ranks it, its model `role` (`code` by default, or `advice` from `## Role`), its writer A/B `arm` and
`cohort`, and the ranked `models` that run it, as [Route work by size](#route-work-by-size)
describes; `--limit <count>`
requires a positive integer.
In `## Hosts`, put one token per bullet with an optional reason, such as
`- linux - needs namespaces`. Match any listed OS (`linux`, `macos`, `windows`)
and any listed architecture (`x86_64`, `aarch64`). Empty arrays allow any.
Add `- nix` to require Nix. Duplicate tokens and Windows-only with Nix are
invalid. Omit the section for portable work.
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
from your computers, and `--json` prints `{path, pr, dependents, ready, gates, waits,
problems}` objects. Quest entries also carry `hosts` as in `unblocked --json`.
The `gates` field is `{alone, jointly}`, `problems` listing a draft's malformed choice lists as
`{line, message}`. Each wait is `{line, party, kind, text}`: a decision adds `choices:
[{label, description, recommended}]` and leaves its choice list out of `text`,
and an action adds `pc`. A draft's item that names no party is the
maintainer's prose, warning when it holds a choice list, and since `quest check` never reads PR bodies, a draft's
malformed choice list reads as prose with a warning, keeping `pc: true`
under `Maintainer (PC):` so `--no-pc` still drops it. Drafts come from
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
on your token and fails instead of skipping drafts.

## Claim a quest

`quest start` claims a ready quest so every claim is visible on GitHub:

```sh
quest start quest/m0/export.md
quest start --release quest/m0/export.md
```

It pushes an empty claim commit, built on the upstream default branch, to the
quest's branch (its path without `.md`), then opens a draft PR
from it right away and prints the PR's URL. A checkout on the default branch,
such as the main clone, stays there: a second line prints the directory to
work in, the one matching where it ran, in a worktree on the claim's branch:
the one that already has the branch checked out, else a new one under
`.worktrees/`. The default branch is the one of the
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
commit that landed, with that commit on its base; `quest review` and `quest advise` read a saved review's PR
the same way. A landing by the retiring host `quest land` daemon, which comments
under a person's token, does not count. Off GitHub, it pushes the branch without a PR.

`--cleared` claims a waiting quest once you have verified every outside
party's wait on it and its epics has cleared, without first landing a PR that
deletes them; the claim's PR deletes them instead. It still refuses while any
`Maintainer` item remains, decision, action, PC step, or prose: only the
maintainer settles those, by deleting them on the default branch.

`--base <branch>` builds the claim commit on that upstream branch instead, such
as a release or `stable` branch, and opens the draft PR against it, failing when
the upstream has no such branch. Readiness, the claim's branch, and the claim
check still come from the default branch, so a quest is claimed once whichever
branch it targets. Before that PR lands, `quest merge` opens the deletion-only
PR retiring the quest on the default branch, whose open PR holds the claim once
GitHub deletes the quest's branch, and lands it only after that PR merges.

```sh
quest start --base stable quest/m2/port-fix.md
```

`--release` deletes the branch, with a lease on its tip, and closes its PR, but
only while the tip is still an empty commit on the branch its open PR targets
(the `--base` branch when given, else the default branch). Once work is on the branch, hand
the draft back instead: a `## Waiting` section in its body marks it as
waiting on the maintainer.

`quest start` exits 0 when done, 3 when it refuses (blocked, waiting, held, a
branch in the way, or work on the branch), 2 for invalid arguments, and 1 for other
failures. On GitHub it
uses `GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`.

Draft claims are placeholders. Pull requests run no CI stub: this repository
lands through Kixel Quest's queue on `quest-queue/main/candidate`, where
`Queue` runs `Queue build / Build` (see [CONTRIBUTING.md](CONTRIBUTING.md) and
`--candidate-check` below). Platform verification runs after pushes to `main`
and daily.

## Check a quest's PR

A PR from a quest's branch must leave that quest accurate. `quest check --base
<ref>` runs the usual check, then compares the working tree with its merge base
with `<ref>`. When the branch is a quest's path without `.md` (an epic's is
`quest/<path>/README`) and that quest exists at the merge base, the diff must
delete or edit it. A branch under `quest/` also may not add a quest document
(committed, staged, or untracked): file new work as a GitHub issue, and plan
quests on `quest-plan/*` or `quest-import/*`. Moving a quest is no addition:
each added quest pairs with a deleted one Git detects it renamed, as `quest mv`
to a new name does, or else with a deleted one of the same file name (a README
by its directory's name), whatever its content, as `quest mv` or rolling a
recurring quest over to the next milestone does; a README in a new directory
holding one and a quest the base already has pass too. Any other branch passes.
The branch defaults to the current one; `--branch <name>` names the PR's head
branch instead:

```sh
git fetch origin main
quest check --base origin/main --branch quest/m0/export
```

Fetch the PR base first. A stale ref can predate the claimed quest or make
quests already merged upstream look like additions. `quest merge`
runs this on the head it lands. A merge queue's build can run it too; its
checkout is detached, so pass the PR's head branch, as this repository's
[`queue-build.yml`](.github/workflows/queue-build.yml) does:
`quest check --base "$BASE" --branch "$head_ref"`.

The check is a floor, not a review: any edit to the quest passes, so reviewers
still judge whether a rewrite matches what remains.

`quest check` also allows each GitHub issue under `## Closes` in only one quest.
For split work, use the sized epic README or the final quest and cite the issue
under `## Related` elsewhere. `quest merge` refuses a PR body with closing
keywords for an issue whose quest would survive the merge, including a move.

`quest check` reports missing or invalid skill stubs. Valid stubs
from other versions pass. Run `quest init` to refresh their descriptions.
A job that checks a PR with a binary
built from the base passes `--no-stubs`, since that binary's skills would
reject a PR that removes a skill, and its manifest parser a `quest.toml` in a
format it predates; with it, `quest.toml` goes unchecked,
and the PR's own binary checks them in its own `quest check`. This repository's merge queue and `quest merge` do so, though `quest merge` still
checks `quest.toml` itself, below.

A link into a submodule that is not checked out, as in a fresh worktree or
`actions/checkout` by default, resolves at the commit its gitlink pins when a
local git directory holds that commit, such as the main worktree's. Otherwise
`quest check` notes the submodule and skips its links rather than reporting
them broken.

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
when a quest moved into a folder with no README.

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
opening link. Any other conflict outside those lists' entries, in all three
versions, merges when the sides changed only different `[label](target)` links, as when two PRs each
rewrite the link to the quest they finished on one prose line: its text outside
those links, autolinks such as `<https://...>` included, is the same in all
three versions, and each whole link comes from the side that changed it. A
changed link that opens a list entry or sits in a heading, a link both sides
changed differently, other edits to prose or headings, an entry both sides
rewrote, or one side removed while the other edited, keep the usual conflict
markers. A binary file the driver still receives, through an older
`quest/**` line, is left as ours with an exit status of 1 when this version's
`quest resolve` is on the merge's PATH, so git records an ordinary binary
conflict instead of aborting the merge. A repository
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
edited document. That part also migrates a tree from before epics stopped listing
their children. It then promotes a section heading written below `##` to `##`
where nothing but its own content follows it before the next `##` heading, and
no `##` section of that name exists. It leaves the edits unstaged and refuses
while a quest file has unresolved conflicts. A quest moved rather than deleted,
a link that never named a quest, and any other misleveled
heading stay for `quest check` to report.

## Wait for pull request activity

`quest wait` blocks until a GitHub PR has a review, comment, review-thread
reply, reaction to the PR or one of its reviews, push, merge, close, removal
from the merge queue, disabled auto-merge or auto-merge left on a moved head, or
required CI result:

```sh
quest wait 101
quest wait https://github.com/kixel-ai/quest/pull/101 --since 2026-10-07T12:00:00Z --timeout 1800
quest wait 101 --since abcdef0123456789abcdef0123456789abcdef01
quest wait --land 101 102
```

Pass `--land` to watch one or more queued or auto-merging PRs in batched GraphQL
queries (every 2 minutes) until any PR merges, closes, leaves both the merge
queue and auto-merge (`unqueued`), keeps auto-merge on a moved head
(`auto-merge:moved`, naming the head it was enabled on), or — for an unpinned
auto-merge PR not yet in the merge queue — hits a merge conflict
(`merge_conflict`) or failing required check (`checks:failed`); `--land` prints
one line per settled or stopped PR without a resume cursor (nothing on timeout)
and cannot be combined with `--since`.

A number uses the repository's `origin`, so it needs a checkout or `--root`
naming one; a URL works from any directory.
Authentication comes from `GH_TOKEN`, then `GITHUB_TOKEN`, then `gh auth token`.
Quest revalidates cached REST answers by ETag. It keeps them per token
under `$XDG_CACHE_HOME/quest/github` (`~/.cache`, about 64 MiB), so an
unchanged read costs none of the token's GitHub quota. A repository's own
metadata (`GET /repos/:owner/:repo`), which nearly every command reads to find
its upstream, serves from that cache without asking GitHub for 15 minutes after
such a read last fetched or confirmed it. Security advisory reads, and every read
of a private fork of a public repository, by name or by ID, stay off disk.
Other repository reads are cached only when metadata already read or fresh on
disk confirms they are safe to keep. A miss adds no metadata request. During a wait,
quest can revalidate unclassified repository reads in memory. Reads acting on permissions or merge settings,
such as recording a review, landing, or deciding whose review or decision
counts, always revalidate, so a revoked writer stops counting at once.
Without `--since`, the point is the current head's push time, so an existing
review on that head is included. GitHub lists a push seconds to minutes after
it lands, so for the current head the wait rereads the listing every 15 seconds
until the push appears, warning once. Any other SHA must be a tip the listing
shows a push, or a merge into the branch such as **Update branch**, moving it to;
otherwise pass an ISO timestamp instead. Forks use the head
repository's activity. Deleted head repositories require a timestamp.
The initial PR commit listing must match the resolved head; a racing push or
GitHub's 250-commit listing limit fails clearly instead of guessing membership.

Output is plain, one line per event: timestamp (or SHA for a newly observed
commit), type, actor, and URL. The last line adds a resume cursor. Pass its
**last field** as `--since` on the next call. Cursors preserve commit membership
and events sharing a timestamp; treat them as opaque, and use them only for the
same PR. Explicit timestamps include events at that instant. Historical plain
pushes come from repository activity, and a historical merge into the branch
prints as its new commit; pushes observed while waiting come from new
commit SHAs, regardless of git author dates. Force pushes come from the PR
timeline, excluding the one that created the starting head. A merge through
the queue prints `removed_from_merge_queue` about a second before `merged`, so a
poll can catch the removal alone; check `quest status` before treating it as a
failed merge. A label change prints as `labeled:<name>` or `unlabeled:<name>`
(spaces as `_`), so a queue that dequeues by removing its label wakes the
waiter; the authenticated account's own label changes are ignored. Actors are
printed without deciding
whose review counts. Edited issue comments print as `edited`, at their update
time; edits to the authenticated account's own comments are ignored. Comment
edits have their own cursor position and are read across every page, so editing
an older bot status comment wakes a resumed wait. Review edits remain outside
this command's scope.

CI results are read for the current head. The first required check to fail
prints `checks:failed` right away. `checks:passed` prints once nothing on the
head is still going (no pending check, no finished job whose GitHub Actions run
is still going, and, once a cancelled check makes it read the head's runs, no
unfinished run, since each may still create jobs), every check and workflow the base branch names is
present (except `quest land`'s, which no head carries), each required check
from the app its requirement names, if any, and every required
check passed; it names the last required check that passed and is dated when
the head went idle. Each prints once per head, with the check's name
(spaces as `_`) in the actor field and its details URL. Results count as
`quest status` counts them, so neutral and skipped results pass, a rerun
supersedes an earlier run of the same check from the same workflow, and a cancelled check a newer run
of its workflow replaced is dropped. Each job of a
workflow a ruleset requires is required.
Requiredness comes from the base branch's protection and rulesets, readable
with read access. A failed optional check prints separately as `check:failed`,
with its own name and details URL; it never names the aggregate required pass.
If the base branch requires no checks, every check is required. A result counts when it
was reached at or after the starting point, so a wait started after CI finished
still reports it; a push starts over for the new head, and the cursor records
what was reported, so resuming never replays it.

GitHub keeps auto-merge across a push by anyone with write access, so it can
land a head nobody approved. While auto-merge stays enabled on a head other
than the current one, `auto-merge:moved` prints once per head, with the account
that enabled it as the actor and `<pr-url>/commits/<sha>` naming the head it was
enabled on, read as `quest status` reads it.

Review-thread replies and reactions never reach the PR timeline, so they are
read separately. A reply prints as `replied`; a thread's first comment is part
of a review and prints as `reviewed`. Reactions on the PR body or a review
print as `reacted:<content>`, so a clean review that only leaves a 👍 prints
`reacted:thumbs_up`. Each poll reads the newest 100 reactions on each, so a
burst of more than that still wakes the waiter but prints only the newest;
reactions on other comments are not read. Replies and
reactions by the authenticated account are ignored, so an agent's own replies
do not wake it; activity from a person sharing that account is ignored too.
The cursor keeps a separate position for each source, so a reply that becomes
visible after a newer reaction is still reported.

Each poll makes one conditional timeline request and one conditional
review-comment request every five minutes once it has read the existing pages,
following a new page when the current one fills, plus one GraphQL query each
for reactions and checks. It reads the base branch's required checks once per
call. It honors GitHub's rate-limit headers, retries a 5xx or a dropped
connection a few times, and fails loudly on invalid responses.
There is no deadline unless `--timeout <seconds>` is supplied. Activity exits 0,
timeout exits 3, invalid arguments exit 2, and other failures exit 1; interrupt
with Ctrl-C to stop waiting. On timeout, an activity wait prints a resume point
as its only line: a cursor, or the given `--since` (else the head SHA) if setup
had not finished (`--land` prints nothing on timeout). Retry with it, not the
original command, so activity that landed during the first wait is still
reported.

## Read a pull request's state

`quest status` prints a GitHub PR's current state in one call, such as after
`quest wait` wakes. It accepts the same PR argument and authentication as
`quest wait`, and reports facts without deciding whether the PR is ready, except
that it counts only a review a writer's `quest review` run attested as a commit status:

```console
$ quest status 128
url https://github.com/kixel-ai/quest/pull/128
author kixelated write
state open
draft false
head 0ade9d977d54c6f48152410532c58e9ea78db3d0
mergeable conflicting
merge-state dirty
review-decision -
review-record diff-identical 5f1c2e9a8b7d6c5e4f3a2b1c0d9e8f7a6b5c4d3e local-review
decisions clear
auto-merge -
merge-queue -
landing-stopped -
checks success passed=14 failing=0 pending=0
review stale commented kixelated 2026-10-16T06:14:04Z https://github.com/kixel-ai/quest/pull/128#pullrequestreview-5543745302
review current commented chatgpt-codex-connector 2026-10-16T17:57:16Z https://github.com/kixel-ai/quest/pull/128#pullrequestreview-5551703054
thread PRRT_kwDOUhuoys6tUUV2 current chatgpt-codex-connector https://github.com/kixel-ai/quest/pull/128#discussion_r4297708263 packages/cli/src/gate.ts:115
hold quest:active LE_example 2026-10-16T17:57:16.000Z https://api.github.com/repos/kixel-ai/quest/issues/events/123456 1 hour ago
```

Given several PRs, `quest status 128 131 140` prints each in order, each
starting at its `url` line (`--json` prints one object per line), and reads
their holds, review statuses, signals, and base requirements in shared queries
per repository, so it costs far less quota than a call per PR. Any failed read
fails the whole call.

Each line starts with its record type; any free text, a check name or a path,
comes last, and a missing value prints as `-`:

| Line | Fields |
| --- | --- |
| `url`, `state`, `draft`, `head` | The PR URL; `open`, `closed`, or `merged`; `true` or `false`; the head SHA. |
| `author` | The PR author's login, then `write` when they can push to the base (an owner, or a collaborator whose permission allows it) or `read` otherwise, a bot included, which marks a contributor's PR. `-` when unavailable. A permission GitHub fails to answer fails the command. |
| `mergeable`, `merge-state`, `review-decision` | GitHub's values, lowercased. |
| `review-record` | Whether the review that counts still covers the head, and the head it reviewed: `current` when it is the head, `diff-identical` when `git diff <base>...<head>` prints the same as for it, or when the head only merged the base since, each merge the clean merge of its parents with quest conflicts resolved as `quest resolve` does, `stale` otherwise, or `unknown` when the forge cannot compare them, such as a diff too large; then `local-review`, or `no-local-review` for an older run that passed a low-risk head with none. `-` when none counts. The review that counts is the newest passing [`quest review`](#review-locally) commit status a user who can push set on a commit of the PR whose diff from the base is the head's, or that the head only cleanly merged the base since, the walk the land gate reads, so no edit of the PR body drops it: `current` when the status is on the head, `diff-identical` on another such commit, `stale` when only an older diff passed, and `unknown` when GitHub cannot compare the diffs. A later failing status on the head's diff, a non-writer's status, one bound to another base, or one on a commit a force-push dropped from the PR counts for none, each with a warning saying why when the walk reaches it. |
| `decisions` | Only with a review that counts: `pending` when the counted pass ends in `, decisions`, otherwise `clear`. `pending` holds automatic merge selection under `/quest-run` only while flagged choices remain unsettled; a maintainer's pick still lands it. A Kixel Quest older than this line prints none, which reads as unknown. |
| `security-pass` | Only on a PR whose author cannot be shown to push (not `author <login> write`): `clear` or `failed` as a writer's `quest review` status on the head itself attests the security pass for the PR's current body, `stale-body` once the body changed since, `missing` when no such status names one, as one on another commit with the head's diff, or one set before statuses named the pass, or `exempt` for a bot's head in the base repository, which needs no pass (a bot's fork head does). `quest merge --land` and `quest-land` read it live from GitHub and refuse all but `clear` or `exempt`. |
| `auto-merge` | Method, who enabled it, when, and the head it was enabled on. |
| `merge-queue` | Queue state, position, and when it was enqueued. |
| `landing-stopped` | The reason the latest merge-queue entry, auto-merge, or [`quest-land`](#the-watchers-own-queue) queue entry ended (such as `merge_conflict`, `failed_checks`, `unreviewed`, `manual`, `manually_disabled`, or `merged`), who ended it, and when; `-` once the PR has entered the merge queue or auto-merge again since. |
| `checks` | `failure` if any check fails, else `pending` if any is running or queued, else `expected` if a requirement is unreported, else `success`, and `passed=`, `failing=`, `pending=` (plus `expected=` when nonzero) counts, all from the checks that count; `-` when the head has no checks and the base requires none. |
| `check` | `failing` or `pending`, `required` or `optional`, the result, details URL, and name; or `expected`, `required` or `optional`, details URL (or `-`), and name for a check or required workflow nothing reports yet (including checks awaiting startup and queue-only checks), followed by `(from app <id>)` when the requirement names an app, or the workflow's repository and path, as `owner/name:path`. |
| `review` | `current` or `stale` against the head, state, reviewer, time, and URL of each reviewer's latest review. |
| `checkpoint` | Each bot reviewer that approves or requests changes and that the base requires, as a `finding` signal's reviewer is, its round, and its review's URL, when that review is of the head and its latest verdict there, ignoring plain comments, is neither an approval nor a dismissal, at the end of its third, sixth, ... round, where [`/quest-review` stops](#review-locally) and hands the PR back for the user's decision, who may ask [`/quest-advice`](#ask-for-advice). A round is one commit it reviewed; a dismissed review counts as one that approves or requests changes. Only printed when due. |
| `reacted:<content>` | Actor, time, and the PR or review reacted to, as `quest wait` names reactions. |
| `thread` | Node ID, `current` or `outdated`, last commenter, latest comment URL, and `path:line` of each unresolved thread. |
| `signal` | `finding` or `decision`, its URL, who posted it, and its text, for each [signal](#signals-that-hold-a-head) holding the head. |
| `runaway-sessions` | Plain output only, after the PR records. `runaway-sessions N` reports recent cost-p98 crossings, and `runaway-sessions rotate` asks the invoking flagged session to rotate. |
| `afk-unsure` | How many `AFK (unsure):` items `/quest-afk` left in the body's `## Decisions` (outside code fences), which `quest merge --land` refuses, the queues hold, and the native-queue watcher dequeues and disarms (as `afk_unsure`) until `/quest-back` rewrites each to `Maintainer:`. Only printed when nonzero, and never through a Kixel Quest older than this line. |
| `hold` | Label, acquisition token, acquisition time, verified GitHub event API URL, and age; `hold -` when no label holds it. Unknown acquisition facts print as `-` and `unknown age`. |
| `starter-hold` | A draft its starter owns: last activity time, PR URL, and `last active` age. Last activity is not when ownership began. |

The node ID is what GraphQL's `addPullRequestReviewThreadReply` and
`resolveReviewThread` take. Neutral and skipped checks pass. Only each check's
latest run counts, as for GitHub's mergeability: a rerun, or the same workflow
run again on the head, supersedes an earlier run of that name from the same
app and workflow file, and a newer commit status supersedes an older one of its context. A check
that reported `cancelled` also stops counting once a newer GitHub Actions run of
its workflow exists on the head, from any event, as when `cancel-in-progress`
cancels a run whose jobs, such as a matrix job under its unexpanded name, the
newer run never reports; a rerun counts as newer than every run that started
before it. Any other result keeps counting, as does a cancelled run nothing
replaced. Only then does it read the head's workflow runs, which needs Actions
read access. GitHub's own rollup state counts the superseded runs too. A required
check is one branch protection or a ruleset requires for this PR, or a job of a
workflow a ruleset requires. Like `quest wait`, it reads an open PR's
requirements from the base, matches a required check by name and, when the
requirement names one, its app, as GitHub and `quest land` do, and leaves out
`quest land`'s check, which no head carries. `--json` prints the
same facts as one object with the fields `url`, `state`, `draft`, `head`,
`mergeable`, `mergeState`, `reviewDecision`, `autoMerge`, `mergeQueue`,
`landingStopped`, `checks` (`state`, `passed`, `failing`, `pending`, `expected`), `reviews`, `checkpoints` (`reviewer`, `round`, `url`), `reactions`,
`threads`, `signals` (`kind`, `url`, `author`, `text`), `holds` (`label`, `token`, `takenAt`, `age`, `eventUrl`), `starterHold` (`lastActive`, `age`, `url`, or null), and `duplicates` (always empty; quest v0.32.1 and older require it). Ownership uses the state commands' shared reader without changing labels, and event links match the opaque acquisition token against GitHub's event listing. Long lists are paged; reactions are the newest 100 per PR or review,
as in `quest wait`. Any PR state exits 0, invalid arguments exit 2, and other
failures exit 1.

GitHub keeps auto-merge enabled across a writer's push without saying which head
it was enabled on, so the `auto-merge` line reads it from the auto-merge commit
body's `Quest-Land-Head` pin when [`quest-land`](#the-watchers-own-queue)
queued the PR. Otherwise it is the last push or merge to the head branch before
auto-merge was enabled, from the head repository's activity; it prints `-`
until GitHub lists the current head's push, which takes seconds to minutes, and
when a push shares the second auto-merge was enabled. A head there that differs
from `head` means a push followed auto-merge: disable it, or land the new head.

### GitHub reads and review posts

Quest reads pull requests, claims, and activity directly from GitHub using
`GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`. Reads share that account's quota.

`quest review` posts to `/ingest/reviews` with the host's ingest token and the repository's GitHub ID,
`{"repositoryId", "runs", "outcomes"}`, as `parseReviews` reads it. A run's
`order`, when present, must be the id of a `quest review` status its sender set
on its head. The newest ordered session a
person posts in a seat supersedes the open findings of their older ones there,
whichever arrives first, while a run with no order supersedes nothing beyond
its explicit outcomes. An explicit outcome always outranks a supersession.
An acceptance after a base merge can include a `carried` run naming the
original head and reason alongside the rounds on the reviewed commit.

### Work on pull requests with `quest pr`

`quest pr` reads, opens, edits, and comments on PRs and resolves review
threads, with `gh pr`'s flags. It takes a GitHub PR URL or a PR number in
`origin`, which must be on GitHub, and writes to GitHub as `gh` does.
`quest pr view` prints a PR's body, comments, reviews, and every review thread
with its comments, read from the forge itself rather than an index:

```sh
quest pr view 12
quest pr list
quest pr create --title "Plan the forge" --body-file .tmp/body.md --draft
quest pr edit 12 --body-file .tmp/body.md
quest pr comment 12 --thread <thread-id> --body "Fixed in the head."
quest pr resolve 12 <thread-id>
```

`quest pr list` prints a `file <url> <path>` line for each path each open PR
changes, so a search for a path names the PRs changing it. `--json` prints each
PR's triage state beside its files, so one call triages every open PR:
`number`, `url`, `draft`, `base`, `headRef`, `headSha`, `author`, `updatedAt`,
`idleSince` and `idleReason` (below),
`mergeable` (`mergeable`, `conflicting`, or `unknown`), `handedBack`
(its body has `## Waiting`), `afkUnsure` (how many unsettled `AFK (unsure):`
items its body's `## Decisions` holds, which `quest merge --land` refuses), `hold` (`quest:active` or null), `holdTakenAt`
(when that label was last added, null if unread), `autoMerge`, `inMergeQueue`,
`reviewStatus` (the head's raw `quest review` commit status, `{state,
description}` or null, advisory only: `quest status` decides whether a review
counts), and `files`. It reads the upstream that holds origin's claims (a fork's
parent), with no 100-file cap, where `gh pr list --json files` stops at 100. It
compares Git trees at GitHub's 3,000-file REST limit, listing both paths of
a rename. It fails if it cannot establish the complete list.

`idleSince` is when work last happened: the PR's opening, latest push (by commit
date), hold change, `quest review` status, or comment by a person with a role in
the repository. `idleReason` is the first that applies: `held`, `queued` (or
auto-merge on, unless it conflicts or a required check failed), `maintainer` or `outside` (`## Waiting`), `locked` (a review
checkpoint), `outage` (`## Waiting` records only a reviewer outage), `checks`
(a required check is running), or `actionable`. `quest status` prints both, and
the age, as `idle <reason> <time> <age>`, and reads more locks: `quest pr list`
sees only one posted on the head itself, not an online reviewer's `checkpoint`
or one on an earlier commit with the same diff.

`quest/core` exports the `ForgeWrites` interface and each write's types, and
the CLI's `GitHubWrites` implements it on GitHub; writes have no Kixel Quest wire.

## List unpublished security advisories with `quest advisories`

`quest advisories [--remote <name>] [--json]` lists the triage and draft
security advisories of the GitHub repository a remote (default `origin`) names,
with each temporary private fork's open PRs, read straight from GitHub on your
token. It only reads, and caches, logs, counts, and sends nothing: no response
cache, no request log, no Kixel Quest. It leaves out summaries and descriptions,
which minimizes accidental exposure when a listing is pasted, and never feeds
private-fork PRs into `/quest-run` or `quest review`.

```sh
quest advisories
quest advisories --json
```

GitHub shows unpublished advisories only to administrators, security managers,
and advisory collaborators, and answers anyone else with an empty list, so an
empty result reads `0 draft/triage advisories visible to this token`. A 403 or
404 on the listing fails with exit 1, naming the `repository_advisories:read`
permission and carrying GitHub's message, instead of reporting none; a fork whose PRs GitHub refuses reads
`pulls unavailable` rather than 0 PRs.

## Own a pull request

Before pushing to an existing PR, a session runs `quest iterate` to check
the PR and usually take a hold:

```sh
quest iterate 128            # add quest:active, printing a hold token
quest iterate --takeover 128 # take a starter-held draft without editing its body
quest ready 128 <token>      # drop "Waiting" and mark it ready
quest release 128 <token>    # hand it back
quest merge 128 --land <sha> # prints queued, armed, or merged and the head SHA
```

Pass `--auto` to `quest merge` for a coordinator auto-merge pick. A user pick
defaults to manual. This records how the PR was picked, independently of how
GitHub lands it. With ingest configured, successful picks queue for
`quest records flush` at `/ingest/merges`. Upload failures never block landing.

`quest ready 128` without a token only marks a draft ready, refusing while any
session holds it, for a draft its starter reviewed without taking a hold.

Before writing, `quest ready` runs the same quest and issue closure checks as
`quest merge --land` on the fetched PR head and base. A `quest/*` branch must
delete or edit its quest if it existed at the merge base. Local edits do not
count. Landing repeats the checks.

A taken PR carries the `quest:active` label while an agent works on it.
Sessions often share a GitHub account, so taking it prints a hold token: the
ID of the timeline event that added the label. Every command refuses while a
`quest:active` label it holds no token for is on the PR; a draft its starter still holds, one without a
`## Waiting` section (unless `quest iterate --takeover` is passed); and a merged or closed PR, since a push after
the merge brings the branch back. The refusal names the holder's label and
age, never its token, so a refused session is not handed the means to carry
on. That is a prompt to stop, not a lock: `quest status` still shows the token,
for whoever the user asks to release a stale hold. When two
sessions add the label at once, the first added keeps the PR; GitHub records no
event for adding a label already on the PR, so two takes in the same moment
are not told apart.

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
It also refuses while a [signal](#signals-that-hold-a-head) holds the head,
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
base touches a [protected path](#protected-paths) or reaches GitHub's 300-file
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
queues the PR for [`quest-land`](#the-watchers-own-queue) instead, with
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

This repository lands through Kixel Quest's queue (see
[CONTRIBUTING.md](CONTRIBUTING.md) and `--candidate-check` below), which
squashes its picks in order onto `main` and pushes that candidate to
`quest-queue/main/candidate`. `.github/workflows/queue.yml` runs on each push
there, checking every pick's quest with the base's `quest check` and running
`just gate` against the base once for the whole candidate (`Queue build /
Build`); the queue fast-forwards `main` to a candidate whose required checks
pass; there, unlike on a PR head, a required check run passes only on
`success`, so one a pick makes skip or conclude neutral fails it. An admin
lands an emergency fix, such as one for a deploy that broke the queue, by
merging its PR past the ruleset after running `just ci` on its head:
`gh pr merge <pr> --squash --admin`. Admins bypass only through a pull request,
so the queue's fast-forward stays the only direct push to `main`, and the merge
deploys as any other does.

## Watch the merge queue with quest-land

Build the internal watcher with `nix build .#quest-land`. From a checkout with
a GitHub `origin`, run one process per base branch. Pass `--base` to override
the repository default. Keep the App key and the state directory private.

```sh
QUEST_LAND_KEY=/run/credentials/quest-land/key result/bin/quest-land --app-id 1039466
```

The watcher polls GitHub's merge queue when the base has a `merge_queue`
rule. Otherwise it runs [its own queue](#the-watchers-own-queue). It reads
the rules again each full pass. GitHub's queue needs App writes to contents,
pull requests and merge queues, plus read access to actions, checks and
statuses. A push that carries workflow changes also needs workflow write.

It runs full passes every 60s on GitHub's merge queue and when the own queue is
idle. While an own-queue candidate build is active, it adapts to 5-10s (backing
off on low API quota) using lightweight ETag-revalidated check reads between 60s
full passes. Each full pass refreshes
the base's rules, reads open PRs and their merge queue removals since its last
pass, and comments once on each PR the queue dropped, naming GitHub's
reason. For a failed or timed-out `merge_group` build, it finds the PR's last
merge group's runs (branch `gh-readonly-queue/<base>/pr-<n>-<base-sha>`) and
quotes each failing job, its failed step, and its log's tail; at build
concurrency 1 a group holds only that PR, so the failure is its own. A merge,
and the App's own removals, get no comment.

The watcher records each drop and the build log in its state directory.
A writer's push, a hold or a manual removal ends the pick. For a conflict
or a dangling quest link, the watcher tries a base merge with `quest resolve`
and `quest check --fix`. It retries an unchanged head once per pick for a
recognized runner setup failure or a timeout where every job was still
waiting for a runner. If a job started and ran out of time, the watcher
hands the PR back. When the same runner has setup failures on two different
PRs within 30 minutes, the watcher pauses taking new dropped PRs for 30
minutes. Requeues already in progress continue.

Other failures and unresolved conflicts go back to the author
for `/quest-iterate`. A running `/quest-run`, `/quest-afk` or `/quest-yolo`
dispatches repairs and requeues a standing pick automatically across conflicts
and distinct failures, asking the maintainer only if the same failure repeats
twice with no new understanding or a repair hits an `Ask first`
gate or review lock. Repairs use a leased push and must pass the review and
contributor checks before re-enqueue. The watcher records a successful
requeue before announcing it. A refused announcement retries only the comment,
so cancelling the pick still ends it. A failed publication on one PR leaves
the others running. The watcher logs and sets aside a publication after three
failed attempts at least a minute apart.

The watcher also files the merge branch's red release-gating
suites, keeping its state in `red.json`. Each pass ignores cancelled and skipped runs, then reads the newest completed
`schedule` run of each workflow on the merge branch from the last week, and
each failed attempt it has not read before: the `quest: <unit> failed` lines
in its failed jobs' logs, mapped to the `quest.toml` tests of the revision it
ran, name the failing suites, with the tests their output or junit reports
name, a workspace task's output naming its task. Only a test that gates a
release counts, so a `weekly` test, one setting
`release_gate = false`, a manual run, and another branch's file nothing. For
each suite it commits `quest/<milestone>/red/<suite>.md` in the base's first
milestone in path order from a fixed template, listing the failing units and
tests, the run, the jobs that failed that suite, and the commit it ran, creates the `red` epic's
README when the base has none, and opens it on `quest-land/red-<suite>-<sha>`
and enqueues the pull request. A later failure that lists nothing new files
nothing, as does another matrix leg of it; a new failing unit or test
rebuilds the open filing's commit in place, or opens one filing updating the
quest already on the base, rewriting only its two lists so a coordinator's
size, notes, and links stay; a quest no longer listing them in that form is
said and left alone. A green run deletes nothing: a fix or a maintainer
deletes the quest. Each run attempt is read once, so a restart, or a rescan
after a maintainer deleted the quest, files nothing again, while a rerun's
failed attempt or a later failed run does. A run listing GitHub refuses fails
the pass loudly; a revision whose `quest.toml` does not parse, a job log
GitHub no longer keeps, or a failed job that reports no unit, such as one
failing in its setup, is said once and files nothing for it.

### Regenerated files

A repository whose files a command derives from the rest of its tree, such as
Nix hashes from lockfiles, declares them in `quest.toml`, and the watcher
regenerates them with no agent instead of handing a conflict in them back:

```toml
[land.generated]
paths = ["nix/Cargo.nix", "nix/hashes.json"] # the exact generated files, never patterns
command = ["nix", "run", ".#regenerate"]     # argv, run from the root of the merged tree
```

Declare the exact files the command writes. A directory is allowed, but only
for one holding nothing written by hand: a pass may rewrite anything under a
declared path, and the dropped head's review carries onto what it wrote.

Only the base defines the command and paths. On a conflict confined to
these paths the watcher takes the base's side before regeneration. On a
failed build it publishes only changed output. The host must provide
`--generator /absolute/path/to/sandbox` for repositories using this feature.
The executable receives the command as separate arguments and runs it in a
disposable checkout of the merge. It must isolate that directory from host
files and credentials, bound runtime and resources, and stop all children
before returning. Each watcher runs one sandbox at a time. It continues
polling the queue and checks the pick again before publishing the result.
An absent sandbox or a nonzero exit hands the PR back.
The watcher stages only the declared paths with its own Git index and
writes the commit on the original head and any merged base.

### Emptied grouping epics

Separate PRs that each finish one of an epic's last quests pass alone, but
together they leave its unsized README with no child, which `quest check`
rejects. The `quest land` watcher supports this opt-in for removing such
READMEs. The hosted queue does not read it.

```toml
[land]
prune_empty_epics = true # default false
```

Only the base's `quest.toml` counts, never a PR's, so each base opts in on
its own. When a merge removes a quest, the watcher deletes each epic README
left with no child that names no size and owes no `## Waiting`,
`## Scheduled`, `## Required` or `## Closes` entry, then each parent that
empties in turn, and drops or unlinks links to them as `quest rm` does,
repeating while dropping those links clears another emptied epic's last
`## Required` entry. A
sized README is the epic's final work and stays, as do the root, the
milestones, and a README `quest check` rejects for anything but its emptied
title, such as a misleveled `### Waiting`, even one `quest check --fix` would
promote. The queue prunes each pick before committing it. A child added
before or with the last completion keeps its group. If a later pick adds a
child under a pruned group without restoring its README, the batch ends
before that pick. Its author may need to restore the README.

On a drop for an unsized title or dangling link, the watcher tries merging
the base into the PR. A repair must clear unsized titles and dangling links
and introduce no new quest or manifest findings compared with the base.
The watcher checks an epic repair both before and after regeneration when
settling a conflict in `[land.generated]` files.

### Landing checks

A landing check is a workflow that runs on each push to `[repo] merge` and
judges the landing it ran on, such as a benchmark comparing it with its
parent. The watcher files a quest for each landing it found failing.

```toml
[land.landing_checks.kuic]          # lowercase kebab-case; names the quests
workflow = "kuic-landing.yml"       # file name under .github/workflows/
artifact = "kuic-landing"           # the artifact each run uploads
file = "landing.json"               # the report's path inside the artifact
```

Only the base's `quest.toml` counts. Each attempt must upload the artifact,
even when the job fails, holding a report with these required keys:

```json
{
  "version": 1,
  "sha": "<the run's head commit>",
  "pull": 123,
  "outcome": "regression",
  "details": ["one line each, such as a control that moved"]
}
```

`pull` is the landed pull request's number, or `null`. `outcome` is `pass`,
`accepted` (a regression a maintainer accepted), `regression`, or
`measurement_failure` (the landing could not be measured). `details` holds at
most 100 lines of up to 1000 characters. `version` is required to be `1`.
Unknown keys are ignored so producers can add metadata without a lockstep
daemon rollout.

The watcher reads every completed push run of the last week, including
consecutive failures, once per attempt. A `pass` or `accepted` report files
nothing. A `regression` or `measurement_failure` files
`quest/<first milestone>/landing/<check>-<sha12>-<outcome>.md` through its own
pull request, unless an open filing or any commit in the base's history already
added that path. Each outcome has its own path, so a measurement failure
followed by a regression can both be filed. That covers reruns and quests a
maintainer deleted. A missing,
expired, or malformed artifact, or a report naming another commit, is reported
once and the attempt is not reread. A failed download is retried on the next
pass.

Batch jobs can find filed landings after deletion by listing added
`quest/**/landing/*-regression.md` and
`quest/**/landing/*-measurement_failure.md` paths in the history. Each
quest's `Landing evidence:` list records the evidence with stable `Check`,
`Landing`, `Pull request`, `Run ID`, `Attempt`, and `Outcome` fields. Read the
added file from its adding commit when the full evidence is needed. A `regression` was
filed, so a batch job need not repeat it. A `measurement_failure` was never
measured, so it still counts.

### The watcher's own queue

On a base without GitHub's merge queue, the watcher runs a batch-and-bisect
queue of its own: it tests up to `--batch-size` picks (default 8 with
`--method squash`, 1 with `--method merge`) in one
candidate build, lands them together once it passes, and bisects a failed
candidate until one pick fails alone. A clean batch of N costs one build
instead of N, and no build is ever thrown away for a predecessor's failure.
A release-plz PR (head branch `release-plz-*` or `release-plz/*`) always
builds and lands alone, ending any batch before it, so GitHub ties its release
commit to that PR alone.
The base keeps requiring the `quest land` context nobody reports, with the App
as the ruleset's bypass actor, so GitHub never merges a pick itself and the
watcher is the base's only writer outside an admin's emergency bypass.

Its picks are the open PRs whose auto-merge `quest merge --land` armed, pinned
to their head, in the order they were armed. It ejects, with a comment, a pick
whose head moved since its pin, that lacks a pin, that has a requested change
or unresolved conversations, or whose required check failed. Pins, required
checks, reviews, conversations, and rulesets stay enforced, and ruleset rules
it cannot uphold refuse the queue, as does, every pass, classic branch
protection or a ruleset that refuses a direct push without letting the App
bypass it (`current_user_can_bypass` of `always` or `exempt`), since the queue
lands by pushing to the base. The auto-merge `quest merge --land` enables only
signals the queue, so its method never decides how the watcher lands;
`--method` does, and both the repository's merge settings and a ruleset's
allowed merge methods must include it, and merge commits are refused on a base
that requires linear history. A pick still waiting on its required checks or
a required approval keeps its place, and one another session holds waits,
armed, until its hold clears.

A required check produced only on `quest-queue/<base>/candidate` can be
explicitly classified as candidate-only with repeatable
`--candidate-check <context>` (or `"<context> (from app <id|any>)"` when the
watched base requires the same context name from more than one source). An
unambiguous match is omitted from own-queue PR-head admission while keeping its
ruleset requirement, pinned App identity, other PR-head checks, required
workflows, and PR approvals intact; an unknown or ambiguous declaration waives
nothing and keeps affected picks waiting. On the candidate tip itself, every
required check other than `quest land` — candidate-only and PR-head alike —
still must conclude `success` from its pinned App on that exact tip before the
base advances.

Before building an unheld pick, the watcher checks its `## Caused by` lines.
A line that names a culprit needs a recognized finder. After `found by reviewer`,
give the name of the reviewer who found the bug. It also needs a `severity`
(`low`, `medium`, or `high`). The ejection comment
identifies the lines to fix. Edit the description and pick the same head again.

In the daemon's private repository it merges each pick's head onto the one
before it with the quest merge driver, starting from the base, and commits it
as one squash commit titled `<title> (#<number>)`, authored by the PR's author,
with a `Co-authored-by:` trailer for each other author and co-author of its
commits, and with markers such as `[skip ci]` unbracketed. With `--method merge`, which
allows only `--batch-size 1`, the one pick's candidate is the merge commit of
its head on the base. It pushes the chain to `quest-queue/<base>/candidate`,
which the repository's queue workflow builds on push, diffing against the
chain's merge base with the base; the header of this repository's
`.github/workflows/queue.yml` shows the trigger. A pick that conflicts with the
base itself is dropped, and one that conflicts only with picks ahead of it ends
the candidate before it and builds in a later one. Every push names new
commits, with fresh dates, so GitHub fires a new run for it.

The base's required checks other than `quest land`, reported on the
candidate's tip, decide it. Once they pass, and the base is still the one it
tested, the watcher checks each pick again live: still open, armed with the
same pick at the same head, with no changes requested, unheld, and cleared; a
pick that fails this gives the candidate up, and the next pass ejects it. It then records the landing,
pushes each squash pick's topic branch in the repository, still at the tested
head, to its landed commit (leased on that head, so a writer's push is never
replaced), and fast-forwards the base to the tip in one push leased on the
tested base, so every pick lands as exactly the tested tree or none does.
GitHub marks a PR merged only when a base push brings in the head it already
shows, so the heads move first. It never moves the default branch, or one with
classic protection or rules guarding its history, such as `main` as the head
of a PR into `release`. If the base push fails, or a pick was closed in the
meantime, it puts each moved branch back on its tested head before giving up.
It comments on each PR with the commit that landed and the head it tested. A PR
GitHub does not mark merged within about 15 seconds, as a fork's, is closed,
unless it was pushed to since. On the default branch, each squash commit names
the issues its PR links as closing in `Closes` lines, so GitHub closes them as
it lands, merged or not; a change to those links before the landing rebuilds
the candidate. Its `quest queue` check shows
`Landed` on the PR's head, or on the head it tested once the PR was pushed to
since. An interrupted landing
resumes from its record: a fast-forward whose answer was lost settles, and one
that never happened lands or rebuilds as the candidate stands. A base that
moved during the build, or a pick that left the queue, rebuilds the rest at no
cost to them.

The candidate's push runs its picks' own workflow changes, so a fork can
rewrite any guard that lives there. For a queue workflow on a private runner,
`--refuse-forks` ejects each pick whose head is in a fork, or in a deleted
repository, before its build is pushed, ending a build already under way:
it disarms the PR's auto-merge and comments that fork pull requests cannot use
the private runner, leaving the pick to a maintainer. Every pass also ejects a
contributor's pick (`security_pass`) unless a security pass clears its head and
PR body as GitHub holds them now (`security-pass clear`), and checks again just
before landing it; a bot's head in the base repository needs none.

A candidate of several picks that fails, or still runs after `--timeout`
minutes (60), is bisected at no cost to its picks: they become suspects, its
first half builds next, later picks wait so picks land in order, and a passing
half lands while the rest, implied to hold the failure, go straight to their
own first half. A runner that failed before any of the candidate's code ran
gets one intact retry first. A pick is dropped only once a candidate of it
alone fails, which is also the flake check: after a flaky failure every
suspect lands. A failed or timed-out candidate of one pick, or a pick that
conflicts with the base, drops it as GitHub's queue removes a PR: the watcher
records the drop and failing jobs, disarms auto-merge and comments with the
log tails. Both queues use the same recovery rules.
A re-enqueue arms auto-merge again, pinned to the head, which
puts the PR at the back. A writer's push, a person disarming auto-merge, or a
hold ends a candidate in progress. The drop is recorded before any of its
steps, so a restart finishes it.

A candidate whose push nothing reported on within 5 minutes, neither a GitHub
Actions workflow run nor any required check or status, is pushed again with
fresh dates and a full `--timeout`, up to 2 times, recorded in `queue.json`
across restarts. After that the watcher warns and its `quest queue` check
reports the stall and holds the candidate. A run that starts later gets a full
`--timeout` from then. A failed read of the runs never counts as lost.

Each pick carries an informational `quest queue` check run, never a required
context: its position, the batch or bisection in progress with a link to its
run, and the outcome. When a candidate lands or is given up, the watcher deletes its
branch and cancels unfinished builds. It leaves a run alone when only jobs
named exactly `post` remain, so keep that display name for telemetry.
The first pass deletes the queue
branches an earlier process left behind, an older watcher's per-PR ones
included. Once the base has GitHub's merge queue, the next pass ends any
candidate and completes the checks. The ruleset change that adds the
`merge_queue` rule also replaces the required `quest land` context with the
queue workflow's required check, since GitHub's queue never reports
`quest land` and would stall.

The own queue's token asks for `contents: write` and `pull_requests: write`,
to arm and disarm auto-merge and comment, `actions: write` to read logs and
cancel runs, `checks: write` for its check runs, `statuses: read`, and
`issues: read` for the issues each pick links as closing. Its
pushes ask for `contents: write`, and `workflows: write` for one that carries a
workflow change.

Upgrading a daemon from the per-PR queue switches it to the candidate and the
fast-forward at once, even at `--batch-size 1`: first make its base's queue
workflow build `quest-queue/<base>/**` with its diff base from `merge-base`
rather than `HEAD^2`, move any classic protection or ruleset the App cannot
bypass to one it can, and upgrade only with the queue idle, with no
`queue.json` or `fallback.json` in the state directory, since neither carries
over; a daemon finding either refuses to start a pass. Upgrade a squash daemon
with an explicit `--batch-size 1` first, and drop the flag once it runs clean so
the default of 8 takes over; passing `--batch-size 1` rolls back, and
downgrading the binary needs `queue.json` removed first.

Before upgrading to a daemon that names closing issues in its squash commits,
grant the App `Issues: read` on the installation: GitHub refuses to mint the
own queue's token without it, which stops every pass. Upgrade with the queue
idle, as above, since a `queue.json` from an older daemon is refused.

### Downstream pins

Use Renovate to update the Quest input in downstream `flake.lock` files.
For Windows workflows that still pin an archive, manually update `QUEST_TAG`
and `QUEST_SHA256` together. Use the digest for the exact archive in that
release's `SHA256SUMS`. The watcher never updates other repositories.

### Signals that hold a head

A signal holds a PR's head from landing until it is fixed or answered, since
the review its pick relied on predates it. `quest merge --land` refuses while
one holds, `quest status` lists each as a `signal` line, and a queue takes a
PR that draws one out, ejecting it as `unanswered_signal`, even while it waits
to merge. Nothing waits for a reviewer: a signal the queue reads before the
merge ends the pick. There are two kinds:

- `finding`: an online reviewer's (a bot's, or a review whose body opens
  `Automated review by <name>`) on the head, when the base requires that
  reviewer: on the commit it reviewed, GitHub reports a check posted by the
  bot account the review came from, a check run from its app or a commit
  status it created, as required for the PR. Every GitHub Actions workflow
  posts as `github-actions[bot]`, so a reviewer posting as that account is
  required wherever any Actions job is, and one posting as its own bot from a
  required workflow is not. A review thread
  it opened holds until it is resolved or a writer other than the reviewer
  replies. A `[P<n>]` line in its latest review over the head, counting one
  that only opens threads, holds until a writer's later comment links that
  review. Any other online reviewer, such as CodeRabbit on a base that
  requires none of its checks, is optional: its findings are suggestions and
  hold nothing. A named reviewer posting under a person's account is never
  required this way. GitHub's own review decision and conversation-resolution
  rule still apply to every reviewer they count.
- `decision`: a writer's comment that opens with `Maintainer decision`, not in
  a quote or code block, posted after the head's commit, which therefore cannot apply it. A
  newer commit answers it, as does a writer's later comment that links it.

A deterministic merge or regeneration carries the replaced heads' findings
and decisions since the original pick. The watcher records these before
publishing the replacement, so a later enqueue cannot clear them.

A writer can push to the repository: an owner, or a member or collaborator
whose permission GitHub reports as write or higher. A bot is never one.

## Publish live host metrics

Run `quest host-metrics /etc/quest/host.json` in the foreground on an opted-in
host. Stop with Ctrl-C. Only this command starts the publisher. It needs no
checkout or Quest login. It has no role in gate admission, CI or the durable
records configured by `quest setup`.

Use a private MoQ project. Only `host`, `relay` and `grant` are required.
Use absolute paths, HTTPS (loopback HTTP works for local services), and
public-safe aliases for the host and each resource. The command rejects
unknown fields. Here is a complete example.

```json
{
  "host": "build",
  "relay": "https://cdn.moq.pro/example",
  "grant": "/run/quest/publish.jwt",
  "intervalMs": 5000,
  "node": "http://127.0.0.1:9100/metrics",
  "cache": "http://127.0.0.1:9090/metrics",
  "cgroup": "/sys/fs/cgroup/ci.slice",
  "mounts": [{"id":"data","path":"/data","floorBytes":10737418240}],
  "services": [{"id":"worker","unit":"worker.service"}],
  "disks": [{"id":"storage","device":"sda"}],
  "interfaces": [{"id":"lan","device":"eth0"}]
}
```

The grant file contains a raw signed JWT. On Unix it must belong to the
service user with mode 0400 or 0600. For the example, set `root` to
`example`, `publish` to exactly `["hosts/build"]` (no wildcard spelling)
and `exp` to Unix seconds. The publisher checks these claims locally and
the relay verifies the signature. Replace the file atomically to rotate.
The publisher checks every second and at expiry, disconnects on loss and
waits for a valid grant. Change other settings by restarting.

- Each tick (default interval five seconds) reads configured Prometheus text
  endpoints. Node exporter supplies CPU, memory, pressure, file systems,
  device bytes and systemd failed state. Set `"check":true` on a mount or
  service to use existing textfile checks exclusively. Match by the configured
  `id` label. Expose `quest_service_failed` or `quest_mount_present` as 0/1,
  with `quest_mount_total_bytes`, `quest_mount_free_bytes` for present mounts
  and optional `quest_mount_floor_bytes` overriding the configured floor.
  Absent checks are unchecked. A missing mount is distinct from zero free bytes.
- Omit `node` for native CPU and configured mount checks, Linux and macOS
  memory, and Linux pressure. Device counters then report unavailable and
  services unchecked. Only the optional aggregate Linux cgroup measures CI.
- The cache endpoint supplies `mbx_cache_action_hits_total` and
  `mbx_cache_action_misses_total`. Divide hit deltas by total lookup deltas
  only within an epoch and with a positive denominator. An empty interval
  has unknown hit rate. Local hits can bypass this server entirely.

### View private host broadcasts

Set `QUEST_HOST_DASHBOARD` on the Access-protected server to JSON like this.

```json
{
  "relay": "https://cdn.moq.pro/example",
  "key": "/run/quest/viewers.jwk",
  "viewers": { "viewer@example.org": ["build"] },
  "intervalMs": 5000
}
```

Use an owner-only moq.pro HS256 signing JWK with a key ID, limited to
subscriptions on the listed host paths. Keep it separate from publisher and
`QUEST_HOST_HISTORY` grants. Match the publisher interval. The verified Access
email selects the permitted hosts, including for recorded snapshots. The page
renews a five-minute grant and opens a WebSocket directly to the project
while Attention or System → Fleet is visible.

History shows the latest sample per minute from the past two hours plus
recent live observations. Gaps and stale readings use three recording and
publisher intervals respectively. Free space is the least free measured
mount. Attention flags CPU or memory changes of 30 percentage points or more
between adjacent readings. Hourly records and sender heartbeats are separate.

### Read one snapshot

Give a separate reader a subscribe-only JWT for the same project and path.
Run this as a Bun script at the checkout root with dependencies installed.
The publisher serves complete state on the timed `snapshot` track over
MoQ Lite 07 on WebSocket. Each reader can skip directly to the newest frame.

```ts
import { readFileSync } from "node:fs";
import { Connection, Origin, Path } from "@moq/net";
import { Snapshot } from "@moq/json";
import { parseHostSnapshot } from "./packages/protocol/src/host";

const scope = Path.from("hosts/build");
const origin = new Origin.Producer();
const session = await Connection.connect({
  url: new URL("https://cdn.moq.pro/example"),
  versions: ["moq-lite-07"],
  tokens: [readFileSync("/run/quest/read.jwt", "utf8").trim()],
  consume: origin,
});
const request = origin.request(scope);
try {
  const broadcast = await request.broadcast();
  const reader = new Snapshot.Consumer({ track: broadcast.track("snapshot") });
  try {
    const frame = await reader.latest();
    if (frame) console.log(parseHostSnapshot(frame.value, scope));
  } finally {
    reader.close();
    broadcast.close();
  }
} finally {
  request.close();
  session.abort();
  origin.close();
}
```

Version 1 identifies a producer by `startedAt` and `incarnation`. Its
`sample` increases across reconnects. Times are Unix milliseconds. Key
each source by kind and id. An error retains the last observation with
its original `observedAt`, if any. Deduplicate on that time. Compare
cumulative seconds, device bytes or lookup counts only between observations
in the same epoch. Memory, core counts, mount readings and checks are point
samples. The [fixture](packages/protocol/test/host.json) shows these states.

## Gate CPU-heavy commands

`quest gate [--timeout <duration>] [--tmpfs <size>] <command> [args...]` holds a CPU-heavy command until the host has
room for it, across all of a user's repositories and worktrees:

```sh
quest gate bun run test
quest gate cargo build --release
quest gate --timeout 90m cargo test --workspace
```

Gate a command by the CPU it may use, not by how long it runs. Leave model
calls, such as `quest review`, long-running servers, and quick tools such as
formatters out of the gate: the first two wait rather than compute, a server
would hold its admission for its lifetime, and a quick tool would
only wait for room it barely uses.

The default deadline is 55 minutes from admission, or twice the command's
longest successful run among its last 8 within a week, up to 4 hours, when
that is longer; failed, cancelled, and expired runs never lengthen it. Time
spent queued for resources is outside that budget. Pass `--timeout` to override it. A nested
gate runs immediately and has a deadline only when given `--timeout`.
Gate exits 124 if the deadline expires and also passes through 124 if the
command returns it. At expiry or when the gate's parent exits, gate asks the
command to stop and forcibly stops remaining processes after a short grace
period. Windows terminates the job immediately.

Over SSH, gate the remote command on its own non-pty connection. In a POSIX
shell, use `exec` so the gate replaces the shell as the last command:

```sh
ssh -S none host 'cd <dir> && exec quest gate cargo test'
```

With cmd.exe or PowerShell, run plain `quest gate` as the session's last
command. The local SSH client runs outside the gate. If the SSH server leaves
the gate's parent running after disconnect, the deadline still bounds the
remote command.

On Linux, `--tmpfs <size>` (such as `512M` or `8G`) runs the command on a
private tmpfs of that cap, so scratch writes stay in memory rather than
wearing the disk:

```sh
quest gate --tmpfs 8G sh -c 'TMPDIR=$QUEST_GATE_TMPFS exec bun run test'
```

The tmpfs is mounted at a per-run directory, exported in `QUEST_GATE_TMPFS`,
inside a user and mount namespace of the command's own that keeps the
caller's UID and GID, so files it creates are the caller's; other users and
groups, such as `root`, show as `nobody`, as do the caller's supplementary
groups, which still grant access. Only the command's processes see the mount,
and it and its memory go when the last of them exits, as the gate's owner
ensures once the command ends or is cancelled. A command that fills it gets
`ENOSPC`. The cap adds to the command's memory charge, and while it runs the
part of its cap it has not filled stays claimed against every later gated
command's available memory, so later gated commands cannot start into the
room a tmpfs run may still fill. Its recorded working set leaves out the
tmpfs, which the cap already charges, read as its scope's shared memory up to
the cap.
Keep caches and failure artifacts that must outlive the run on disk. The gate
fails, before admission, on other platforms, where unprivileged user
namespaces are disabled, without util-linux 2.38's `unshare --map-user`, or
for a cap that leaves less than one command's memory of usable memory. A
nested gate, such as one in a `quest test` task, refuses `--tmpfs` before
mounting anything, since it runs inside an admitted command and no admission
would charge its cap; pass it to the outermost gate instead.

Like every command Quest runs, the gated command gets the environment Quest was
started with. Quest never loads the working directory's `.env` files, as Bun
otherwise would, so a repository's `.env.development` cannot override the
variables a gated build was given.

Admission is sized from the host, with no configuration. Each command is
charged what it is expected to hold: the most CPUs it kept busy on average and
the largest working set of its recent runs (see below), or 4 CPUs and one
command's memory, 4 GiB or a quarter of usable memory on smaller hosts, for a
command with none. Usable memory is RAM capped by any container limit and, on
Linux, by the user manager's `background.slice` that gated commands run in. A
command starts once its CPU charge, those of every running command, and those
of every command ranked ahead of it fit the CPU budget, twice the host's
logical CPUs, since a charge is a run's average and commands idle between
phases. The command at the head of the queue starts once nothing else runs but
light commands, however large its charge, so none waits forever.

Working sets are not summed against a memory budget, since a command holds its
peak only briefly. A command instead waits for available memory of its own
working set and those of the commands ranked ahead of it, on top of the working
set of each running command admitted in the last minute, or the last 10 seconds
for a light one, whose memory may not show yet, so a burst cannot all start on
one reading. The head of the queue with nothing heavy running, and a priority
command, need at most one command's memory; on macOS, with nothing gated
running, that head starts whatever memory `vm_stat` reports, since macOS compresses and swaps rather than kill
processes, and a busy Mac's reading would otherwise stall it. On Linux, every other
command also waits while memory pressure, the PSI `some avg10` of the host or of
the `background.slice`, is 10% or more, since charges are estimates.
Those commands and new agents also wait when Linux CPU PSI `some avg10` and
`avg60` are both at least 15%. Each window uses the higher of the host and
background slice readings. This catches contention outside the gate, ignores
short spikes that leave the minute average low, and resumes as soon as either
average drops below 15%. Without PSI the gate skips this check. A command
holds its charge until it exits, and waiting commands check again every
quarter second.

On Linux, available memory includes reclaimable host and cgroup file cache and is bounded
by the cgroups enclosing the command. A new scope shares the user manager's
`background.slice` and its ancestors. Only a command that stays in the caller's
cgroup shares that cgroup's private limits. Before the first command starts,
the slice may have no cgroup. The gate then reads its cap from
`systemctl --user show` and fails on an answer it cannot read. Windows reports
available memory directly. On macOS the gate reads `vm_stat`, counting file
cache and purgeable memory as available, as Activity Monitor does.

Waiting commands start in rank order. Work on an open PR sets
`QUEST_GATE_STAGE=finish` (the `/quest-iterate` and `/quest-review` skills
do), and its commands start ahead of every other waiting
command (`QUEST_GATE_STAGE=start`, the default); any other value fails the
gate. Otherwise commands start first come, first served, except that a `start`
command that has waited 10 minutes ranks with `finish` work that arrived then,
so new work still starts while PR work keeps arriving. A place is freed once
its command starts, its gate is cancelled, or its gate process exits.

Each outermost gate records what its command used when it succeeded or ran at
least 10 seconds however it ended: how long it ran from admission to exit, the
CPUs it kept busy on average, and its peak working set. On Linux in a systemd
scope that is the scope's memory less its inactive file cache, sampled every
half second, or its `memory.peak` for a run too short to sample; elsewhere the
peak the command's owner reports: the Job Object's peak on Windows and the
largest resident set otherwise. Runs are kept per host, as the ledger is, under
`$XDG_CACHE_HOME/quest/gate/runs/<hostname>`, keyed by the command's arguments, the
`QUEST_UNITS` that `quest test` selected, and its directory within the
repository, which every worktree of the repository shares. A command is
charged the most its last 8 runs in the last 7 days used.

A light command, one with 8 recorded runs, each under 10 seconds on at most 1
CPU and 512 MiB, waits in the queue like any other, but may also start ahead
of its turn on room the head of the queue cannot use: its CPU charge must fit
the CPU budget beside every running command's, and the head of the queue must not fit
beside the running commands that are not light.
A head that would fit the CPU budget waits at most for the light commands
already running, which end within 10 seconds, and no new one starts ahead of
it. A light command still waits for available memory of its own working set,
though not for those of commands ranked ahead of it, so a head waiting for
memory may see light commands start ahead of it, each holding back its memory
for 10 seconds. A light command's charge counts against everyone else's while
it runs.

A run cache that cannot be read only warns, and the command is charged as
cold and waits in the queue. One that cannot be written after the command
exits only warns, and leaves the command's charge as it was.

An outermost gate's line in the waits log (`$XDG_STATE_HOME/quest/waits`)
also records `waited`: the milliseconds its admission waited in
the queue for room in the CPU budget (`queue`) and, once there was room, for
`memory` or CPU pressure (`load`). The gate counts from the first blocking reason until admission or
interruption, excluding setup and cleanup. An uncontended run has all zeros.
Session records omit the
split. With host metrics enabled, the gate also uploads it with the run.

A user's admissions on one host are recorded under
`~/.cache/quest/admissions-v4/<hostname>`, whatever the caller's environment or
login session. A gate judges whether another still runs by its process ID, so
on Linux each PID namespace, such as a sandbox's, keeps a ledger of its own,
named `<hostname>-pid<inode>`, and its gates do not count the host's. The home
directory comes from the user database, not `$HOME`; an account missing from
it, as in arbitrary-UID containers, uses
`/tmp/quest-<uid>/admissions-v4/<hostname>`, and refuses that directory unless
only its UID can write it. `quest gate admit` keeps its admissions beside them, in
`agents-v4/<hostname>`.

A check that lands PRs goes ahead of the rest: with `QUEST_GATE_PRIORITY=1` in
its environment, every gate inside the check starts past the queue and the
CPU budget, waiting only for available memory of its working set, at most one
command's, and its command gets
`MBX_SCHEDULER_PRIORITY=normal` unless it sets its own, so
[mbx](https://github.com/jdx/mr-boxington), where installed, schedules its
compiles ahead of lower-priority builds. Its admissions are recorded, so their
charges count against every other caller. Set the variable where the check starts,
such as a merge queue build's workflow, rather than relying on room in the
host's ledger: a container's gates keep a ledger of their own.

Each admission records the gate's process ID and, except on Windows, when the
gate started, and holds its charge until the gate releases it once its command
exits, or the gate process exits. On Windows, which reads no start, the gate
refreshes its admission or place in the queue while it runs or waits, and an
entry frees a minute after its last refresh, so a reused process ID cannot hold
room in the CPU budget or a place in the queue. The gate holds no lock while the
command runs, and it owns the
command's descendants. Once the command exits, any descendant still running is
killed, so a build or test run leaves nothing behind.

Cancelling the gate with SIGINT, SIGTERM, or SIGHUP delivers that signal to
every process it owns, as a terminal's Ctrl-C reaches its whole foreground
process group. Each one runs its own handling, even behind wrappers that would
not pass the signal on: a Bash script blocked on its foreground command, GNU
`time`, which dies without forwarding it, or Just. The gate then waits until
each process that got the signal has exited, so a phase that outlives the
wrappers around it still finishes its cleanup, and only then kills whatever is
left. A second SIGINT, SIGTERM, or SIGHUP kills everything at once. A cancelled
gate exits with 128 plus the signal's number. How far ownership reaches depends
on the host:

- Linux with a systemd 254+ user manager, unified cgroup v2, and Linux 5.14+
  runs the command in its own systemd user scope in `background.slice`, whose
  low CPU weight keeps the desktop session ahead of gated work under contention,
  and owns every descendant, including ones that start their own process group
  or session. Only a process that asks another service manager to start it
  escapes. Where the user manager holds the cgroup `cpu` controller, scopes
  share the CPU per scope rather than per thread, so a many-threaded build
  cannot crowd out a few-threaded test; a CI stage's slice weighs as one
  scope per gated command running in it. Without the controller, scopes share
  per thread as before.
  A cancelled gate waits until the scope is empty. A terminal's Ctrl-C reaches
  only its foreground process group, so the gate interrupts the scope's other
  processes once itself, and kills whatever is left two seconds after the
  command exits. A gate whose scope the user
  manager has not started within 60 seconds fails, naming the scope, and
  cancels its start job; a healthy manager starts one in well under that.
- macOS, and Linux without such a user manager (as in most containers and on
  Ubuntu 22.04), run the command as the leader of a new session and own its
  process group. Nested gates register their process groups with the enclosing
  gate so an enclosing kill reaches them too. Other descendants that move to
  another process group or session are outside it. The command runs under `nice -n 10`. The session has no controlling terminal: the
  command keeps the terminal as its streams, but cannot open `/dev/tty`, and
  Ctrl-Z suspends only Quest. Nothing reports that a process group emptied, so
  the command gets a pipe on descriptor 3, which every descendant inherits
  unless it or a parent closes it, as Bun and Node do for the processes they
  start. A cancelled gate waits until every process holding it has exited,
  including one outside the group that the signal never reached.
- Windows runs the command under a small Bun stub in a Job Object that kills
  every process left in it once the stub exits, and lets none break away. The
  stub runs at below-normal priority, which everything it starts inherits. It
  owns every descendant, including detached ones, and stops them once the
  command exits or the gate is killed. Windows has no signals to forward:
  Ctrl-C reaches every process on the console, and killing the gate
  terminates the job.

A nested invocation runs immediately inside the admitted command. It forwards
signals to its own process group or Linux child cgroup. The enclosing gate can
still kill all nested commands. Outside an admission, a gate inside another
Quest scope runs its command in a separate
background scope, so only the gated command yields the CPU. The new scope is
bound to the enclosing one, whose kill stops it too. Internal compiler or test
worker parallelism remains the command's responsibility.

This repository's `just check` and `just test` run through the gate.

Arguments, working directory, environment, terminal streams, and the exit
status pass through. There is no deadline for the wait for admission. Just
forwards SIGTERM to the command it runs, so that command gets it
a second time. A gate that Just runs therefore takes one more SIGTERM after a
first one as Just's copy, not as a second signal: a SIGTERM to Just's process
group reaches the gate both directly and through Just. A repeated SIGTERM still
kills, though when sent to Just or the gate alone, or when the two copies
arrive together, it takes a third; a repeated Ctrl-C, which Just does not
forward, kills at the second.

## Run CI tests from quest.toml

A repository declares its CI tests, the setup steps they need, and its caching
in a root `quest.toml`, and `quest test` runs the tests a change affects, in
place of a dispatch script of its own. Interactive development recipes stay in
the `justfile`.

```toml
[repo]
merge = "main"                    # the branch PRs merge into; main unless set
stable = "stable"                 # the branch main promotes into and releases publish from; stable unless set
cache = ["devShells.default", "devShells.rust"]  # outputs `quest cache push` publishes
task_cache = "public"             # optional: "public" or "private" to opt into Kixel Quest's remote task cache
invalidate_all = ["package.json"] # a change here runs every task, and every digest reads it
shell = ["nix/", "bun.lock"]      # files the dev shell reads; a change here selects every Nix task
shell_env_cache = true            # set false if a custom shellHook reads untracked local files outside drvPath
ci = true                         # set false to strip CI from every task that sets no ci of its own

[tests.lint]
dev_shell = "rust"
tier = "pr"                       # pr, gate, nightly, release-gate, or weekly
phase = "fast"                    # a pr or gate run finishes fast tests first; main unless set
tags = ["check"]                  # optional labels for quest test --tag
run = "cargo clippy --locked"     # a Bash script, run from the repository root
paths = ["rs/", "Cargo.*"]        # run when a change touches one; any change when unset

[tests.test]
tier = "gate"
run = 'cargo nextest run --profile ci $QUEST_CARGO_PACKAGES'
after = ["codegen"]               # starts once codegen passes, and pulls it in
paths = ["rs/", "Cargo.*"]
exclude = ["rs/**/*.md"]          # never selects the task
inputs = ["test/vectors/"]        # read outside paths, so selects it too
caches = ["mbx"]                  # shared build caches a runner provisions
os = ["linux", "macos"]           # default: linux and macos, or all three with nix = false
capabilities = ["kvm"]            # what a dispatcher routes the task's host on
environment = { RUST_BACKTRACE = "1" }
pass = ["GITHUB_STEP_SUMMARY"]    # the caller's, which a cached task also gets
ci = false                        # never gets CI, so hosts and CI runners share its passes
cpu_features = true               # key passes on this host's CPU instruction-set features too
dev_shell = "rust"                # use devShells.<system>.rust (default: "default")
workspace = "cargo"               # cache the selected Cargo batch; or "js"
exclude_units = ["*-fuzz"]        # crates or packages it never runs
cache = true                      # reuse a pass for the same inputs; see below for the default
junit = "target/nextest/ci/junit.xml"

[tests.test.unit_inputs]
parser = ["fixtures/parser/*.json"]  # read by parser and crates that depend on it

[tests.windows]
tier = "nightly"
run = "cargo build --target x86_64-pc-windows-msvc"
nix = false                       # runs on the host's own tools
os = ["windows"]

[tests.soak]
tier = "nightly"
run = "just soak"
release_gate = false              # signal only: runs nightly, never holds a release

# Runs uncached when a selected test needs it to execute, or --only requests it.
[setup.codegen]
dev_shell = "rust"
run = "cargo run -p codegen"      # writes files the tests after it read
inputs = ["schema/"]              # a change here reaches only those tests
```

```sh
quest test                                 # this host's pr tests the branch affects
quest test --tier gate --fail-fast         # the merge gate
quest test --tier gate --no-phases         # start main-phase tests without waiting for fast ones
quest test --tier nightly --all            # every nightly test for this host
quest test --only test                     # one test, whatever its tier
quest test --only test --all               # every unit of a workspace test
quest test --only test --unit parser --unit cli  # exactly these two crates
quest test --only test --units-empty       # an empty selection from a change router
quest test --tier gate --tag check         # the affected gate tests tagged check
quest test --no-cache                      # run every test, taking no cached pass
quest test --no-remote-cache               # use only this user's disk cache
quest test --no-local-cache                # use only remote cache reads
quest test --tier gate --query --os linux --os macos   # a runner's matrix
quest test --explain-key test --all        # a hash of each part of its cache key
```

By default `quest test` diffs the working tree, untracked files included, against the
merge base of `HEAD` and a base ref: `--base`, else `$QUEST_LAND_BASE`, else
`origin/` and `[repo] merge`. A changed path selects a test when it matches one of
its `paths`, `inputs`, or `unit_inputs`, each a path from the root where `*` and `?` stay within
one segment, a whole `**` segment spans any number, and a matched directory
covers everything under it, and none of its `exclude` patterns. A changed path can also select tests that
depend on an affected test or setup step through `after`, as long as it
survives the exclusions of each one along the chain in the selected tier and
platform. With `paths = []`, inputs and affected producers can still select
a test. `--only` selects the named tests or setup steps and their
prerequisites, though the change still picks a workspace task's units. A test
can declare `tags`, a non-empty list of distinct labels. Setup steps cannot.
`--tag` filters the selection (including `--only`) to tests matching any
requested tag, then adds their prerequisites even if untagged. Repeat
`--tag` to match more labels. Each tag must appear on at least one test in
`quest.toml` or the command fails. A change to `quest.toml` itself, or to a path `invalidate_all`
matches, selects every test of the tier. A change to `flake.nix`, `flake.lock`, or
a path `[repo] shell` matches selects every Nix test and tests that depend
on Nix tasks. Only tasks whose own paths or inputs match the change read its
bytes. The rest name the dev shell by its derivation, so a change that leaves
the shell alone takes their cached passes. So `[repo] shell` suits files the
flake evaluates, whose effect reaches the derivation; a file the shell's hook
reads as it runs belongs in `invalidate_all` or the tasks' `inputs`. `--all` skips the diff. A run of `pr`,
`gate`, `nightly`, or `release-gate` also runs the tiers before it, so the gate
repeats the PR's checks and a nightly on macOS runs the Linux gate's tests
there. `weekly` stands alone: `--tier weekly` runs only weekly tests, and no
other tier's run includes them, so a weekly suite never holds a release. A
weekly test runs `after` only other weekly tests and setup steps.

When a change router already knows the crates or packages to test, repeat
`--unit <name>` to select that exact set without a diff. Each name must belong
to every selected workspace task and pass its `exclude_units` filter.
Duplicates count once. Use `--only` to target specific tasks if the tier
also includes non-workspace tests. Prerequisites still run in full when needed,
so don't also name them with `--only`. For an empty set, pass `--units-empty`
with the same workspace targets. Quest validates the targets, then exits
successfully with `no unit to run`, skipping prerequisites too.
Neither form combines with `--all`, `--base` or `--query`.

On a workspace task, `unit_inputs` maps exact member names to extra
repository-relative patterns. A matching file selects that unit and its
dependents and enters their cache digests, subject to `exclude`. Keep shared
inputs in `inputs`. Quest checks the names when it loads the workspace.
For example, a docs build may read libraries through a tool's dev-dependencies,
which the default JS dependency traversal skips. Declare the sources it reads
to include both those files and their owning packages' runtime resolutions
from `bun.lock` in the docs package's digest.

```toml
[tests.build.unit_inputs]
"@site/docs" = ["packages/lib-*/src/"]
```

Include every source tree the build reads, even a library's own workspace
dependencies. If the tool also uses dev-dependencies whose versions affect
the build, add `"bun.lock"` to this list. Any lockfile change will then
invalidate the docs package and its dependents.

A `nightly` test that sets `release_gate = false` gives signal only: a
nightly run runs it, but a `release-gate` run skips it, so its failure never
holds a release. Only a nightly test takes the key, and no test that gates a
release may run `after` such a test, directly or through others, since a
release-gate run would pull it back in.

A `[setup.<name>]` step, such as code generation or a dependency install, is a
prerequisite rather than a verification: it takes no `tier`, `paths`, or
`cache`. It runs when a selected test that depends on it needs to execute,
or when `--only` requests it or a setup step that depends on it. These
dependencies can be direct or through other tasks. Its `inputs`, less its
`exclude` patterns, select and key only the tests after it. A setup step runs
after only other setup steps. Tests and setup steps share one name space, so
each `after` entry names one. In this section, a task is either.

Tests and setup steps can set `dev_shell = "rust"` to run in
`devShells.<system>.rust`. Use a single attribute name starting with a letter
or `_`, followed by letters, digits, `_` or `-`. Omit it for the default
`nix develop` shell. A missing named shell fails the run. Tasks with
`nix = false` cannot set `dev_shell`.

Each task's digest includes its own shell derivation and the digests of its
`after` prerequisites. A Rust upgrade can therefore leave a JS pass intact
unless that task also depends on a step using the Rust shell. `[repo] shell`
still selects every Nix task when the flake's inputs change.

Each task runs through [`quest gate`](#gate-cpu-heavy-commands), so independent
tasks start together and wait only for the host's room. A task that sets
`nix = false` runs on the host's own tools; every other task needs the
repository's `flake.nix`, a regular file, and runs in the task's selected
shell. An uncached task runs directly when `quest test` is already inside
that shell. Otherwise it uses the environment [the cache](#cached-passes)
captured for that shell over the caller's whole environment. When there is
no reusable capture, including with `--no-cache`, each such task starts
its own `nix develop --command`. The shell names the checkout by setting
`QUEST_DEV_SHELL` to its root, as [`quest.lib.mkFlake`'s](#share-flake-boilerplate-with-questlibmkflake) does, and
`quest test` checks that it holds every variable `nix derivation show` gives for
the task's `dev_shell` (all but its name and outputs), reusing
[the cache's](#cached-passes) evaluation of it or making one. Without `nix` on
`PATH`, the variable alone counts, as the `justfile` sets it to run host tools. A shell without
`QUEST_DEV_SHELL`, or another flake's, such as `nix develop ../other` run from
the repository, or one entered before a toolchain change, is not inside it either. A task [the cache](#cached-passes) keys runs in the dev shell's captured
environment instead. Each task gets `QUEST_TIER`, `QUEST_BASE` (the merge base,
only when diffing), and its `environment`, exported inside the dev shell, and every line
it prints is prefixed with its name. When `MBX_CARGO_SHIM_DIR` is set, as
[Quest's setup-mbx action](#shared-github-actions) sets it, a task in the dev
shell runs with that directory back in front of the shell's tools, so mbx's
Cargo shim, not the shell's Cargo, builds.

A failed task skips the tasks that run after it, while independent ones finish;
`--fail-fast` stops them too.

A `pr` or `gate` run runs in two phases: the tests that set `phase = "fast"`,
such as format, lint, and type checks, and the setup steps they run after,
finish before any other task starts, and once one of them fails, the run starts
no other task. So a typo fails a run in seconds instead of beside minutes of
builds it would throw away. A fast test runs `after` only setup steps and other
fast tests. The phases only order tasks: neither adds to any digest, so a cached
fast pass starts the rest at once. `--no-phases` starts every task together, as
`nightly`, `release-gate`, and `weekly` runs always do, so a format failure never
costs a nightly or release its other signal. A task that passes must write each `junit` and
`metrics` file it declares; a file left from an earlier run is deleted before
the task starts, and two tasks may declare the same file, compared without
case, only when one runs after the other. `quest.toml` must be a regular file,
not a symlink. `--report <dir>` copies them to `<dir>/<task>/junit.xml` and
`<dir>/<task>/metrics.json` for [`quest ci post`](#post-ci-results); `<dir>`
must not exist yet.

Each report must pass Kixel Quest's reader, which refuses a malformed one along
with the whole run it came in: UTF-8 JUnit XML whose root is `testsuites` or
`testsuite`, with no DTD and a named `testcase` only inside a `testsuite`, and
a `metrics.json` of `units`, each measure's unit, and a non-empty list of
`samples` in the [Bencher Metric Format](https://bencher.dev/docs/reference/bencher-metric-format/),
each with an optional full `commit` ID. A malformed report is named, left out
of `--report`, and fails the run once its tasks finish, while its task still
passes, so the tasks after it run; that pass is not cached.

A terminal JUnit failure or error fails the task even if it exits 0. The run
names the failed testcases and keeps the valid report under `--report`.
Failures from retries that eventually passed do not fail the task.

`quest test` executes only the host operating system's tasks. `--query`
accepts any supported operating system and prints the picked tasks without
running them, so a CI runner can plan its legs before installing a
toolchain. Its JSON is one entry per task and operating system (`tier` is
null for a setup step), under
`include` for a GitHub Actions matrix:

```json
{"include":[{"task":"codegen","os":"linux","tier":null,"tags":[],"after":[],"nix":true,"capabilities":[],"caches":[]},{"task":"test","os":"linux","tier":"gate","tags":[],"after":["codegen"],"nix":true,"capabilities":["kvm"],"caches":["mbx"]}]}
```

`quest check` validates `quest.toml` beside the quest tree: every key and
value, that each `after` names a test a run of the task's tier includes (the
same or an earlier tier, or for a weekly test another weekly one) or a setup
step that runs on every OS the task does, without a cycle, that no
release-gating test runs after a `release_gate = false` one, and the root `flake.nix` below.
`quest/core` exports the parser, `parseQuestManifest`, with no
Node or Nix dependency, so a service such as Kixel Quest can validate a
manifest straight from a git tree. `quest check --no-stubs` skips this check.

A `quest.toml` opts the repository into Kixel Quest, which needs Nix, so
`quest check` also requires a regular root `flake.nix`, even when every task
sets `nix = false`, whose `nixConfig` substitutes from Kixel Quest's binary
cache and trusts the key that signs it. Nix reads `nixConfig` only from the
top of `flake.nix`, and asks before using it unless the user trusts flake
configuration (`accept-flake-config = true`). A `substituters` or
`trusted-public-keys` setting replaces what its `extra-` form adds, so when
`nixConfig` sets one, the cache or key must be listed there:

```nix
nixConfig = {
  extra-substituters = [ "https://nix.kixel.quest" ];
  extra-trusted-public-keys = [ "nix.kixel.quest-2:VxG5pPqlpBKsAoH+pudaBvTehL5DRBbkMtblKZnK8qY=" ];
};
```

### Cached passes

A task that sets `cache` takes a pass recorded on this host for the same
inputs instead of running, and records each pass it runs. Its summary line
reads `cached (hit) <task>` or `ran <task> (<seconds>)`, and the closing
count says how many passes were cached. A hit writes the reports it recorded
to the task's `junit` and `metrics` paths and under `--report`. A pass with a
terminal JUnit failure or error is a cache miss.

`cache` is on by default for a Nix test, with three exceptions:

- a test that others run `after`, since a cached pass restores none of the
  files it wrote
- a `nightly` or `weekly` test, such as a benchmark or live interop suite,
  which must run again on the same code; a deterministic nightly test may set
  `cache = true` so a `main` nightly's passes serve the release gate, but a
  weekly test cannot
- a test declaring `metrics`, which describe the run that wrote them

A setup step is never cached.

A pass names the host's CPU architecture and OS. A task whose code picks
paths at runtime by CPU feature, such as SIMD dispatch, sets `cpu_features =
true` so its digest also names the host's instruction-set features: from
`/proc/cpuinfo` on Linux, and `sysctl hw.optional` and `machdep.cpu` on
macOS, less the kernel, hypervisor, and mitigation flags that vary across hosts
taking the same paths. Its pass then replays only on such hosts, and `quest
test` fails when it cannot read them. A task without Nix cannot set it.

A task without Nix is never cached, since nothing pins the host's toolchain.
A cached task, and every task its digest covers through `after`, is keyed: it
runs with only the variables its digest names or the dev shell sets, so nothing
outside the digest reaches it, such as a `SECRET` the caller sets. A task
without Nix has no digest, so a task after one is not cached.

List files the dev shells read in `[repo] shell`. Quest already includes
`flake.nix`, `flake.lock`, and for derivation lookup, the root files
`mkFlake` probes. It checks that those tracked inputs alone reproduce each
shell before reusing its derivation in every worktree of the same clone;
other clones verify their own. If the check fails,
declare missing inputs or avoid embedding the whole flake in the shell.
For relative path inputs rooted in the checkout, such as `path:./sub` naming a
submodule, Quest keys and copies the input's whole tracked working tree, so
existence checks of literal relative paths inside it are covered. Nix reads a
submodule's working tree only while the checkout's own tracked files differ
from its commit, so a clean checkout leaves the lookup to Nix's evaluation
cache. If the filtered copy can't reproduce a shell with a path input, Quest
keeps evaluating it live. External paths, nested or uninitialized submodules,
links out of an input, missing lockfiles and other custom existence probes also
keep evaluation live.

Quest evaluates each distinct shell needed for a digest once per run. The
run's shell evaluation and capture times sum the work across those shells.
When the cache has no environment for a shell's derivation, `quest test`
captures its environment with `nix develop --command env -0`, after the shell's
hook runs, starting from only the stable non-secret inputs below, less the
temporary directories `nix develop` removes when it exits. It persists only the
non-secret environment delta under `$XDG_CACHE_HOME/quest/dev-shell-env` (never
secrets or session IDs), keyed by the derivation path and the stable non-secret
inputs but `PATH`, and merges live carried credentials and session variables
from the caller's environment at runtime. `QUEST_DEV_SHELL` and each output
variable, such as `out`, which `nix develop` points at the checkout's
`outputs/out`, are set again for the checkout that applies the delta, so every
checkout of the same shell, such as each agent's worktree, shares one capture. A
delta that names the checkout anywhere else, or replaces the caller's `PATH`
rather than only putting the shell's tools in front of it, is keyed by the
canonical repository root and the caller's `PATH` too. A repository whose
custom `shellHook` reads mutable untracked files outside the derivation, acts on
the checkout (such as installing dependencies), names the checkout other than by
its path (such as `basename "$PWD"`), or reads caller variables besides those
inputs opts out
with `[repo] shell_env_cache = false` or `QUEST_NO_SHELL_ENV_CACHE=1`, and
`--no-local-cache` neither reads nor writes it;
those options capture fresh with the original carried inputs. Quest also captures
fresh when the cached Nix shell has been collected or the stock hook's mbx Cargo
shim changes. A capture that exports live-only variables, or receives an inline
`NIX_CONFIG`, uses the original carried inputs and stays in memory; a shell
whose hook exports live-only variables is marked so later runs capture it that
way at once.
`--no-cache` bypasses all caches. Each keyed task, and `cargo metadata` while
the run uses the cache, runs directly in that merged environment, without
entering the shell again, so it gets the toolchain its digest names even inside
a stale entered shell. A keyed task gets:

- its `environment`, `QUEST_TIER`, `QUEST_BASE`, and, for a workspace task,
  `QUEST_UNITS` and `QUEST_CARGO_PACKAGES` or `QUEST_BUN_FILTERS`
- the caller's `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`, `CI` (unless `ci = false`), `RUSTFLAGS`,
  `RUSTDOCFLAGS`, `CARGO_ENCODED_RUSTFLAGS`, `CARGO_ENCODED_RUSTDOCFLAGS`,
  `CARGO_INCREMENTAL`, `CARGO_NET_OFFLINE`, and `CARGO_PROFILE_*`,
  `CARGO_BUILD_*`, `CARGO_TARGET_*`, `CARGO_RESOLVER_*`, and `NEXTEST_*` variables, over the
  dev shell's; the digest records each of these variables the task ends up
  with by value, whether the shell or the caller set it (when a hook reads
  flags from an untracked file, set `shell_env_cache = false` so each run
  re-captures them)
- the rest of the captured dev shell's environment, such as its `PATH` and
  whatever its hook exports
- unrecorded, the caller's `PATH`, behind the dev shell's tools, `HOME`,
  `CARGO_HOME`, `CARGO_TARGET_DIR`, `CARGO_BUILD_TARGET_DIR`,
  `CARGO_BUILD_JOBS`, `USER`, `LOGNAME`, `TERM`, `TMPDIR`, `SSH_AUTH_SOCK`,
  `GH_TOKEN`, `GITHUB_TOKEN`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`,
  `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_RUNTIME_DIR`,
  `DBUS_SESSION_BUS_ADDRESS`, `XDG_CONFIG_DIRS`, `XDG_DATA_DIRS`, Nix's `NIX_CONFIG`, `NIX_USER_CONF_FILES`, `NIX_REMOTE`,
  and certificate settings, an agent session's ID, the `QUEST_GATE_*`,
  `MBX_*`, and `AWS_*` variables, and what Windows needs to start a program
- unrecorded, each variable its `pass` list names, such as
  `GITHUB_STEP_SUMMARY` or a proxy, which locates or authorizes rather than
  changes a result

A task with `ci = false`, its own or `[repo] ci`'s, never gets the caller's
`CI`, cached or not, and its digest records none, so a pass on a CI runner
(`CI=true`) serves a host without `CI` on the same commit; set it only on a task
whose result `CI` cannot change, such as one without snapshot tests that `CI`
makes strict. Such a task cannot name `CI` in `pass` or `environment`; one that
sets `ci = true` keeps it over `[repo] ci = false`. Its digest covers those of
the tasks it runs after, so they need `ci = false` too for its pass to be
shared.

Every `QUEST_TASK_CACHE_*` variable and the Actions OIDC request variables
(`ACTIONS_ID_TOKEN_REQUEST_URL`, `ACTIONS_ID_TOKEN_REQUEST_TOKEN`) stay in
`quest test` and never reach task subprocesses, cached or not. `--no-cache`
runs every task and records nothing.

The digest a pass is recorded under covers:

- the derivation of the task's `dev_shell`, from `nix path-info --derivation`
- the task's `run`, `environment`, and report paths, and the host's OS and CPU
- the caller's keyed variables above
- the name and text of each Cargo configuration file, keyed by its origin at
  the repository root, its distance above the root, or its place in Cargo
  home. Relative paths and opaque compiler flags can tie the key to the
  checkout and config directory.
  Unreadable configs and configs that include other files leave the task uncached.
  A Cargo lockfile override also leaves a keyed task uncached.
- the digests of the tasks it runs after, since it may read what they wrote
- the Git ids and tracked state of the files it reads: its `paths` and `inputs`, or every file
  when it declares no `paths`, less `exclude`, plus `invalidate_all`

A modified or untracked file counts as its own bytes, unfiltered, as does a
clean one whose bytes checkout may convert: through a `filter` driver, such as
Git LFS, whose smudge a checkout can skip, a `working-tree-encoding`, or to
CRLF endings by its attributes and `core.autocrlf` or `core.eol`. An untracked nested repository, such as an
agent's worktree, counts as nothing. Git flakes omit untracked files, so
`git add` on a new file or `git rm --cached` changes the digest even when
the file's bytes stay the same.
A pass is recorded only if the task's inputs, and those of the tasks it runs
after, are unchanged once it finishes, so an edit saved while it ran is never
filed under the old contents: the run `lstat`s each file Git listed as it
started, before Git compared or hashed it, and once a batch finishes, checks
that each one the digest read is unchanged, hashing again only those whose
`lstat` moved, and that no file it reads was added since, staged or not, rather
than hashing the tree again. A repository with
submodules hashes the tree again, since a submodule's commit can move with
nothing it `lstat`s changing. A task
reading a submodule with uncommitted changes runs uncached, as do the tasks
after it.

When two hosts miss each other's passes, run `quest test --explain-key <task>`
on each and `diff` the output. Without running a task or reading a pass, it
prints `<unit> <part> <hash>` for the digest and each part of it, with a line
for each keyed variable (`variables:RUSTFLAGS`) and Cargo configuration file
(`cargoConfig:home:config.toml`), and `<unit> uncached <reason>` for each reason
it is not cached. When `after` differs, explain the tasks it runs after. Pass `--all`
or the same `--unit`s on both, since a Cargo batch's digest covers its
selection. It prints no value, but a short one can be guessed from its hash.

The digest leaves out `QUEST_TIER` and `QUEST_BASE`, so a pass holds across
tiers and rebases; a task whose outcome depends on either sets `cache = false`.

A task with `workspace = "cargo"` has a unit per crate of the Cargo workspace
at the repository root, less the crates its `exclude_units` patterns match,
such as `*-fuzz`. `quest test` reads the workspace with `cargo metadata
--locked --all-features`, so a stale `Cargo.lock` fails the run and optional
dependencies count.

A change selects the crates it reaches: those whose files it touches, and the
crates that depend on them. A crate's own `benches/`, and examples, tests, or
binaries whose source lies outside its directory (such as
`test/interop/clients/rust/`), reach that crate alone, under `--only` too.
`--all` and a change to `quest.toml`, an `invalidate_all` path, the dev shell (`flake.nix`,
`flake.lock`, or a `[repo] shell` path), or the root `Cargo.toml` take every
crate. A `Cargo.lock` change selects the crates whose resolved packages it
adds, removes, or changes, with their dependents, and every crate when the base
has no lockfile, either side does not parse as format 3 or 4, tables besides
the packages differ, or the lockfile and `cargo metadata` disagree. So
does a task another task runs after, which needs all its work, and a task a
change reaches through a task it runs after, such as generated code no crate's
files hold.

The cache reuses passes only for the same complete selection and build inputs.
Cargo unifies dependency features across the crates it builds together, so a
miss for any selected crate runs the entire selection in one invocation, with
`QUEST_UNITS` naming them, space-separated, and `QUEST_CARGO_PACKAGES` holding
a `-p <package ID>` for each, such as `cargo nextest run
$QUEST_CARGO_PACKAGES`. A package ID names a workspace crate even where a
registry package shares its name. The command, or a script it runs, must test
exactly those crates. When that run exits 0 and its `junit` report is valid
and records no failure, each crate passes and records its pass under its own
digest, with the testsuites of the report whose nextest test binary names it
(`crate`, or `crate::target`), which `--report` copies to
`<dir>/<task>/<crate>/junit.xml`; nextest setup-script suites
(`@setup-script:<id>`) stay out of crate caches and are copied to
`<dir>/<task>/junit.xml` under `--report`. A report naming a crate the run was not
given fails every crate of the run. A failed run records no pass, so its
crates all run again, though `--report` still gets each crate's share of its
report and any setup-script suites. The task's declared report holds the last run's whole
report, while a hit replays its pass's share under `--report` alone. A
workspace task cannot declare `metrics`, which no crate could own.

The batch digest reads:

- each selected crate's directory and those of its path dependencies, without
  those dependencies' dev-dependencies or `benches/`, plus the directories of
  targets they build outside them
- the registry and Git packages the selected crates resolve to, with their features
- the full `Cargo.lock`, the root `Cargo.toml`, and every local package manifest
  discovered by Cargo
- `.cargo/config.toml`, `rust-toolchain.toml`, and `.config/nextest.toml`
- files outside the member crates that the task's `paths` select
- the commit of a submodule holding any of those crates
- the task's `inputs` and the selected crates' and their dependencies' `unit_inputs`
- the digests of the tasks it runs `after`

A batch runs uncached if any selected crate's closure declares a path crate
that `cargo metadata` lists nowhere, such as an optional one enabled only by
a task's `--features` on a crate outside the workspace.

A task with `workspace = "js"` selects and caches individual packages the root
`package.json`'s `workspaces` lists, by directory or with `*` and `**` globs,
less those its `exclude_units` patterns match. Each package's name must be a
valid lowercase npm name, and `bun.lock` must hold every package's
dependencies as its `package.json` declares them, as `bun install
--frozen-lockfile` checks. A change selects the packages whose files it
touches, and the packages that depend on them through any kind of dependency,
by name or through a `workspace:` path under an alias;
a package's own `bench/` reaches that package alone. A change to the root
`bun.lock` selects the packages whose locked closure it changes, resolving each
again through the base's `bun.lock`, and takes every package when the base has
no `bun.lock`, either does not parse, or they differ outside their packages and
workspaces (such as overrides or patches), as does a change that takes every
crate above. Each package that misses runs at
once in a run of the task of its own, with `QUEST_UNITS` naming it and
`QUEST_BUN_FILTERS` holding its `--filter=<package>`, such as `bun run
--elide-lines=0 $QUEST_BUN_FILTERS test`, which runs the package's `test`
script, so a package that exits 0 records its pass whatever its siblings do,
and only the failed ones run again. The runs start together, so a package's
script must not need a workspace dependency's script to have run first, as a
cached or diff-skipped dependency never runs either. The command, or a wrapper script reading
either variable, must test exactly that package; Bun skips a filtered package
without the script, so leave such packages out with `exclude_units`. A task
that declares a `junit` report, which concurrent runs would write over, runs
its misses in one run instead, naming them all, and a failed run records none
of their passes. That report, written from the repository root as `bun test
--reporter=junit` and Vitest write it, gives each package the testsuites whose
file lies in its directory, which `--report` copies to
`<dir>/<task>/<package>/junit.xml`, a scoped name's `@` escaped as `%40`; a
testsuite outside the run's packages fails them all.

Each package's digest reads:

- its own directory, and those of the workspace packages it depends on, without
  their dev-dependencies or their `bench/`
- the files its sources, and those of the workspace packages it depends on
  but their `bench/`, name outside their directories by a relative path, such
  as `../../cli/src/bin.ts` or a fixture directory, and each source file those
  import by a relative path in turn, wherever it lies, a `.js` specifier
  loading its TypeScript source
- the `bun.lock` packages its closure resolves to, and those of the root
  package and of each workspace package whose source it reaches that way, since
  any package may load them
- the root `package.json`, `bunfig.toml`, and `.npmrc`
- files outside the member packages that the task's `paths` select
- the task's `inputs`, such as a preload `bunfig.toml` names, and the package's and
  its dependencies' `unit_inputs`, including their owners' runtime resolutions
- the digests of the tasks it runs `after`

A file a test reads only through a path its source builds at runtime, such as
`join(dir, "..", "cli")`, is no literal, so name it in `inputs` or spell it as
one relative literal.

Passes live in `$XDG_CACHE_HOME/quest/tasks`, or `~/.cache/quest/tasks`, at
most 256 MiB, least recently used first out. Shell derivation paths and
sanitized environment deltas live beside them in `dev-shell-drv` and
`dev-shell-env`, at most 16 MiB each. A cached pass is trusted as if the task ran, so these directories
are trusted only as far as the user account that holds them, and `quest test`
refuses a directory another user owns or can write. When `quest.toml` sets
`[repo] task_cache = "public"` or `"private"`, a disk miss looks for the same
digest in Kixel Quest by GitHub repository, OS, and CPU, and a remote hit
replays its reports and warms the disk cache. `--no-local-cache` skips
all disk caches and uses the remote cache for reads only. A
Cargo task's selection hits remotely only when every crate in it does.
Unconfigured repositories stay on disk. Public repositories allow anonymous
reads or reads with `QUEST_TASK_CACHE_TOKEN`; private repositories read with a
read-only org token in `QUEST_TASK_CACHE_TOKEN` and skip remote lookup cleanly
when no token is configured locally.

To share passes across accounts or hosts, first set `task_cache = "public"`
or `"private"` under `[repo]` in the client repository’s `quest.toml`. Without
it, Quest skips remote lookups and uploads even with `QUEST_TASK_CACHE_URL` set.

Start one server with a dedicated
directory and two files, each holding a different random base64url token.

```sh
quest cache serve --listen 127.0.0.1:0 --dir ~/.cache/quest/served-tasks \
  --read-token-file /run/secrets/cache-read --write-token-file /run/secrets/cache-write
```

Port `0` selects a free port. Use a direct loopback or Tailscale IP in `--listen` and set
`QUEST_TASK_CACHE_URL` on clients to the URL the server prints. Both files are required
outside loopback. Tokens apply to all repositories on this server. It keeps
the most recently used passes up to `--max-bytes` (256 MiB by default).
A pass larger than that budget is evicted immediately. SIGINT, SIGTERM and
SIGHUP drain uploads before exit.

`QUEST_TASK_CACHE_URL` replaces `https://kixel.quest`. It must use HTTPS,
or plain HTTP to `127.0.0.1`, `[::1]`, or a Tailscale address (`100.64.0.0/10`,
`fd7a:115c:a1e0::/48`). Use `QUEST_TASK_CACHE_URL_TOKEN` for reads or
`QUEST_TASK_CACHE_URL_WRITE_TOKEN` to read and upload passes. `--no-local-cache`
disables uploads. A local disk hit skips execution and never uploads the cached pass.
Without a token, public repositories read anonymously and
private ones skip the lookup. Give a write token only to accounts that never
run unreviewed code. Only the configured server gets its token. A presigned
Kixel Quest storage URL gets none. `QUEST_TASK_CACHE_FALLBACK_URL`, such as
`https://kixel.quest`, is looked up read-only for what the first server misses,
and its hits are not copied back. A fallback other than Kixel Quest gets no
token, so it serves only public repositories, anonymously.

Instead of the variables, a host can keep these settings in
`$XDG_CONFIG_HOME/quest/task-cache.json` (`~/.config/quest/task-cache.json`),
readable only by its owner (`chmod 600`):

```json
{
	"url": "http://100.64.0.7:8080",
	"fallback_url": "https://kixel.quest",
	"read_token": "...",
	"write_token": "..."
}
```

Only `url` is required. Each run rereads the file, so replacing it atomically
rotates tokens without restarting runners. Any non-empty
`QUEST_TASK_CACHE_URL`, `QUEST_TASK_CACHE_FALLBACK_URL`,
`QUEST_TASK_CACHE_URL_TOKEN`, or `QUEST_TASK_CACHE_URL_WRITE_TOKEN` makes the
environment the only source and the file is ignored, so a read-only setup
never picks up the file's write token. `QUEST_TASK_CACHE_TOKEN` and Actions
OIDC stay in the environment. Mount the config directory, not the file, into
a container, so a replaced file shows on the next run.

Plain HTTP does not authenticate the server: while it is down, another local
account could bind its port and collect the token. A privileged port prevents
this on Linux but not on macOS, where any account may bind one, so there serve
loopback only on hosts whose accounts you trust. Keep the cache host in
`NO_PROXY`, or a configured HTTP proxy receives its requests and token.

Protected GitHub Actions pushes and schedules on `main`, `nightly`, and
`stable` publish valid new passes for their checked-out commit when the
repository opts in with `[repo] task_cache` and the caller grants
`id-token: write`. A cache server that refuses a request (HTTP `4xx` other
than a miss) or names a download outside its storage stops the run. One that
does not answer (transport error, timeout, or HTTP `5xx`) logs one skip line
and is skipped for the rest of the run: lookups fall back to
`QUEST_TASK_CACHE_FALLBACK_URL` or miss, and passes still land on disk. A
public repository whose owner Kixel Quest does not serve (as on a fork)
likewise logs one skip line, misses remotely, and uploads nothing. Use
`--no-remote-cache` offline to keep disk caching, or `--no-cache` to bypass
all caches. A host's merge queue keeps its passes under its runner's own user,
and runs `--no-local-cache` (remote reads only) or `--no-cache` when that user
also runs code no one reviewed.

### Publish to the Nix cache

List each task shell in `[repo] cache` to publish it, for example
`cache = ["devShells.default", "devShells.js", "devShells.lint"]`.
`quest cache push` builds the flake outputs `[repo] cache` lists, each named
without its system (`devShells.default` builds
`devShells.<system>.default`, through `nix develop --profile` so the closure
holds everything the dev shell needs), and publishes every path of their
closures that `nix.kixel.quest` lacks. It holds no storage key and no signing
key: each request carries the job's GitHub Actions OIDC token for the audience
`kixel.quest`, each NAR goes straight to storage through a URL Kixel Quest
presigns, and Kixel Quest signs each narinfo.

Given store paths instead (`quest cache push /nix/store/...`), it builds
nothing and publishes their closures: outputs the job built itself, such as
with `--override-input` or from a flake outside the repository root, which
`[repo] cache` cannot name. The job keeps each one rooted until the push ends.

Once the push succeeds, it prints each output store path it built or was given
to stdout, one per line, including those the cache already held, so a job can
read them back from the cache. Progress goes to stderr.

Run the job directly in the repository's `.github/workflows/nix-cache.yml`.
The cache checks that both the caller and the job come from that file at the
run's ref.

```yaml
jobs:
  cache:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write # the OIDC token quest cache push authenticates with
    steps:
      - uses: actions/checkout@<sha>
      - uses: kixel-ai/quest/.github/actions/setup-nix@<sha>
      - run: nix run github:kixel-ai/quest/<sha> -- cache push
```

Kixel Quest picks the cache from the token, and refuses every other run:

- a public repository's protected `main` or `stable` run writes the CI cache,
  which drops a path 30 days after its last upload, so each push also copies
  every path it reused onto itself when its NAR or narinfo is over 7 days old,
  keeping each one at least another 23 days, and fails if the cache no longer
  holds one;
- its protected tag run writes the release cache, which keeps every path,
  uploading each one the release lacks even when the CI cache holds it, for a
  `v*` tag or another tag whose rulesets let only admins, maintainers, or Apps
  create or move it;
- a private repository's run writes only the private cache.

Quest retries requests to Kixel Quest on `500` or `503` and uploads to R2 on
`429`, `500` or `503`. It retries twice at most, after one and five seconds.
Other failures stop the push immediately.

### Post CI results

`quest ci post` posts a GitHub Actions job to the visibility server's
`/ingest/ci`, at the origin `QUEST_INGEST_URL` names: its run attempt and
`GITHUB_WORKFLOW`, its `--job` name, its `--status` (`success`, `failure`,
`cancelled`, or `skipped`), its `--started-at` time, and its `--ended-at` time
(now unless given, for a later job posting another's end). Each
job of a run attempt posts under its own `--job`, such as its platform, as a
post replaces an earlier one of the same job. With `--report <dir>`, the directory `quest test --report` wrote,
it also posts each test of every `junit.xml`, its status `failed`, `flaky`
(failed, then passed on retry), `passed`, or `skipped`, a test reported twice
keeping its worst, with its failure message cut to 16 KiB, and each benchmark
point of every `metrics.json` measured at `GITHUB_SHA`, a measure sampled twice
keeping its later point in file and path order. A run too large for one post goes in several.

It authenticates with the host's ingest token in `QUEST_INGEST_TOKEN`, or in
`ingest.json` when the job sets neither ingest variable, as on a self-hosted queue runner, else with the job's OIDC token for the
audience `kixel.quest/ci`, which Kixel Quest takes only for that run attempt. It
checks everything before sending anything and exits 1 when a report cannot be
read or the server refuses a post, so a workflow that must not fail for it
runs it with `continue-on-error`. Every step of a job with `id-token: write`
can mint a token, so a job running untrusted code, such as tests and their
dependencies, posts from a separate job, as `platform.yml` does. A job running
only trusted code posts itself:

```yaml
- id: start
  run: echo "at=$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$GITHUB_OUTPUT"
- id: run
  run: quest test --tier nightly --all --report "$RUNNER_TEMP/quest-report"
- if: ${{ always() && steps.run.outcome != 'skipped' }}
  continue-on-error: true
  env:
    QUEST_INGEST_URL: https://kixel.quest
    STATUS: ${{ job.status }}
    STARTED: ${{ steps.start.outputs.at }}
  run: |
    args=(--job nightly --status "$STATUS" --started-at "$STARTED")
    # quest test writes no reports when it stops before running anything.
    if [ -d "$RUNNER_TEMP/quest-report" ]; then args+=(--report "$RUNNER_TEMP/quest-report"); fi
    quest ci post "${args[@]}"
```

### Measure CI stages

Run each stage once with a unique name and a fresh `QUEST_CI_METRICS_DIR` per job
attempt. `quest ci run --stage <name> -- <command...>` returns the command's exit
status and appends to `stages.jsonl` even on failure. `quest ci post --stages <path>`
accepts that file, a JSON array, or TSV with a header. It can also take `--report`.

```json
[{"name":"compile","status":"success","wallMs":210,"cpuMs":316.5,"peakMemoryBytes":45000000}]
```

Each row needs `name`, `status` and whole `wallMs`. The job sums measured counters
and keeps the maximum peak across sequential stages. Stage detail includes CPU,
peak memory and Nix builds. Job totals also include `ioReadBytes`, `ioWriteBytes`,
`psiCpuMs`, `psiMemoryMs`, `psiIoMs`, `nixSubstitutedPaths` and `nixDownloadedBytes`
when measured. Linux uses a fresh systemd scope where available. Otherwise it
uses runner cgroup deltas (other activity in the same cgroup can contribute)
and the child's peak RSS. Direct `nix` commands use internal JSON logs to count
`nixBuiltPaths` and substitutions. Out-of-scope Nix daemon CPU is excluded.
Job duration includes setup, while resource totals cover wrapped commands.

For a public repository, use an ephemeral GitHub-hosted `post` job. In private
repositories replace `ubuntu-latest` with an isolated, single-use self-hosted
runner. Install a trusted pinned Quest in each job. Keep candidate code and
host tokens out of `post` and OIDC off the build and any persistent pool.
This example uses a job named `build`. For reusable workflows use the qualified
job name as in [Queue](.github/workflows/queue.yml). The required check must
depend only on the build.

```yaml
jobs:
  build:
    runs-on: self-hosted
    permissions:
      contents: read
    steps:
      # Check out the candidate and install the pinned CLI first.
      - run: quest ci run --stage package -- nix flake check
        env:
          QUEST_CI_METRICS_DIR: ${{ runner.temp }}/metrics
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        if: always()
        continue-on-error: true
        with:
          name: stages-${{ github.run_attempt }}
          path: ${{ runner.temp }}/metrics/stages.jsonl
  post:
    needs: build
    if: always()
    continue-on-error: true
    runs-on: ubuntu-latest
    permissions:
      actions: read
      id-token: write
    steps:
      # Install only the trusted CLI here.
      - id: stages
        continue-on-error: true
        uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with:
          name: stages-${{ github.run_attempt }}
          path: ${{ runner.temp }}/metrics
      - continue-on-error: true
        env:
          QUEST_INGEST_URL: https://kixel.quest
          DOWNLOAD: ${{ steps.stages.outcome }}
          GH_TOKEN: ${{ github.token }}
        run: |
          job=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/attempts/$GITHUB_RUN_ATTEMPT/jobs?per_page=100" \
            --jq '.jobs[] | select(.name == "build")')
          # A post-only rerun has no build in this attempt.
          [[ -n "$job" ]] || exit 0
          args=()
          if [[ "$DOWNLOAD" == success ]]; then args+=(--stages "$RUNNER_TEMP/metrics/stages.jsonl"); fi
          quest ci post --job build --status "$(jq -er .conclusion <<<"$job")" \
            --started-at "$(jq -er .started_at <<<"$job")" --ended-at "$(jq -er .completed_at <<<"$job")" \
            "${args[@]}"
```

### Shared GitHub Actions

Pin shared actions and reusable workflows to a release tag's commit.

- `.github/actions/setup-nix` installs Nix trusting the flake's `nixConfig`,
  so `nix.kixel.quest` serves the dev shell. On Windows, where Nix does not
  run, it does nothing.
- `.github/actions/setup-mbx` puts [mbx](https://github.com/jdx/mr-boxington)'s
  Cargo shim on `PATH` against a remote cache, whose key every later step sees
  as `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, plus `AWS_SESSION_TOKEN`
  for temporary R2 credentials. The action outputs the
  `mbx-version` it uses: the input's, or when that is empty, the `mbx` already
  on `PATH`, else the latest release. With `auth: oidc`, a job of a public
  repository whose owner Kixel Quest's cache admits, granting
  `id-token: write`, trades its OIDC token at
  `https://kixel.quest/mbx/credentials` for a key to the shared public bucket
  that expires six hours after it is minted, writing only
  from a protected `main`'s push or schedule; any other owner is refused with
  403. Omit `mbx-write` for that policy or pass `false` to request a read-only
  key even on `main`. OIDC rejects `mbx-write: true`. With `auth: static`, it
  takes `mbx-remote`, `mbx-endpoint`, `mbx-region`, `mbx-access-key-id`, and
  `mbx-secret-access-key`. Static jobs read unless you pass `mbx-write: true`.
  Writers need full Git history at `path` (default `.`) so mbx can seed new
  manifests from earlier `Cargo.lock` revisions. Readers can use shallow
  checkouts. Only the setup probe uses `probe-retries` (0–6, default 6) for
  transient HTTP failures with jitter. The action refuses self-hosted runners,
  which keep their own cache.
- `.github/workflows/platform.yml` runs a tier's macOS and Windows tasks and Linux nightly batches on
  GitHub's runners, one job per operating system, with `quest` built from the
  workflow's own commit. Each job uploads its `--report` directory as is, even
  when a task failed, as `kixel-metrics-<os>-<arch>`. A small `post` job per
  operating system then posts that job's result and reports with
  [`quest ci post`](#post-ci-results) to `ingest-url` (`https://kixel.quest`
  unless set) as the job `<os>-<arch>`. Its caller grants `actions: read` for
  checkpoint lookups and `id-token: write` for reporting and protected caches.
  Windows and uncached macOS tests have only contents and Actions read
  permissions. Protected Linux batches and weekly jobs plus opted-in macOS
  jobs can mint OIDC tokens. This includes manual batch dispatches on main.
  `quest test` strips OIDC from task environments, but code with access to
  its parent process can still mint a token. Pass `no-cache: false` to use
  the task cache. When the tested SHA differs from the authenticated
  workflow SHA, post only run status and omit the metrics artifact. A
  `post` job never fails the run, and re-running one alone posts nothing, since
  its token covers only its own attempt. Without `base` it runs every task
  (`--all`).
- `.github/workflows/npm-publish.yml` runs a publish script in the dev shell
  on a GitHub-hosted runner with `id-token: write`, for npm's trusted
  publishing, which accepts no other runner. npm checks the calling workflow's
  file name.

```yaml
jobs:
  platform:
    uses: kixel-ai/quest/.github/workflows/platform.yml@<sha> # vX.Y.Z
    permissions:
      contents: read
      actions: read
      id-token: write # only for the post jobs' OIDC token
    with:
      tier: nightly # or release-gate, with base: ${{ github.event.merge_group.base_sha }}
      # no-cache: false # opt in on macOS when quest.toml sets [repo] task_cache
```

```yaml
jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write # the OIDC token setup-mbx trades for a cache key
    steps:
      - uses: actions/checkout@<sha>
        with:
          fetch-depth: 0 # OIDC can grant writes on protected main.
      - uses: kixel-ai/quest/.github/actions/setup-nix@<sha>
      - uses: kixel-ai/quest/.github/actions/setup-mbx@<sha>
        with:
          auth: oidc
      # A quest.lib.mkFlake dev shell puts mbx's Cargo shim back ahead of its own Cargo.
      - run: nix develop --command cargo test
```

### Nightly batches

Copy [Windows](.github/workflows/windows.yml) for the six-hour schedule, concurrency
group, manual inputs and matrix. Call [batch.yml](.github/workflows/batch.yml)
with the JSON array of required suite ids. Give each architecture its own id.
Run [platform.yml](.github/workflows/platform.yml) once per pending suite,
passing its id, a single OS and the same optional `head`. A named dispatch
tests a full SHA on main's first-parent history up to the workflow SHA.
An ordinary dispatch runs without checkpointing. For a bisect, dispatch
with `only` and one architecture to run just that task and its prerequisites.

On protected main, use `os: '["linux"]'` or `os: '["macos"]'` with
`no-cache: false`. Public batches use the flake's Nix caches, read-only
mbx and the task cache configured in `quest.toml`. Scheduled runs may
publish passes. Windows tests hold no OIDC token. Use a separate weekly
schedule with `tier: weekly` and no batch inputs for signal-only work.

A suite rechecks history at startup. The post job's name records
`quest-v1 schedule <suite> <base>..<head> green <finished-ms>` (or `callback` and/or
`red`, with `root` for the first interval). The last field is the test completion time in Unix milliseconds. This keeps the tested commit
separate from the workflow SHA used for OIDC. The verdict covers release
tasks only. A failing signal-only task still fails its job. External suites
can use the same marker in a downstream job name once the test really ran.
Use the suite mode of [batch.ts](scripts/nightly/batch.ts) on the selected
checkout for the fresh range and marker prefix. Never mark an ordinary
dispatch, a setup failure, a skipped test or a signal-only suite.

For promotion, set `promote: true` on the batch and call
[promote.yml](.github/workflows/promote.yml) after all suite jobs, including
when they fail or skip. In this example the suite matrix job is `tests`.

```yaml
  promote:
    needs: [batch, tests]
    if: "!cancelled() && github.event_name == 'schedule' && needs.batch.result == 'success'"
    uses: kixel-ai/quest/.github/workflows/promote.yml@<sha>
    permissions:
      contents: read
      pull-requests: read
      actions: write # only the cancellation job
    with:
      suites: ${{ needs.batch.outputs.suites }}
      pending: ${{ needs.batch.outputs.pending }}
```

Restrict the `promotion` environment to protected main and give it
`PROMOTION_TOKEN` with repository contents and pull request write access.
Only the publisher receives it. It rechecks the suite evidence and the
stable and bot tips before updating `quest-sync/main-to-stable`. Merge
manually. A failed refresh retries on the next schedule.

- Stock promotion uses the verified SHA without bumps. Repositories that
  version packages must pass `preview: ./path`. The executable receives
  main SHA, stable SHA and latest published release label (or `none`).
  Print a nonempty JSON array of `{name, version, breaking}` from the
  release tool's dry run. Each breaking flag is a boolean.
- For a cut, pass `cut: ./path`. The executable's `lookup MAIN STABLE`
  prints a JSON object mapping gitlink paths to full resolved SHAs.
  Its `build MAIN STABLE INPUTS_JSON` prints `{inputs, candidate, body?}`
  or `{inputs, noChange: true}`. The candidate is a local commit with
  stable and main as parents in that order. Keep diagnostics on stderr,
  exit nonzero on error and never push. Cuts start as drafts. Mark the PR
  ready after review to retain that tip on main or pin drift. A stable-only
  backport requires a fresh draft.

## Share flake boilerplate with quest.lib.mkFlake

`quest.lib.mkFlake` builds a repository's per-system flake outputs with
auto-detected language toolchains and formatters, so its `flake.nix` pins only
`quest` (with `nixpkgs.follows = "quest/nixpkgs"` so shared build caches align):

```nix
{
  inputs = {
    nixpkgs.follows = "quest/nixpkgs";
    quest.url = "github:kixel-ai/quest";
  };

  outputs =
    { self, nixpkgs, quest }:
    quest.lib.mkFlake {
      inherit self nixpkgs;
      perSystem =
        { pkgs, system }:
        {
          packages.default = pkgs.callPackage ./package.nix { };
        };
    };
}
```

It adds to what `perSystem` returns, for each of `systems` (`x86_64-linux`,
`aarch64-linux`, and `aarch64-darwin` unless set), with nixpkgs imported with
`overlays`:

- `devShells.default`, `pkgs.mkShell` called with `shell`, holding `shell.packages`
  (each replacing the preset of the same name) ahead of
  the repository's `treefmt`, base developer tools (`just`, `jq`, `git`,
  `gh`, `direnv`, `shellcheck`, `shfmt`, `nixfmt`, `taplo`, plus `actionlint`
  and `zizmor` when `.github/` exists, and `util-linux` on Linux for `flock`),
  and auto-detected language presets:
  - **Rust** (`Cargo.toml`, override with `rust = false` or `{ toolchain, profile, extensions, targets, tools }`):
    adds `rust-overlay`'s toolchain from `rust-toolchain.toml` (defaulting to
    `minimal` with `rustfmt`, `clippy`, `rust-src`, `rust-analyzer`, and
    `llvm-tools`, or `stable.latest` when absent; list `rust-toolchain.toml` in
    `quest.toml`'s `[repo] shell` so toolchain bumps re-select Nix tasks),
    `cargo-nextest`, `cargo-deny`, `cargo-shear`, and `cargo-sort`, and enables
    `treefmt`'s `rustfmt` using that toolchain.
  - **TypeScript / JS** (`package.json` or `tsconfig.json`, override with
    `ts = false` or `{ bun, tsc, biome }`): adds `bun` and `typescript`, plus
    `biome` (and `treefmt`'s `biome` using the checkout's config) when
    `biome.jsonc` or `biome.json` exists.
  - **Python** (`pyproject.toml`, override with `python = false` or
    `{ uv, ruff, pyright, pytest }`): adds `uv`, `ruff` (and `treefmt`'s
    `ruff-format`), `pyright`, and Python with `pytest`/`pytest-asyncio`/`pytest-timeout`.
  It sets `QUEST_DEV_SHELL` to the nearest
  directory up holding `flake.nix`, so `quest test` and `quest fmt` run
  there without entering the shell again once they confirm its toolchain is
  that checkout's. Its derivation holds no bytes of `flake.nix` or
  `flake.lock`, so an edit that keeps the toolchain keeps every cached pass.
  Last, after `shell.shellHook`, it runs `quest.lib.mbxShellHook`, which puts
  the Cargo shim `mbx setup` installed ahead of the shell's toolchain, so a
  bare `cargo` compiles through mbx; without
  mbx or its shim, the toolchain's Cargo stays first.
- `devShells.rust`, `devShells.js` and `devShells.py` for the enabled
  language presets, and `devShells.lint` for the shell, Nix, TOML and
  GitHub linters and formatters. Each includes Git, `util-linux` on Linux
  and the checkout marker. Rust also runs the mbx hook. Interactive tools,
  the combined `treefmt` wrapper and `shell.packages` overrides stay in `default`.
  A `perSystem.devShells` entry can replace a preset or add a shell.
  To extend a preset, use e.g. `devShells.server = pkgs.mkShell { inputsFrom = [ self.devShells.${system}.js ]; packages = [ pkgs.clickhouse ]; };`.
- `formatter`, the same `treefmt` (with `nixfmt`, `shfmt`, `taplo` when
  `.taplo.toml` or `taplo.toml` exists, and any detected language formatters
  enabled via `lib.mkDefault`, customizable via `fmt`), which `nix fmt` runs.
- `checks.quest`, which runs `quest check` on the flake source with its own
  sandboxed CLI. Override the binary with `perSystem`'s `quest` or replace
  the check with `checks.quest`.

Keep the flake input for the library and shared nixpkgs. Update it on your
normal dependency schedule. The shells leave `quest` on the host PATH, so
remove explicit Quest packages from existing shells and local mise configs.
Hosted runners without Quest can use `nix run github:kixel-ai/quest -- check`.

`devShells.default` and `formatter` are always these; `perSystem` adds other
shells and outputs. A flake that calls `pkgs.mkShell` itself runs the same
hook last:

```nix
pkgs.mkShell {
  shellHook = ''
    # The shell's own setup.
  '' + quest.lib.mbxShellHook;
}
```

`treefmt-nix` builds `treefmt` inside Quest's flake, so `fmt` takes any of its
[`programs`](https://github.com/numtide/treefmt-nix) and `settings` with no
input of the repository's own.

```sh
quest fmt                        # format the repository
quest fmt --fail-on-change src/  # treefmt's own arguments
```

`quest fmt` passes every argument after `fmt` on, `--help` and `--root`
included (`quest help fmt` prints its own help, and Quest's `--root` goes
before `fmt`), and runs that `treefmt`, which finds the repository
root itself and reads paths from the current directory: directly inside the dev shell, after
one cached Nix evaluation confirms its toolchain, and through `nix develop --command` outside it. A
`[fmt]` table in `quest.toml` replaces it: `quest fmt` runs its `run` script
from the repository root, with its `environment`, the arguments as `$1`
onward, and the dev shell unless it sets `nix = false`, on the `os` it lists
(Linux and macOS by default, or all three with `nix = false`):

```toml
[fmt]
run = 'prettier --write "${@:-.}"'
nix = false
```

## Route work by size

`quest` ranks the harnesses, models, and efforts that write work of each size,
the same for every repository unless its `AGENTS.md` names others. Claude Opus
5.6 leads every code size, followed by Codex Astra and then Antigravity's Neon.

| Size | Writers, in order |
|---|---|
| XS | Claude Code `claude-opus-5-6` low, then Codex `gpt-6.3-astra` medium, then Antigravity (`agy`) `gemini-4-neon` medium |
| S | Claude Code `claude-opus-5-6` medium, then Codex `gpt-6.3-astra` medium, then Antigravity (`agy`) `gemini-4-neon` medium |
| M | Claude Code `claude-opus-5-6` medium, then Codex `gpt-6.3-astra` medium, then Antigravity (`agy`) `gemini-4-neon` high |
| L | Claude Code `claude-opus-5-6` high, then Codex `gpt-6.3-astra` high, then Antigravity (`agy`) `gemini-4-neon` high |
| XL | Claude Code `claude-opus-5-6` xhigh, then Codex `gpt-6.3-astra` xhigh, then Antigravity (`agy`) `gemini-4-neon` high |

`quest unblocked --json` lists each ready quest's model `role` (`code` by
default, or `advice` for quests with `## Role` naming
`advice`) and ranked `models` from that role's list (`WRITERS` for `code`,
`ADVICE` for `advice`). `/quest-run` starts a quest on the first entry that can
run, and falls to the next when its CLI is missing or logged out or it reaches
its usage limit: it releases a claim with no work and starts again, or records
the handoff under the draft's `## Waiting` and continues it as an iterate in
the same worktree.

`M`, `L`, and `XL` code quests run a 75/25 A/B split by path hash between
Opus 5.6 (arm A) and Astra (arm B): `m-opus-astra` (Astra medium),
`l-opus-astra` (Astra high), and `xl-opus-astra` (Astra xhigh).
PRs in ended cohorts, including `xs-astra-effort`, `l-astra-medium-75`,
`xl-astra-high-75`, `s-neon-astra`, and `m-neon-writer`, retain their recorded
arms for attribution. Iterates on those PRs use the current size's ladder.

A `/quest-iterate` runs on its role and size's first entry that can run,
whichever model wrote the PR, skipping a writer at its usage limit rather than
waiting. The coordinator dispatching it sizes the work left on the PR, not the
quest's original size, so a merge-and-record iterate on an L quest runs at XS,
and `quest models` prints the entries (`--role code`, `review`, or `advice`;
`code` by default; `review` prints all seats that run together):

```console
$ quest models XS
claude	claude-opus-5-6	low
codex	gpt-6.3-astra	medium
agy	gemini-4-neon	medium

$ quest models M --role advice
agy	gemini-4-neon	high
claude	claude-opus-5-6	high
```

An iterate on a PR whose first armed writing session ran a writer A/B cohort
that still runs tries that arm's entry first, even after the PR is resized,
and `quest writer` prints it, followed by the arm and cohort, which the
coordinator passes to the iterate's `quest records route`. It reads the PR's
sessions as Kixel Quest records them, through the visibility server's
`/api/query` (see `quest query`), by the repository's GitHub ID, which it looks
up on GitHub first (with `GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`), so
sessions recorded under a former name count.

It prints the arm's entry at the cohort's enrollment size whatever `<size>` is,
as after a resize. A PR Kixel Quest records no writer for, or whose
writers ran no running arm, is an error, and the coordinator then runs
`quest models <size>`.
Plain output prints harness, model, effort, arm, and cohort, tab-separated,
and `--json` prints one `{harness, model, effort, arm, cohort}` object.
`quest models <size> --arm <arm> --cohort <cohort>` prints just an arm's entry
in `quest models`' format, refusing an ended cohort. `quest review` still reviews the whole
branch at the PR's size.

`quest implementer` prints the running session's writer as an `Implementer:`
line, reading its transcript on this host and naming the model and effort with
the most spend so far, as token-max prices it:

```console
$ quest implementer
Implementer: Claude Code, claude-opus-5-6, medium
```

In Claude Code, quest's PreToolUse hook names the session or sub-agent running
a standalone `quest implementer` call, since a sub-agent's commands carry its
parent's `CLAUDE_CODE_SESSION_ID`; elsewhere `CODEX_THREAD_ID` names the Codex
thread, and in Antigravity it prints the
entry `quest records route` saved for `ANTIGRAVITY_CONVERSATION_ID`. It takes the effort from the
transcript rather than `CLAUDE_EFFORT`, which keeps its startup value after
`/effort`. It fails outside an agent session, in a Claude Code session the
hook did not name (which a Codex thread a Claude Code session started, or a
Claude Code worker a Codex thread started, cannot be told from, as each
inherits the other's variable), without token-max, and when the session's spend records no
model or effort; the
agent then writes the line itself, with `unknown` for what the session does not
report.

## Review locally

Before checking out another contributor's PR, run an installed Quest from outside
any untrusted tree against a clean base checkout.

```sh
quest --root /path/to/base review --pr 42
quest --root /path/to/base review --pr https://github.com/owner/repo/pull/42
```

`--pr` reviews any open GitHub PR in a private detached worktree. It leaves your
branch, index and files alone, even with uncommitted changes. A number uses the
upstream of `origin` or of the remote in `--base <remote>/<branch>`. The PR's
base repository must have a matching fetch remote, and an explicit base must
match its branch too. Quest pins the verified head at `refs/quest/pr/<number>`
and removes the worktree after review. Use Git object reads such as
`git show <sha>:<path>` for feedback. On takeover, check out only the SHA that
live `quest status <pr>` shows as `security-pass clear` or
`exempt`. A new head or body needs a fresh check. Open a writer-owned replacement
PR from that SHA, copy flagged decisions and their reviewer seats into its
`## Review`, and link it from the original. Leave the contributor's branch
untouched.

`--pr` excludes `--branch`. With `--accept` it verifies the PR
and uses its saved rounds without creating a worktree.

`quest review` has a model no weaker than the PR's writers review the checkout's
committed and pushed branch before it is marked ready for review, picking seats
and effort from its review level: the PR's size. A quarter of PRs draw
one rung lower, bounded at `XS`. The first byte of
`sha256("review:<owner/repo>#<number>")` below 64 selects that arm across
rounds and hosts. The report marks the move with `explored -1`. A branch with no PR yet draws
none. Session records include the draw in `routing.experiments`. A PR's level never lowers: a smaller `--size` or `--new` keeps the highest
level a run on the PR, or on a head it descends from, reviewed at, while a
later PR that reuses the branch's name from the base, or any PR after one whose earlier PR merged, starts over, and the report's `level` line ends in
`held` when that is why. It needs Git 2.41 or later, whose `--attr-source` keeps a head's
`.gitattributes` from hiding its hunks from the diffs it writes for
reviewers, and is a usage error
before it, except when accepting the same head. Every level seats two
reviewers of different families, Codex and Claude Code first, with Antigravity
Neon as a backup when either primary seat cannot run (missing, logged out, or at
its usage limit) or explicitly declines with `reviewed=false`:

| Level | Codex | Claude Code | Backup (Antigravity) |
|---|---|---|---|
| `XS` | `gpt-6.3-astra` low | `claude-opus-5-6` medium | `gemini-4-neon` medium |
| `S` | `gpt-6.3-astra` low | `claude-opus-5-6` medium | `gemini-4-neon` medium |
| `M` | `gpt-6.3-astra` medium | `claude-opus-5-6` high | `gemini-4-neon` medium |
| `L` | `gpt-6.3-astra` medium | `claude-opus-5-6` high | `gemini-4-neon` medium |
| `XL` | `gpt-6.3-astra` high | `claude-opus-5-6` high | `gemini-4-neon` medium |

In the `review-astra-effort` control group, an independent quarter of PRs
use Astra at medium for effective level `S`, high for `L`, and xhigh for `XL`.

On a PR whose author cannot push to its base (a contributor's: `quest status` prints `author <login> read`), every
reviewer is told so, shown the PR body as data, and makes the security pass over the diff and body, reading and running nothing:
a failure is a high finding titled `Security pass:`, so a head with none open has passed it, which its `quest review` status
attests with the body's digest (`security clear`, or `security failed`, which `--accept` never clears). A review refuses before any
reviewer runs when the forge cannot say whether the author can push, or when the body is over 100,000 characters, which
no reviewer reads whole, until the author or a maintainer shortens it; a PR's own build,
which can review a checkout without forge access, still reads the PR under `--pr`.

A model may review its own work, in a session of its own, so the writer's model
is never skipped for that alone.

A `quest` run from the source of the checkout it judges (`bun packages/cli/src/bin.ts`, or
a build made there), or with `--pr` from another checkout containing that head, is that PR's own build, which never records its own review:
the round runs, but posts nothing and sets no `quest review`
status, and prints `record skipped:` telling you to rerun with an installed
`quest`. `quest merge` run that way refuses.

The reviewers run at once;
the first to fail, such as on a usage limit, stops the others, and the round
saves none.

When fewer than two reviewers can run (so even with the Neon backup a seat stays
empty), the run fails as an outage, exiting 3 with its error. Besides explicit declines,
Quest recognizes failures reported by the CLI or provider before any finding
is saved, including a CLI that is not
installed, logged out, or has its login rejected, or sent to a gateway with no
credential or one it cannot reach, or a model at its usage limit or provider
rate limit. A turn whose rate limit lifts within seconds, such as a shared
org's tokens-per-minute limit that Codex did not already retry or an
Antigravity throttle's retry delay, is retried in-process first, within a minute of the round's first such failure. Any
reviewer failure but a policy refusal, once another model was passed over, is
an outage too.
The error names each reviewer that could not run, such as
`too few level S reviewers could run: gpt-6.3-astra medium (codex hit its usage limit; resets 2026-11-18T03:00:00Z)`.

A seat's new model, as when a higher level seats another, settles the open
findings of the one it replaces.

A quest branch takes its quest's size, read from the base branch's tip so a
change cannot lower its own review; any other PR, such as a skill's own, takes
the `Size:` line of the `## Models` record in its open PR's body, and a PR with
neither gets M's reviewers. A change that plans work is raised to the largest
size among the quests (including sized epic final tasks) it adds or whose title, `## Goal`, or `## Plan` it
edits, each at the larger of its sizes on the merge base and the head, so an S
PR that adds an XL quest is reviewed at XL, and the report's `size` line
says `planned`; edits to other sections, deleted quests, and permanent READMEs count for
nothing, and acceptance on the same head keeps its rounds' sizes. `--size` overrides all of
them. The first reviewer whose
model is not weaker than any of the PR's writers reviews, which may be a writer's
own model: only Sonnet is weaker, than every other model, so no list names
it, and a review reads the writers only when `--model` names Sonnet. The writers are every model Kixel Quest records the open PR's implementing
and iterating sessions spending on, read through `/api/query` when this host
holds a query token, in `QUEST_QUERY_TOKEN` or `query.json` as for `quest query`,
and the model of the latest turn naming one in the agent
session running the review, read from its transcript, since a writer reviewing
the head it just pushed has not sent its record yet; quest's Claude Code hook
names that session on a standalone call, as for `quest implementer`, and
`CODEX_THREAD_ID` a Codex thread's when `CLAUDE_CODE_SESSION_ID` is unset; in a
Claude Code session the hook did not name, the review fails.
`--exclude-model`
names each model to avoid instead, with every model weaker than it. With no
writer known, none is avoided. `--harness` names the only reviewer instead of
the level's seats, at the model and effort of its first entry whose model is not avoided, and
`--model` and `--effort` override the first seat's or that reviewer's, as a
repository whose `AGENTS.md` names other reviewers needs; a `--model` the list
names, in any spelling such as `openai/gpt-6.3-astra`, runs on its own entry's
harness and effort, passed to the CLI as given, and one it does not at
`--harness`'s first entry. `--exclude-model` and records match
a listed model by any spelling too. A `--harness` run cannot certify a multi-seat level or clear its security pass. A clean lone run stays local and leaves any existing status intact.
Run again without `--harness` to complete the review. It keeps the other
reviewers' sessions for the pick's next run, and refuses while one has
findings to settle, so a head never passes one reviewer alone while the other's
findings are open. Every level seats one model of each family, so excluding either family's model is an error unless `--harness` names the other. The reviewer reaches its model as the user's own CLI does:
Claude Code keeps `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, and its
cloud providers' `CLAUDE_CODE_USE_*` switches and settings, so a gateway such
as CLIProxyAPI, Bedrock, Vertex, or Foundry works, and Codex keeps
`CODEX_CA_CERTIFICATE` and sends its requests to the gateway set by
`OPENAI_BASE_URL`. Without it, Quest reads Codex's `config.toml` (in
`CODEX_HOME`, else `~/.codex`), using active profile settings over top-level
settings. A selected custom `model_provider` is carried into every turn with
the variables its `env_key` and `env_http_headers` name. Codex runs its auth
command from the config's directory in the review's stripped environment.
Codex skips its login check unless the provider sets `requires_openai_auth`.
For Codex's default OpenAI provider, Quest carries the config's
`openai_base_url` as it does `OPENAI_BASE_URL`. The config setting requires
an HTTP(S) URL without userinfo.
Since the provider travels in Codex's arguments, a field that may hold a
literal credential, such as `experimental_bearer_token`, `http_headers`, or a
query parameter other than `api-version`, is an error, as are an auth command,
directory, or argument in the checkout under review and an unset `env_key`. It uses the CLI's own stored login; the credential the
CLI reads from the environment (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or
`CLAUDE_CODE_OAUTH_TOKEN` for Claude Code, `CODEX_API_KEY` or
`CODEX_ACCESS_TOKEN` for Codex) passes only when the CLI has no stored login or
a gateway or provider is set. A provider's own keys (`ANTHROPIC_AWS_API_KEY`,
`ANTHROPIC_FOUNDRY_API_KEY`, `ANTHROPIC_FOUNDRY_AUTH_TOKEN`) pass only while a
gateway or provider is set. Claude Code never sends its stored login to a
gateway: with `ANTHROPIC_BASE_URL` set and no cloud provider, it needs
`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or an `Authorization` header in
`ANTHROPIC_CUSTOM_HEADERS`, else it cannot run. Codex needs `CODEX_API_KEY`
or `CODEX_ACCESS_TOKEN` with a gateway set by `OPENAI_BASE_URL` or
`openai_base_url`. It skips its login check, which never asks the gateway. Under
`CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST`, as in a T3 Code session, `quest review` drops every
Claude Code gateway, provider, and credential in the environment, since the
host set them, and reviews on the stored login.
Variables that would change the reviewer's plugins,
permissions, model, or configuration stay stripped.
A logged-out error names the profile the CLI checked, `CLAUDE_CONFIG_DIR` or
`CODEX_HOME`, or the default when unset, and any gateway or provider.
```sh
quest review                                  # round 1 against origin's default branch
quest review --responses .tmp/responses.md    # round 2: the new head, with fixes and refutations
quest review --base origin/release --new      # a new session against another base
quest review --size S --harness claude         # an S PR, with no record in its body, that only Claude reviews
quest review --branch quest/m1/foo --responses .tmp/responses.md  # a detached checkout of that branch's head
```

Every turn reviews only the branch's own change, from the merge base of `HEAD`
with the base's tip, so a branch behind its base draws no findings on code the
base gained since, which a diff against its tip shows as reverted.
The first round explores the change once. Each reviewer gets the range and a file
of its diff, written with flags that keep the checkout's config and the head's
`.gitmodules` and `.gitattributes` from hiding a change, Quest's shared
review rules (`assets/REVIEW.md`), the base's `REVIEW.md`, if any (which adds to
them and takes precedence), and any earlier findings and responses up front. It
also asks the reviewer to name each contract the change alters and search past
the diff for the dependents left on the old one. `codex exec --output-schema`
reads the change and reports the verdict in the same turn. Claude Code does
the same on an independent quarter of PRs. Otherwise it runs
`/code-review <effort> <merge-base>...HEAD`, then reports in the same session
without reading the change again. Both must confirm they reviewed this head.
Quest rejects empty output and JSON verdicts with missing, invalid or negative
confirmation or a zero score without findings. Only an explicit `reviewed=false`
lets the backup take over for an incomplete verdict. The local `skipped` line
and `--json` skip detail include the refusal rationale when supplied. Nonempty prose and
other schema errors get one repair turn in the same session. That turn must
confirm review under the same rule and preserve any refusal.
Each review includes a score from 0 to 10 for how ready the
head is to land and one sentence on why: 10 lands as is, 9 leaves only low mechanical nits, 7 to 8 lands after the
findings are fixed, 4 to 6 needs rework, and 0 to 3 is the wrong approach.
Notes never lower the score. A reply without a valid score fails like any
malformed reply. Each finding is high, medium, or low severity, and its body
ends with the fix the reviewer recommends. A high or medium finding holds the
head until a round settles it or the maintainer accepts it. A low one is a
note, printed and recorded for the author to take or leave, never numbered,
answered, or carried to a later round, so a round with only notes passes the
head. A reviewer that would
build the change another way reports that approach as its recommendation, which
informs the author's choice but holds nothing. A score of 9 or 10 with a medium or high finding is invalid.
A clean review passes at any valid score. Later rounds take `--responses`,
the author's fixes and refutations, required after a round with open findings.

A seat stalls if its score stays flat or falls across consecutive rounds
with open findings. A clean round clears its baseline. An upheld
reversible medium finding follows the same score rule. A dispute referred to
the maintainer locks immediately. With query access, Quest reads posted PR
rounds alongside local progress and keeps the highest review level across
hosts. Only runs and carries with verified push access for the repository ID
count. Quest warns once when it skips history without proof. A fresh host
may miss an older lock if the original records are gone.
Each reviewed run saves the checkpoint round, lock, remaining authorized
rounds, AFK use and seat scores for open findings. Unlocks name the reviewer
turns they answer so concurrent locks survive retries and delayed posts.
An acceptance saves the state before the pick. Recovery unlocks it from a verified `findings accepted` run with its locked checkpoint on the same diff. A single final GitHub status records each run.
If a writer or progress lookup times out, loses its connection or returns HTTP
5xx, Quest warns and uses local history for that lookup. A fresh host may miss
a remote checkpoint or writer during the outage. Other failures, including
HTTP 4xx, invalid configuration and malformed results, stop review. Explicit
queries still fail on outages. Without query credentials,
only local history is available. Changing sessions or using `--new` preserves
progress. On paired implementation writer PRs, a stall before Round 5 calls the advisor
only outside an unlocked two-round window. A stall at the end of that window,
from Round 5 onward, or on other PRs prints `next decide` and locks the branch, including
`--new` and `--accept`. The user picks fixing the findings, accepting them,
dropping the PR, or asking for `/quest-advice`. Prefix the chosen command
with `QUEST_USER_ASKED=1` to unlock two rounds. Only a new advisor hand-back can lock the first of those rounds. The second checks
progress again. Attesting an unlocked branch leaves the window unchanged.
An unattended `/quest-afk`
session may instead prefix another round or `--new` with `QUEST_AFK_UNLOCK=1`,
which unlocks the same way but only once until the user's next unlock, even
across `--new`, and never for `--accept` or an advisor hand-back. A PR's own build is never locked.

From the branch's first round on, once both seats have reviewed the head and
either still holds a finding, each seat judges the other's findings in a fresh
read-only turn of its own model: anonymized, with no word of which model raised
them, given its own findings, the review rules, and any author's responses, and
told to agree or refute each with a `path:line` or concrete behavior rather than
defer. A finding both seats hold stays open. When the full advisor does
not run, any disputed findings go to a ruling-only tiebreaker, the first
available model on the level's advice ladder (Neon, then Opus 5.6). It rules
`uphold` or `dismiss` against the review rules and code. At levels `M` through
`XL`, 75% of PRs use medium effort for these rulings and 25% use high effort.

On paired implementation writer PRs, the same ladder runs the full advisor at
eligible stalls and, once per PR, at the **third run that ends with open
findings**, even if scores are improving or a two-round window is unlocked. That
count spans heads, hosts and `--new`. It skips clean and repeated runs and runs
whose findings were all refuted. A stall on the same run takes precedence, and
only a stall can grant two more rounds or defer findings.

At the third failure the advisor also reads every earlier run's findings and
outcomes, and its verdict is one of `split` (land the settled part and rewrite the
quest to what remains), `redesign`, or `continue`, which names a behavior test
that would have caught the recurring problem. `split` and `redesign` print
`next revise`. `continue` prints `next respond` with the test to add.

The advisor reads the diff, commits, quest and all open findings, rules on
disputes and returns a verdict with approaches, recommendation, rationale and
steps. If no advisor can run, the review reports an outage. Every dismissed non-security finding closes as refuted (posted with its
reviewer's score for calibration, printed unnumbered, and refuted in the same
post). When the advisor runs, `revise` blocks
passing and prints `next revise` so the writer applies its steps directly
without prompting the user; `keep` lets the head pass if no open findings remain
(or prints `next respond` for remaining findings); at the stall checkpoint, `accept` automatically accepts
and defers remaining non-security open findings and passes as `findings
accepted` once GitHub attests the status; only `drop` or a disputed `Security
pass:` finding prints `next decide` and locks the branch for the maintainer
(`QUEST_USER_ASKED=1` required). On the same diff a
`drop` or `Security pass:` lock requires an attested `--accept`, with one
exception. After a contributor edits the PR body, a two-seat review with no open
findings retires a hand-back if the verdict was not `drop` and the raising seats
explicitly marked every disputed `Security pass:` finding on that body fixed. A
code ruling, a refutation, or `--new` cannot clear it.
A cross-check that fails or replies unusably disputes nothing, leaving its
peer's findings open. A `--harness` run alone has no peer to check against.
Each cross-check is queued as reviewing and each
tiebreaker session as advising, and the branch keeps every ruling in its saved
review state.

Every
prompt lists the findings the branch settled without a fix, those refuted and
those the maintainer or advisor accepted, with their reasons, so no reviewer reports them
again; `--new` keeps that list. A later round starts a fresh CLI session and checks only
what changed since the last round's head and its findings (with the review rules and
earlier finding descriptions in the prompt) when nothing but the head changed: the same
model, effort, and base, a merge base the last round's covers, as when the base moved on,
the same applicable `AGENTS.md`, `CLAUDE.md`, shipped shared review rules, and `REVIEW.md`,
and the last round's head still in the clone, which an amend and a prune can remove.
Otherwise it starts a new review session that audits the whole change and still weighs the
responses. A round that would check the head the last round reviewed — or, on a local branch
or verified writer PR with no unresolved advisor hold, a clean rebase or base merge whose raw
diff from its merge base is identical (with matching instructions and `REVIEW.md`) — when that
round found nothing, runs no reviewer and repeats that round, marked `unchanged` (contributor
PRs always run a fresh security pass on any moved head). A refutation stands only
when it cites evidence the reviewer can check. Findings are numbered across the
reviewers, in the order the round printed them. The prompt numbers the last
round's findings, and the reply settles each by its number as fixed, refuted,
or still open, with a one-sentence reason; a reply that skips or repeats one,
or keeps more open than it reports, fails like any malformed reply. A first
round's schema has no such list. Each reviewer settles only its own findings,
and gets `--responses` only when it has some, so on the same head only a
reviewer with findings runs. Each reviewer's state is kept per PR in the
clone's common Git directory, so a checkout of the same PR continues its
`--pr` rounds. A takeover replacement starts its own writer review. Before a PR opens, checkout reviews use the branch name.
A direct `--pr` review never inherits a same-named local branch's state.
`--new` starts new review sessions, but continues each reviewer's tally of its findings
on the branch, less those it drops unsettled, unless the saved state is one this
quest cannot read.
`--branch` names the branch instead of the checked-out one, which a detached
`HEAD` requires, such as a checkout of a branch another worktree holds, so its
rounds continue that branch's session.

The reviewer is read-only: Codex in its `read-only` sandbox, ignoring
execpolicy rules, and Claude Code with only read tools and the Bash commands it
judges read-only, in `dontAsk` mode. Its instructions say the base's files and
`REVIEW.md` are all it needs, and that it runs no builds, tests, or `quest`
commands. Codex leaves out its skills catalog; it still loads the user's
`$CODEX_HOME/AGENTS.md`, which no setting skips and a separate home would
split the login, so the reviewer is told to disregard it. Claude Code loads no settings files, so no
allow rule, even the user's own, widens that. Codex skips the user's config,
whose project trust would load the checkout's `.codex/config.toml` and start its
MCP servers outside the sandbox. Whether those flags isolate is up to each
CLI's release, so `just review-sandbox`, in this repository, plants project MCP
servers and hooks for both CLIs on a head, and for Claude Code local settings,
an allow rule, an `env` shell prefix, an API key helper, and a status line. It
runs `quest review` with the installed CLIs and copies of your logins, and
fails if any of it runs, the review trusts a new directory, or the reviewer's
flags let the planted rule allow a command. Claude Code and Codex run with a fresh
`HOME` and disposable CLI profiles. A provider launcher must work in that environment,
including its login status command. A successful `--version` alone only confirms the CLI
can start. A login with no file to copy, such as one in the macOS keychain, needs the CLI's
credential exported instead: `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, or `CODEX_API_KEY`. It spends real usage, so CI never
runs it; run it after upgrading any of the CLIs, or from a timer on a signed-in host. It tests
Claude Code, Codex, and Antigravity, or only those `QUEST_SANDBOX_CLIS` names (comma-separated), fails
if any of them is missing or fails, and ends with each one's exact `--version` and status. The base is fetched first, since
the sandbox has no network. The reviewer follows the base's `AGENTS.md` and `CLAUDE.md`, at the
root and in each directory holding a changed path, never the checkout's, so a
change cannot instruct its own reviewer. Quest's shared review rules always come first and set the default adversarial
stance; the base's `REVIEW.md` is optional, adds repo-specific rules, and takes
precedence where they conflict.

It prints the size and its source, base, and head; the `level`, and an
`explored` line when the draw moved it; then for each reviewer its
harness, model, and effort, session, round,
an `unchanged` line for a repeated round, or an `accepted` line for a round `--accept` repeats, a `usage` line per turn (input tokens, the part read from the prompt cache, and output),
the score, a `recommendation` line when the reviewer would build it another way, the
finding count, then each finding as its number, severity, `path:line`, and title over its
indented body, then `notes` and each note as `- path:line title` over its body, then `earlier` with the last round's head and its findings, each
as its number, disposition, severity, `path:line`, and title over its reason.
After the rounds, `decisions` lists each consequential choice the branch's
rounds flagged unasked (a public API, wire format, or schema beyond the quest's
Plan, a pick between competing designs, or a policy or default shift that no
base quest Plan or writer comment settles; with push access, quest reads the PR's comments,
review bodies, and inline review comments by accounts with write access before
any reviewer runs and gives them to every prompt) as `- <seats> path:line title` over
its body, the seats that flagged it comma-separated (`pick`, `second`).
Decisions take no number or answer and never fail the review; they stay listed
on later runs in this checkout, `--new` included. A run
that cross-checked then prints a `crosscheck` line per seat with its agreed and
refuted counts, or `failed` and why when an unusable reply left its peer's
findings open, a `skipped tiebreaker` line per tiebreaker that could not run, a
`tiebreaker` line, a `ruling` line per
disputed finding over its refutation and ruling, and when the advisor ran also
`verdict`, `recommendation`, `rationale`, and numbered
`step` lines; a round's `findings` line counts its open
findings and adds `closed` and the count of those the tiebreaker closed. Last
come a `record` line and a `next` line. `--json` prints one object with
`rounds`, one per reviewer, each with `closed` listing the findings the tiebreaker
closed, `tallies`, every reviewer's findings across the
branch's rounds, `skipped`,
`tiebreak`, the cross-check and advisor rulings/verdict or null, `decisions`, the branch's flagged decisions, `accepted`, the acceptance reason under `--accept` or an advisor `accept` verdict or null, `record`, and
`next`.

Only GitHub validation is required for attestation. The records uploader
checks the host's ingest token and `GET /ingest/repositories` before posting.
A pass or acceptance with a decision hold tries to flush the choices and
reviewer seats before returning. The upload also includes author access,
changes to agent rules and merge gates, and the review checkpoint before
any acceptance. Later passes reuse locally saved choices for the exact
statuses they cover. A fresh checkout uses
the host's ingest token at `GET /ingest/review-decisions` with `repositoryId`,
`number`, `unrecorded=1`, and up to 100 comma-separated status node IDs in
`statuses`. The server verifies current push access before returning this PR's
verified lists and those recorded with the named statuses on the repository's
other PRs, each with its PR's `number`. `unrecorded=1` additionally returns
verified rows without a recorded list (other than `findings open`) as
`decisions: null`. Deploy the server
with migration 0062 before releasing CLIs with this reader to writer hosts. A
missing endpoint reports HTTP 404.
A branch reused after its PR landed inherits that PR's statuses. A hold recorded
on another PR that GitHub or the queue's landing comment shows landed is
settled; one from an open or closed-unlanded PR is recovered as this PR's own.
An explicit empty list only repeats an earlier hold, so it clears with the
landed holds once no other remains. If a list is unavailable,
the hold stays in place and the review reports
`next stop: decision list incomplete`, naming each affected head and status.
A `null` row matching a flagged hold's head and status marks it a historical
pre-upload review; any other unrecovered hold is a missing upload (older servers
ignore `unrecorded=1`, so they cannot tell the two apart). Keep the review
handoff in the writer PR's `## Review` or the contributor review summary.
Without `--pr`, `quest review` finds the open PR from the branch into the base,
among the upstream's PRs: the one from the repository the base's remote pushes
to, else the only one from another repository whose pushed head the
checked-out `HEAD` contains, as in a maintainer's checkout of a contributor's
fork PR. On GitHub it first sets the `quest review` commit status on the head,
on the GitHub token (`GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`), so push
the head first. It sets `failure` for open findings or `success` for a pass
or acceptance in one write. A passing outcome on a
branch with flagged decisions, its own or those any writer's earlier
`quest review` status on the PR bound to the PR's current base attests (as
from another clone), ends with `, decisions`, as in
`Review: passed, decisions`, which `quest status` prints as `decisions pending`
and the land gate accepts as a pass. Only publication of a pass
checks history, including commits removed by force pushes. Missing former
commits and comparisons cannot establish a hold against the current base. An older writer's
plain pass can mask a hold until a current writer publishes again.
Open findings keep the unsuffixed failure
format. Choices first flagged in a failed round mark the next pass. The land gate still
reads the `Risk <tier>` descriptions an older `quest` set.
The status targets the diff from the head's merge base with the PR's base. The land gate counts it only from
someone who can push, and a failing one blocks `quest merge --land` as any
failed check does. A token that cannot push sets none, printing `; status
skipped: <why>` after the record's URL.

It queues the run for `quest records flush` and prints `record
<url>`: the PR, its head, base branch, and merge base, its review level, the run's outcome as the status names it, the version of the `quest` that ran it as `rulesVersion`, and each reviewer's round
with its harness, model, effort, seat (`pick` for the first, then `second` on
two-seat levels, with `third` retained for historical records), session, round number, score and rationale, and findings and notes,
each with its file, line, severity, title, and body. Disputes record writer
responses and reviewer replies, peer refutations and tiebreaker rulings,
including the models and whether the ruling closed the finding. The status's numeric ID orders one person's reviewer sessions in a seat across hosts.
Beside the run go the outcomes of the findings an earlier posted round
raised that this one fixed, refuted, carried forward, or dropped with `--new`.
A carried or dropped finding is marked `superseded`. Each outcome includes its reason,
names the earlier round's session and number and the finding's place in it,
and goes to the PR that held the finding, even after a replacement PR took
the branch. The queue retains failed uploads across checkout removal. Temporary
failures warn through the records log and wait for another `quest records flush`.
Unserved repositories and permanent refusals are reported and skipped.
No retry writes a GitHub status. A fork's own PR records against the fork
and uploads only when the destination serves it. Without a destination,
the status alone records the run. Without an open PR, Quest prints
`record skipped: <why>`. If the PR changes during review, recording fails.
GitHub refusing the status prints `; status refused: <why>` and exits 1.
The command exits 0 once the
round finishes, whatever it found, 2 for invalid arguments or a checkout that
cannot be reviewed, 3 when too few reviewers could run to fill the level's
seats or no tiebreaker could rule on a disputed finding, each not installed, logged out, its login
rejected, at its usage limit, a rate limit, or capacity, or unable to run on this host, or
failing any other way but a policy refusal once another model was passed over,
and 1 for other failures. A reviewer named with `--harness`, `--model`, or `--effort` that
cannot run prints its own error, such as
`error: <harness> hit its usage limit; resets <time>`, where `<time>` is the
reset as an ISO 8601 UTC timestamp, or `unknown` when the CLI named none,
`hit a rate limit` for a provider rate limit, `reported <model> at capacity`
for a model the provider has no capacity for, or `gave up retrying a 429, a
usage limit or throttle` for a gateway's 429 Codex gave up on;
otherwise it prints `error: too few level <level> reviewers could run: <model>
<effort> (<error>), ...`.
Through a gateway that pools accounts, such as CLIProxyAPI, the limit is the
pool's: Claude Code shows its "All credentials for model ... are cooling down",
and Codex counts the first 429 it gives up on, which may be the pool's limit or a
throttle, as passing the seat over for a gateway set by
`OPENAI_BASE_URL` or `openai_base_url`, or a custom `model_provider`, ending the
turn rather than sleeping through the pool's Retry-After.
`/quest-review` runs the rounds and marks the PR ready.

### Review a commit range offline

A reviewer host, such as a mesh node that claims reviews by harness, model, and
effort, reviews a commit range already in a local repository, bare or not, with
no remote:

```sh
quest --root mirror.git review --head <commit> --base <commit> \
  --harness claude --model claude-opus-5-6 --effort medium --json
```

The named reviewer alone reviews the change from the two commits' merge base to
the head, in a new session, in the same read-only sandbox and with the base
commit's `AGENTS.md`, `CLAUDE.md`, and `REVIEW.md` as a branch's round. Quest
itself makes no network call: no fetch, PR lookup, ingest configuration, size,
level, cross-check, status, or post, and it saves no review session and leaves
no record or checkout behind. Antigravity reads an isolated export of the head
and its diff. Claude Code and Codex read a temporary copy of the head in
a scratch repository that borrows the repository's objects: Quest writes it
reading no Git configuration, attributes, or hooks, and the reviewer's own `git`
there runs no hook or fsmonitor and reads no attributes file of the user's. A commit the repository lacks, or a head
the base already holds, is a usage error. `--json` prints `reviewer`, `base`,
`mergeBase`, `head`, `usage`, `score`, `rationale`, `recommendation`, `findings`, and `notes`; a
reviewer that cannot run also prints `{"unavailable": {...}}` with its
`harness`, `state` (`missing`, `logged-out`, `unsupported`, `unavailable`, or
`limited` with `model` and `resets`), and `error`, exiting 3.

`quest review --reviewers --json` prints every `{harness, model, effort}` a level
seats, and for each harness whether it can run on this host, as a round checks
before its first turn and with no model call: `ready`, or a state above with its
error.

### Protected paths

Every head gets the same review whatever it changes: its level comes from the
PR's size alone. A change to `.github/workflows/` or `.github/actions/`, on
either side of a rename, is protected, since workflows and actions run on a PR's
branch with the repository's secrets, where a mistake can leak them before any
check catches it. The land gate holds a protected head until a `quest review` of
its own diff passes; no other path is held, and no repository file changes the
list.

In an interactive `/quest-run` session (unless `CONTRIBUTING.md` opts out), clean write-access and reviewed `security-pass exempt` bot PRs auto-merge without a pick unless they hit an `Ask first` gate (irreversible/high-blast-radius changes, dramatic changes in direction, or hard stops); `/quest-run` carries active picks and prompts only when maintainer attention is genuinely needed.

Every level runs two reviewers. The seat past the first is marked `second` (or `third` in historical
records), in a review track of its own that reviews every head, and a seat whose
model changes starts a new review session that settles the earlier one's findings.
`--model` and `--effort` override the entry they name (the first unless
`--model` names the other's), which takes the first seat beside the level's other
model, and the one reviewer `--harness` names runs alone.

`--accept <reason>` records acceptance of the findings the
head's last rounds left open, as when the maintainer sides with the author at a
`next decide`. It needs the `QUEST_USER_ASKED=1` prefix attesting that the user
picked acceptance, and is a usage error without it. It
runs no reviewer: it repeats each reviewer's last round of
the last reviewed diff against this base, sets the `quest review` status to
`success` with `findings accepted`, and queues the rounds with each finding
deferred for the given reason on every PR holding it. It is a usage error when no round
reviewed that diff, when a level lacks its second reviewer's
round, when a round not run alone under `--harness` ran at a lower level than
the head needs, as after a resize or a lone `--harness` run that raised the
level, which takes another review, or when there is no open finding, tiebreaker
hand-back, or missing upload to release. A lone `--harness` run cannot stand in for the level's first seat.

After a base merge, `--accept` can attest the merged head directly. The
rounds stay on the reviewed commit and the merged head records their reuse. The last
rounds must meet the current review level, and each changed path must have
the same mode and object ID on both sides of the diff as before. The base
instructions and `REVIEW.md` must also match. Reviewers do not read a writer's
PR body, so editing `## Waiting` or `## Validation` does not invalidate their
rounds. A contributor's new head needs its own security pass on the current
PR body. If these checks fail, nothing is
accepted. Review the same target again, passing `--responses <file>` for
open findings and prefixing the command with `QUEST_USER_ASKED=1` on a
locked branch once the maintainer picks another round.

`--accept` takes no option that would run or reset a round. Its status goes
first, so a token that cannot push records nothing, printing `next stop` and
exiting 1.

When a pass stops with `missing verified upload(s)`, a maintainer may release
specific missing status IDs with `QUEST_USER_ASKED=1 quest review --accept
<reason> --release-missing-upload <status>`. Repeat the option for multiple
statuses. Use the checkout that reviewed the current diff. This also accepts
its open findings and posts the reason, heads and status IDs in a PR comment.
The decision hold remains for the maintainer’s pick. Only missing uploads for writer statuses on this PR's
reviewed history qualify. A verified acceptance records the IDs in
`coveredStatuses` so another checkout can recover the release. A late upload
still supplies its decisions. Historical records without decisions, unreadable
uploads and unlisted holds stay pending.

## Ask for advice

`quest advise` asks a stronger model, read-only, about a PR decision or a fresh
approach when a branch is stuck.
It prioritizes the best long-term architectural direction and simplicity, and
may challenge settled maintainer decisions when codebase reality clashes with
them or a meaningfully simpler alternative exists. Standalone `quest advise` is
read-only (used directly by `/quest-advice`, or auto-applied on non-plan,
non-import PRs by `/quest-run`, `/quest-yolo`, `/quest-iterate`, and
`/quest-review`).

```console
$ quest advise "Three rounds keep flagging the cache invalidation; I patched each case and the reviewer finds another."
level M
advisor agy gemini-4-neon high
verdict revise
recommendation Key the cache by content hash
...
```

State the choices and constraints, or what was tried and where it is stuck. `-`
reads the question from stdin, and `--json` prints the advice as JSON. The
advisor also reads the change, the quest file its branch names, the open PR's
body, the saved review rounds, and the base's `AGENTS.md` and `REVIEW.md`. It
compares two or three approaches and recommends one. The verdict is `keep` to
retain the current design when no findings are open, `revise` to change the PR
(including scope or architecture), `accept` to accept the review's open
findings, or `drop` to close the PR. `--limit` passes an explicit limit the
request states, such as "fix the packaging only", and the advisor says whether
its recommendation goes past it.

One model advises, chosen by the PR's review level: its size, held at the level
its reviews reached (its exploration draw included). Before any review, or with
no PR, advice uses the size `quest review` reads, including planned quests. The first model that can run answers, past any that is not
installed, logged out, at its usage limit, unable to run sandboxed on this host,
or whose login check did not answer within 60s, each named in a `skipped` line
(a timed-out check adds the command in parentheses):

| Levels | First | Then |
|---|---|---|
| `XS`-`S` | Antigravity (`agy`) `gemini-4-neon` medium | Claude Code `claude-opus-5-6` medium |
| `M`-`XL` | Antigravity (`agy`) `gemini-4-neon` high | Claude Code `claude-opus-5-6` high |

Neither runs at `low`.

`agy` runs read-only here (as it does as the backup reviewer in `quest review` and on `advice` quests via `delegate_task`). Claude Code runs as `quest review` runs its reviewers.
`agy` runs on your own Antigravity login with no `ANTIGRAVITY_*` or `AGY_*`
variable, as an agent whose only tools are reading a file and replying, from a
private directory outside any repository holding an export of the head and the
change's diff, with deny rules on commands, writes, web requests, MCP calls,
and reads outside that directory. It compares those rules case-sensitively, so
on macOS it also runs on a home of its own in that directory, holding only a
copy of its login's scope and a link to your keychains, so none of your agy
state or configuration (conversation summaries, `mcp_config.json`) reaches it,
under a Seatbelt (`sandbox-exec`) profile that lets it
read only that directory, the system's libraries, and its own install (under Nix,
its store closure, from which its wrapper starts the real binary), whatever
spelling a path uses (any file's existence and size stay visible); write only
that home, which goes with the turn, as does its transcript; start no program outside its install but `/usr/sbin/scutil`, confined,
to read the proxy settings, and the keychain helper `/usr/bin/security`, which
runs unconfined to read its login;
and connect only
to port 443 and to local ports. There it is passed over while it keeps its login
in a file rather than the keychain, as when signed in over ssh. On
another case-insensitive volume it is passed over, as is an `agy` older than
1.5.18, whose rules miss a path given as a `file://` URI.
`--harness` asks only that harness's model at the level, never passing it over,
and `--model` and `--effort` replace its listed ones.

Asking is not capped: a branch is advised as often as the maintainer asks. A call
refuses while another runs on the branch, which holds an OS lock (`flock`
from util-linux on Linux, the base system's `lockf` on macOS, either of which
must be on `PATH`) that the kernel drops however the call ends. Ctrl-C
stops the call at once, even mid PR lookup, and asks no further advisor. An advisor whose turn fails passes the question
on, and Claude Code reads the change from diff files written as a review's
are. Calls are kept under the clone's common Git directory in
`quest/advise/` with their level and the models passed over, and each session is
queued for Kixel Quest with the role
`advising`. An `agy` session's spend is
token-max's price for its transcript, else, where token-max lists none, the
tokens it reported, priced at the model's API list rate, or marked incomplete
where quest knows none. It exits 3 when no advisor could run.

## Audit cost and accuracy

Use [`quest query`](#querying-telemetry) for warehouse analytics and `token-max sessions` for local spend.

### Session records

When an agent session's turn ends in a checkout that uses Quest, `quest`
sends Kixel Code one record of it, rebuilt each time, so a resend replaces
the last and the store follows the session as it grows. The store keeps the
latest upload, since one flush at a time sends a session's uploads, in order. The type is
`SessionRecord`, exported from `quest/core` with `parseRecord` and
`parseUpload`, which refuse a malformed record whole:

```json
{"harness":"claude","session":"7ef44bda-fb9b-436f-9ed8-9013d0f38d46","parent":null,"repository":"acme/app","branch":"quest/m0/login","quest":"quest/m0/login.md","pulls":[42],"role":"implementing","models":[{"model":"claude-opus-5-5","effort":"high","input":230,"cacheWrite":211500,"cacheRead":15800000,"output":88800,"cost":6.64,"complete":true}],"cost":6.64,"complete":true,"start":"2026-11-14T00:06:12.270Z","end":"2026-11-14T00:31:40.120Z","waits":[{"kind":"gate-queue","start":"2026-11-14T00:22:07.386Z","end":"2026-11-14T00:22:07.402Z","until":null},{"kind":"gate-run","start":"2026-11-14T00:22:07.402Z","end":"2026-11-14T00:24:51.020Z","until":null}],"gated":[{"command":"just test","start":"2026-11-14T00:22:07.386Z","admitted":"2026-11-14T00:22:07.402Z","end":"2026-11-14T00:24:51.020Z","cpu":1214300}],"shell":null,"split":null,"routing":null,"rulesVersion":"v0.37.0"}
```

- `pulls` are the PRs the session worked on, matched by repository and branch.
  A session with none yet, such as planning before its PR opens, keeps
  its `branch`, and the next record names the PR. A flush remembers a sent
  session while its latest branch or the one it started on, or a sub-agent's,
  heads no PR, and resends
  it, with its sub-agents, once one opens: with the next session it sends from
  that repository, since only then does it read the repository's PRs. It
  forgets the session once the harness prunes its transcript.
- `models`, `cost`, and `complete` are token-max's price at API list rates;
  `complete` is false when a request went unpriced, as when token-max lacked a
  model's rates, and each model's `unpricedCodes` names why. `catalogRevision`
  identifies the price catalog and rules that priced it (both absent from
  token-max before 0.2.0). A flush also remembers a session whose record, or a
  sub-agent's, was incomplete, and resends it, rebuilt from its stop, once by
  the first pass after a different token-max package version is installed.
  Automatic repricing stops 90 days after session start, when routing and
  waits may expire. Builds with unchanged version strings need a manual backfill.
  `quest records flush --reprice-incomplete [--since YYYY-MM-DD]` backfills
  older records as the first step of a flush pass: it asks the ingest server's
  `/api/query` (with the query token `quest query` reads) for the incomplete
  records it stores, and resends each whose transcript is on this host as
  stored, with only these fields and `catalogRevision` priced afresh.
- `role` is reviewing when `quest review` ran it as a reviewer, an earlier PR's
  `## Review` record names it so, or
  Codex marks it a review, advising for `quest advise` or the review tiebreaker (`breaking` appears only on historical `quest break` records), else the one the first role-bearing quest skill it ran gives: planning
  (`/quest-plan`, `/quest-recurring`, `/quest-import`,
  `/quest-grill`, `/quest-delete`, `/quest-export`), implementing
  (`/quest-start`), iterating (`/quest-iterate`), reviewing (`/quest-review`),
  advising (`/quest-advice`), merging (`/quest-merge`, `/quest-complete`), or coordinating (`/quest-run`,
  `/quest-finish`, `/quest-yolo`, `/quest-back`, `/quest-spawn`). Without one, a sub-agent takes its parent's role unless that
  is coordinating; a session on its sub-agents' PRs only, or a PR-less session
  outside a `quest/` branch that delegates work via `delegate_task`, is
  coordinating (Antigravity `transcript.jsonl` `tool_calls` are also scanned for
  `quest skill <name>` commands and `delegate_task`); one
  on a `quest-plan/`, `quest-recurring/`, or `quest-import/`
  branch is planning; one that ran `/quest-brainstorm` without a later role-bearing skill is planning unless it opened a non-planning PR itself.
  Of the remaining sessions, those with a PR are implementing if their first request
  came before the PR opened, otherwise iterating. Those without a PR are implementing
  on a `quest/` branch and interactive elsewhere.
- `waits` holds each wait a tool timed: `gate-queue` and `gate-run` for an
  outermost `quest gate`, `pull` for `quest wait` with the first activity it
  printed as `until` (null on timeout), `merge-queue` for `quest wait --land`
  and any `quest wait` that ended on `merged`, `removed_from_merge_queue`,
  `auto_merge_disabled`, or `auto-merge:moved`, and `person` from a blocking
  question, such as `AskUserQuestion` or `request_user_input`, to its answer.
  `quest gate` and `quest wait` log theirs under
  `$XDG_STATE_HOME/quest/waits` (`~/.local/state`), one file per day kept 90
  days, whenever `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID` names the
  session; a Claude sub-agent's commands carry its parent's ID, so a wait goes
  to the one sub-agent of it running then in the wait's directory. Waits may
  overlap, as parallel gates do. `null` means they could not be read, as when
  token-max could not read every transcript line. Like token costs, waits count only
  those that ended since the window's start. A wait crossing the window's
  start counts from that instant.
- `turns` lists intervals with a recorded start and end, from Codex task
  events or Claude Code prompts and completed stop hooks. ClickHouse measures active time
  within those intervals, excluding timed waits. It counts overlapping waits once in the total and reports
  time outside measured turns and waits as unknown.
- `gated` lists each outermost `quest gate` run: its `command`, when it
  asked to start, when it was `admitted` (null when it ended queued), when it
  ended, and the CPU milliseconds its command used, read from its systemd
  scope once it exits, or null where the gate owns no scope, as on macOS or
  Windows. The gate logs
  each run as one line among the waits, and the record takes its
  `gate-queue` and `gate-run` waits from it. `nix build` counts little here,
  since `nix-daemon` builds outside the scope.
- `shell` is null, as Quest samples no shell calls; records from an older
  `quest` list each call's `command` in
  groups of overlapping calls with the session's cgroup CPU. `gated` is null
  for a session on another host and counts the runs that ended since the
  window's start.
- A `command` keeps only the programs it ran, in order and each once, with
  the subcommand of those that take one, such as `cd; cargo build; tail`:
  never arguments, assignments, redirections, or here-document bodies, since
  a command line can carry a secret and records leave the host. Programs
  such as `git`, `cargo`, `just`, `nix`, and `npm` keep their subcommand
  when it is one of a fixed list of common ones, such as `build`, `check`,
  and `test`; any other's first argument is data and stays. A program counts
  only as a shell builtin or one the host can run, on `PATH` or by its path,
  so a variable, or a word Quest's reading of the script mistook for a
  program, is `?`.
- `split` is always null.
- `rulesVersion` is the version of the `quest` that queued the session's stop,
  whose rules it ran under; a sub-agent takes its nearest queued ancestor's,
  and a session no stop recorded one for reads `unknown`.

Transcripts stay on this host. Session records omit prompt and reply text.
Opted-in decision records omit the question text and option labels.
Without an ingest token, hooks queue nothing. Each stop names its ingest
destination. A flush with no token or another destination leaves it queued.

No hook runs in a reviewer, so `quest review` queues each Claude Code and Codex session it starts
the same way, each reviewer's, once the round's record names them, so reviewer spend reaches Kixel Quest
beside the writer's. A round that reuses its sessions runs no turn and queues nothing; each later round starts a
fresh CLI session and queues it. A failure to queue is said on stderr and never fails the round.
Each carries the PR the round recorded on, the branch it reviewed, and its role, reviewing, which a
flush takes over what it infers, so a session from the runner's review checkout or a detached one is sent on that PR, a
fork's included, and sent on the fork itself for a fork's own PR, as is a sub-agent it starts anywhere in that checkout. A round that recorded on no PR is sent on a PR its branch heads in the checkout's own repository, never
on a stranger fork's of the same name.

`quest advise` queues each session it starts the same way, with the role advising, answered or not (skipping only
verified 0-token `agy` quota rejections). An `agy` session's
queue entry also carries the tokens its turns reported, which a flush prices at the model's API list rate, marking the
cost incomplete where quest knows none, only where token-max lists no transcript for it; token-max's record, priced from
the whole transcript, wins, so a session never counts twice. It keeps such a session until a PR opens on its branch.

A flush checks `GET /ingest/repositories` before pricing sessions with token-max.
It drops uncovered groups and reports each once. A transient lookup failure
keeps records queued.

With `QUEST_INGEST_URL` and `QUEST_INGEST_TOKEN` both set, or `ingest.json`
naming the server and token, a flush posts
records, incidents, heartbeats, quota samples (`POST` only), and decision
records (only after `quest setup --decisions`) to that server's `/ingest/*`
with the ingest token, and uploads no transcripts. It posts queued review
runs to `/ingest/reviews`, and `quest-land` posts queue transitions and
snapshots to `/ingest/queue` asynchronously. Each post carries the repository's
GitHub ID and events. The server accepts snapshots only from a sender in
`QUEST_QUEUE_SENDER`. A snapshot lists eligible and testing PRs on one base.
The watcher refreshes unchanged and empty queues on its minute cadence so a
stalled queue can be distinguished from a missing watcher.

The server also takes the session behind each PR hold at `POST /ingest/holds`,
which no `quest` command posts yet. `v_hold_owners` reads each hold's newest
owner. Its `gone_at` is when that session's own host found its process gone;
null means unknown, not alive.

Hosts that read subscription quotas outside `quest` post them to
`POST /ingest/subscription-quota` with an ingest token, as `{"samples": [...]}`
of up to 1,500 readings from the last 90 days. Each has `at` (ISO 8601 UTC
ending in `Z`), `provider` (`codex`, `claude`, or `antigravity`), `pool`
(`codex`, `claude`, or Antigravity's `gemini` and `antigravity_claude_gpt`),
an opaque `account` that is stable across hosts, `window` (`five_hour`,
`seven_day`, or `fable`), and `used_percent`. Each also has `resets_at`,
`monthly_usd`, and `share_of_weekly` (a `fable` window's fraction of the weekly
window), which may be null but are always present. An optional `grant_claim`
(`{"grant", "result", "at"}`) can mark a reading. A malformed reading refuses
the whole post. Every five-minute tick can be posted as is: ClickHouse's
`v_subscription_quota` and `v_subscription_cost` views collapse retries and
hosts that read the same seat.

With the same ingest bearer token, `GET /ingest/repositories` returns
`{"repositories":["owner/repo", ...]}` with the current lowercase names
covered by the Kixel Quest App. On every record or review upload, including
retries, the server checks the repository ID and name and every review
outcome's round. It stores no rows of a post it refuses, and answers HTTP 422,
which senders, unlike a 403, do not read as a revoked token. When the post's
own repository is outside that coverage or its name and ID disagree, the 422
refuses it whole. The sender drops the refused group, reports it once, and
continues with other repositories. When only some review outcomes are on rounds of
uncovered repositories, the 422 lists them as `{"error", "outcomes": [...]}`,
and `quest records flush` keeps them queued for retry and posts the run
again without them.

A timer reads its own environment, so give it
both variables too, or set neither anywhere and keep the server and token in
`$XDG_CONFIG_HOME/quest/ingest.json` (`{"url": "https://...", "token":
"..."}`), which every hook, `quest records flush`, `quest review`, `quest land`, and
`quest ci post` read when the environment sets neither variable, with no
service-specific environment. A token in `QUEST_INGEST_TOKEN` needs
`QUEST_INGEST_URL`, and `QUEST_INGEST_URL` alone means no ingest token (as for
`quest ci post` with the job's OIDC token, or a host that only queries), never
the file's. On Linux and macOS the file must be the user's own and readable by
no one else (`chmod 600`), or every reader fails; on Windows, where nothing
checks its access, it relies on the user profile's default owner-only ACL, so a
custom `XDG_CONFIG_HOME` there must be a directory only the user can read.
Records that wait because of a destination mismatch are reported once at the
next stop.

`quest setup` installs `Stop`, `SubagentStop`, and `SessionEnd` hooks for Claude
Code and Codex. They queue the session under `$XDG_STATE_HOME/quest/records`.
`SubagentStop` queues the parent in Claude Code so a flush also reads its
children. In Codex it queues the child. Each hook that queues a record,
`quest review` and `quest advise` start `quest records flush`
in the background at low priority. Scheduled passes start at least 15 minutes apart, since
a pass runs token-max and reads GitHub, so a flush started sooner waits, saying
until when. Queued sending scans transcripts at most once per destination,
from its earliest eligible session start. A manual backfill scans separately. One scheduler per user takes requests
from other flushes. A separate OS lock keeps passes from overlapping.
A manual backfill waits only for an active pass, runs with the caller's settings,
then flushes queued records even if repricing failed. The scheduler exits once no stop queued since its
last pass, resend, or partly read transcript asks for another pass, so a queued
record waits at most 15 minutes with no other trigger. It never stays to wait
out a failing group's backoff: the first flush a stop or timer starts after it
tries that group again:

```console
$ quest records flush
2026-12-11T10:00:01.000Z sent 3 records and 0 decisions of acme/app to https://kixel.quest/ingest/records
2026-12-11T10:00:01.500Z sent a heartbeat naming 3 ended sessions to https://kixel.quest/ingest/heartbeats
```

No service runs: a host with no agent running sends nothing until the next
session stops. Hosts that should report while idle, such as always-on servers,
run `quest records flush` from an hourly OS timer. A killed flush abandons only
its current pass, which the next one repeats. A flush that fails outside a pass,
as when it cannot take its lock, leaves the failure for the next stop to say.

Releases before `quest records flush` ran a resident sender that
`quest records install` set up. After upgrading a host that installed it, run
`quest records install` once more: it is now a deprecated no-op that stops and
removes that sender for the current user, keeping queued records, and exits 0
when none is left. Or run `quest records uninstall` with the old release before
upgrading, or remove it by hand: the
systemd user unit `quest-records.service` (`systemctl --user disable --now
quest-records.service`, then delete its file under `~/.config/systemd/user`), the
launchd agent `dev.moq.quest.records` (`launchctl bootout
gui/$(id -u)/dev.moq.quest.records`, then delete
`~/Library/LaunchAgents/dev.moq.quest.records.plist`, which loads it again at the
next login), or the Windows scheduled task `Quest Records <SID>`. Left in place, it fails each minute on the
missing `records sender` command, or, pinned to an old binary, keeps sending
beside the new flushes.

A session whose routing was saved by `quest records route` or `quest review` is sent with its `routing`.
Other sessions carry `null`. A flush at least 45 minutes after the last
heartbeat posts `{"ended": [...]}` to Kixel Quest's `/ingest/heartbeats`, after its
records pass. The heartbeat names the sessions a flush found served since the
last heartbeat, even if a record upload failed. This lets the factory show when
a host goes quiet or a named record is missing. A failed heartbeat keeps its
sessions, stays due for the next flush, and is said by the next stop. A 401
or 403 stops records and heartbeats until the ingest token changes.

A flush uploads to Kixel Quest's `/ingest/quota` once per UTC clock hour. `POST`
carries `{host, at, samples}` with the `core` and `graphql` account limits from
`GET /rate_limit`. A separate `POST` carries `{host, at, samples: [], requests}`
with a completed UTC hour's direct API attempts from Quest's account client, one
for each hour since the last upload up to a week back, its `at` the next hour's start,
including retries and conditional requests. The quota probe, Git operations,
external tools, and the land daemon's App client
are outside the count. A flush marks the first hour as partial if it started
counting partway through and recorded any attempts. Each attempt also appends
a `<command>\t<route>\t<charge>` line to `$XDG_STATE_HOME/quest/github-requests/<hour>.routes`
(hours since the epoch) once answered, such as `wait	POST /graphql repository.pullRequest.author	200 graphql 2`
or `pr view	GET /repos/kixel-ai/quest/pulls/:n	304 core`. The charge is the
status and the rate limit GitHub charged it to, then a GraphQL query's points
by GitHub's published formula, such as `200 graphql 3`, or ` refused` when GitHub
refused it for that spent limit, or `error` when no answer came. A 304 and a
refusal cost no quota. A named GraphQL operation's route is its name, and an
unnamed one's its first three nested fields. Requests to security advisories, private forks of public repositories and
unclassified repositories log only the method and `:private`. Reads and writes
use visibility learned in this command or from metadata less than 15 minutes old.
`cut -f1 ~/.local/state/quest/github-requests/<hour>.routes | sort | uniq -c`
counts an hour's GitHub request attempts by command, and
`awk -F'\t' '$3 !~ /^304 |refused$|^error$/ { split($3, c, " "); spent[c[2] "\t" $1 "\t" $2] += c[3] == "" ? 1 : c[3] } END { for (k in spent) print spent[k] "\t" k }' <hour>.routes | sort -rn`
sums the points its charged ones spent by quota bucket, command, and route. Each upload is queued independently under
`$XDG_STATE_HOME/quest/records/quota` until Kixel Quest takes it, through
an outage or a 503, and dropped after a week. A 403 drops that upload, and a 401
stops posting until the ingest token changes.

With host metrics on (`quest setup --host-metrics`) and `QUEST_INGEST_URL` and
`QUEST_INGEST_TOKEN`, or `ingest.json`, naming an ingest server and this host's token for it, each
flush also posts the `host-runs/` (gated command runs and agent admission waits)
and `cache-savings/` entries logged since the last to `/ingest/host-metrics`, as
`HostMetricsUpload` in `packages/core/src/host-metrics.ts` defines, with
only the `spec` fields Node reports on every OS and no rollups or cache scrapes,
which only an older `quest` sent. Each entry's `repository` is kept only when the
ingest server's `GET /ingest/repositories` lists it, read as each pass posts,
and nulled otherwise, or for every entry when that list cannot be read. Cache savings include each unit’s cache lookup
time and SHA-256 key (which hashes keyed variables by value) and, for units
that ran, the batch finish time and whether they passed. Skipped units, units
without a lookup, and passes with malformed reports or changed inputs carry
no key. `quest records flush` samples no OS or cache-server metrics.
Run [`quest host-metrics`](#publish-live-host-metrics) separately for live snapshots. A gate run's line also keeps
`peakWorkingSetBytes`, the most a 500 ms sample saw its Linux scope hold less
inactive file cache (null for a run shorter than one sample or without a
scope), which stays on this host. Uploads stay queued under
`$XDG_STATE_HOME/quest/records/host-metrics` through an outage, a 404, or a 5xx,
backing off from a minute to six hours, and entries older than a week are
dropped. A 401 drops the queue until the token changes.

Each pass runs token-max on this host from the earliest queued session's first
instant, reads the PRs updated since then, or since its last upload for that
repository read them, if earlier, so a PR opened since on a sent session's
branch is seen, and posts `{"repositoryId": <id>, "records": [...], "breakages": []}`
with `Authorization: Bearer <token>`, one upload per repository, each
queued session with its sub-agents. `repositoryId` is the repository's GitHub ID
as a flush resolved its name, or for a review on a fork's own PR as `quest
review` found it, so a name another repository takes before the upload arrives
never moves its sessions. A fork review reads its PRs under the name
GitHub gives that ID when it is sent, so a fork renamed while it waits keeps its
own PRs; one whose fork GitHub no longer shows is dropped, and the next stop
says so once.
Breakages are left to Kixel Quest, which reads each merged PR's `## Caused by`
from the body it indexes, so a Kixel Quest that predates that index records none.
Each upload is checked with `parseUpload` before it is posted. A 2xx clears the
stops it sent. If token-max skipped lines or reported deferred bytes (a line it had not yet
read when it scanned) in a session or its sub-agents, it keeps the stop for one more
pass so the next upload can replace the partial record. A fully read transcript with unknown
model pricing clears on the first successful upload. Hooks that fire during a
pass leave their own entries for the next pass. A 401 or 403 stops uploads
using that credential until it changes. A flush drops stops for a refused
credential only if it is still current. It drops batches refused with 400 or 413 and the repository group on 422.
Any other failure keeps them queued, and the next stop says so once. A failing
repository retries on the first flush after its backoff, which starts
at one minute and doubles up to six hours. A flush checks for a missing token-max again on the next pass.

With `quest setup --decisions`, a flush posts decisions after the repository's records to
`/ingest/decisions` as `{"decisions": [...]}`, each a `DecisionRecord` from `quest/core`, checked with `parseDecisions`
first and split into posts under its 1 MB limit. Each answer to a blocking or asynchronous question in a local
transcript is one decision. Its session and position identify it on resend. Questions asked together share the
harness call ID in `dialogId` so their wait counts once. The decision sends the elapsed milliseconds when known.
The call's start time stays local to the calculation. The decision also includes the asking session's role,
harness, main model and effort, the question category, and how the answer compared with the recommendation.
A typed "whatever you recommend" counts as agreement. Other answers distinguish another option from a typed reply.
It names the one PR its question or header links by URL, if
that PR is among those read; otherwise decisions from coordinating, merging, advising, auditing,
or interactive sessions name no PR. Decisions from other roles name the PR the branch the session was on when the person answered heads from the session's own repositories, opened by the answer and open when the session reached that
branch, so a follow-up after the merge still names it (the session's one PR where it ran detached, none on a branch
heading no PR yet or where the session's repositories are unknown), and that PR's open
`## Waiting` items as its body stood then, read from GitHub's record of the body's edits, a writing session's A/B arm
and cohort from its routing, and the prompts the session had asked on that PR. Its `rulesVersion` is the
version of the `quest` that queued the session, `unknown` for a session queued before quest recorded it.
Each `Agent:` entry a session introduced into a PR body it posted itself is one unasked `local-choice` decision,
numbered apart from the asked ones in the order it posted them, read from its own transcript as its answers are. A
post is a `gh pr create` or `gh pr edit` (or `quest pr`) command with a body, a `gh api` pulls write with a body, or a
forge tool's pull request create or update, that did not fail; it carries the entries of its inline body or of the
tool calls that wrote its body file and that no later write removed. Where its output names the PR, as `gh pr create`
prints its URL, that PR and repository count over the command's. An entry the session was given before it wrote it,
in a tool's output or a prompt, is carried, not introduced, as is one rewording an entry it was given or wrote before
(sharing 70% of its words or its first eight, or beginning it with at least three), so an entry counts once, for
the session that first posted it, however many sessions rewrite the body, and one removed after it was posted still
counts. Each has the same seat, arm, and rules as its session's asked decisions, the PR its post
names (else the one its branch headed), that PR's `## Waiting` items as the post left them, and the prompts the
session had asked on the PR by then. A session with no transcript, as an Antigravity writer, has none.
These are kept under `$XDG_STATE_HOME/quest/records/decisions` as first sent, asked and unasked apart, so a resend
after an upgrade rewrites none of them. No question's words, option labels, typed answer, or entry text leave the
host: the title names only the category, and the recommended and picked labels are left empty. A pass reads GitHub's
body history only for decisions not yet kept, before the group's records are posted, so a failed read backs the group
off as any failed GitHub read does, with nothing sent twice. A forked Codex session
leaves out the answers and posts it copied from its parent. A 5xx or 429 keeps the repository's sessions queued and backs off
as a failed upload does, sending records and decisions again. Other refusals
drop decisions with a notice. A 401 also stops uploads with that token.

A deploy or alert reports what it found with `quest records incident`, which
posts one breakage at once to Kixel Quest and fails loud on any
answer but a 2xx, since nothing retries it:

```console
$ quest records incident https://alerts.example/1 --found canary
reported https://alerts.example/1 open, its culprit unknown
$ quest records incident https://alerts.example/1 --found canary --pr 42
reported https://alerts.example/1 against #42
```

The ID is the reporter's, and a report with the same ID replaces the last. An
incident stays open, and the store counts open ones apart, until it is
reported again with `--pr`, or a merged fix names it on its culprit's
`## Caused by` line, as `(incident https://alerts.example/1)`, in its body at
merge (for a fix already merged, report it with `--pr` instead): when Kixel
Quest indexes the merged fix, it records the fix's breakage under the incident's
ID, so it replaces the open one as one record holding the culprit, the fix, and
the incident. One fix closes several incidents of a
culprit with a line for each. `--found` is one of `check`, `reviewer`, `queue`,
`canary`, `person`, or `customer`, and `--at` sets when it was found, as
an ISO 8601 date and time with a `Z` or offset, by default now. Reverts and red default-branch runs are not reported here: the
store reads them from GitHub itself.

### Querying telemetry

`quest query "<SQL>"` runs one read-only SQL statement on the visibility
server's ClickHouse, at the origin `QUEST_INGEST_URL` names (it has no
default), with the read-only token in `QUEST_QUERY_TOKEN`. With
`QUEST_QUERY_TOKEN` unset, it reads both the origin and the token from
`$XDG_CONFIG_HOME/quest/query.json` (`{"url": "https://...", "token": "..."}`,
owner-only as `ingest.json` is) instead, whatever ingest variables are set, so
the read-only token stays apart from the unattended senders'. It prints the result
as TSV with a header row, JSON lines (`--format json`), or a Markdown table
(`--format markdown`). Pass `-` to read the SQL from stdin. `quest query
--schema` prints every table and view with its columns and descriptions, views
first.

```sh
$ quest query "SELECT number, title, total_cost FROM v_pr_cost WHERE repository = 'kixel-ai/quest' ORDER BY total_cost DESC LIMIT 5"
$ quest query --schema --format markdown
$ quest query "SELECT * FROM v_review_scores"
```

The curated views join and deduplicate the raw tables: `v_quests` (each
repository's latest quest tree), `v_claims` (each quest's live claim),
`v_milestones` and `v_burndown`, `v_open_prs`, `v_landed` (PRs merged on
GitHub or landed by the trusted merge queue, with the head the queue tested),
`v_pr_review_coverage` (which landed head a passing review names),
`v_pr_cost` (spend by role plus the spend of later `## Caused by` fixes),
`v_pr_benchmark` (tokens, observed CPU, measured and unknown time, and risk
for the current PR head), `v_pr_review_rounds` (individual reviewer rounds),
`v_review_scores` (weekly scores by seat, model and effort with distinct mature PRs
and 7-day escapes per score), `v_model_cells` (cost, review rounds, first-round findings, and 7-day
escaped-bug rate by size, role, model, and effort), `v_escaped_bugs`,
`v_host_health`, `v_sessions`, `v_priced_sessions` (sessions with whether
their price is complete), `v_sized_sessions` (priced sessions with their routed
size, else their quest's size when they started, else their only PR's size),
and `v_session_pulls`. The dashboard's Models & Spend tab
reads one row per PR from `ui_writer_pulls` (the writer that ran, its A/B
assignments, lifetime cost with later fixes, hand-backs, and mature 7- and
28-day escapes), `ui_reviewer_pulls` (each reviewer seat's cost, finding
outcomes, unique catches, and missed escapes), and `ui_pr_coverage` (each
landed PR's sessions by host). A query may read the raw
tables too, which read deduplicated as well. Queries run as a read-only
ClickHouse user limited to 10 seconds, 1 GB of memory, and 100,000 result rows.

Before upgrading an existing database to the consolidated schema, run the
previous server through migration `0069_empty_polls.sql`. Migration 0066
adds `queue_landings.commit`, which the refreshed views require. The first
startup rewrites the legacy ledger and drops `otel_spans`, `breakages` and
`transcripts`. Take a backup first. Fresh databases need no legacy migrations.

Server administrators run `kixel-quest-sync-tree <owner/repo>` on the visibility server once per repository before webhook cutover. It reads the server's GitHub App and ClickHouse environment to seed the default branch's quest tree and root `flake.lock` pins, latest stable release, open issues, open PRs (including auto-merge and native queue membership), and upstream claim refs that did not land. Enable Checks, Commit statuses, Contents, Issues and Pull requests read permissions and issue, pull request, review and release events on the App first. Rerun the seed for existing repositories. The dashboard leaves the import count unknown until the complete listing arrives. Repositories with no branches still seed their issues.

### Engineering dashboard

Set both `CF_ACCESS_TEAM` and `CF_ACCESS_AUD` to serve the dashboard at `/`. Without them the
dashboard is disabled. Cloudflare Access protects the page, assets and named read-only reports.
The browser never needs a SQL token. Keep the Access policy separate from machine routes.

Overview (`#attention`) surfaces active regressions and alerts (sharing `/api/health`'s spend spike, runaway session, escape-rate, and cache hit detectors alongside model throughput, CI failures, queue stalls/drops, expected host outages, and telemetry gaps), a 6-panel Grafana-style trend grid (7D / 14D / 28D), and an actionable backlog strip/table of untriaged issues and open PRs.
Backlog (`#projects`) lists repositories by actionable untriaged issue and PR counts (with `#projects/owner/repo` trend drill-downs and lagging upstream releases). Drafts count first; Merging includes GitHub auto-merge, GitHub's native queue, and candidates in a fresh Quest poll; Ready covers the remaining open PRs. After the initial GraphQL seed, signed enqueue and dequeue deliveries update native membership without API calls.

Spend & Quality (`#models/spend`, `#models/quality`, `#models/health`; `#models/experiments` redirects to `#models/health`) tracks consolidated spend trends, active runaway sessions, highest-spend open PRs, escape-rate trends, model throughput, and active A/B experiment readouts. System (`#system/ci`, `#system/caches`, `#system/fleet`, `#system/sources`) tracks CI/queue trends and backlogs, cache hit rates, host health and GitHub limits, and telemetry stream freshness.

While visible, the page refreshes every minute and pauses in an open detail drawer.
The dashboard migration removes the old database account. Coordinate the package upgrade with removal
of external dashboard provisioning and take a database backup before upgrading.

### Correcting indexed breakages

On the visibility server, run `kixel-quest-breakage-override decision.json`
with the server's `CLICKHOUSE_URL`, `CLICKHOUSE_USER` and `CLICKHOUSE_PASSWORD`
after the schema is current. Find the original attribution and its GitHub
repository IDs in `v_reported_breakages`. An incident target uses its owning
repository ID and incident name. The command refuses a target with no indexed
fix: a decision replaces the whole row, so correct an open incident after its
fix merges.

```json
{
  "target": { "repository": 123, "incident": "deploy-42" },
  "replacement": { "repository": 456, "culprit": 12, "found": "canary" },
  "reason": "The deployment included both repositories"
}
```

Set `replacement` to `null` to remove the attribution. For a row without an
incident, use `{"repository":123,"culprit":7,"fix":{"repository":456,"number":8}}`
as the target. A pair decision also covers reports of that pair that name an
incident. Repository IDs keep decisions bound across renames and name reuse.

A replacement can change `repository`, `incident`, `culprit`, `fix`, `found`,
`reviewer`, or `severity`. Omitted fields inherit from the active correction for
the same target or from the original attribution. The command retains the
original observation time and the evidence in `breakage_reports`. Keep the
decision file to retry it verbatim. Read `v_breakages`, `v_pr_cost`,
`v_model_cells`, or `v_escaped_bugs` for the result.

The flake's `server` package is what a host runs: `kixel-quest-server`, configured by the environment
[`packages/server/src/main.ts`](packages/server/src/main.ts) lists.

## Headless agents

Coordinators dispatch entries from `quest`'s ranked lists through async
worktree delegation (`delegate_task` with `isolation: "worktree"`) whenever it
can set the entry's provider, model, and effort, otherwise only through native
workers that match the entry and isolate each worktree.

For each new delegated or native start, iterate, or review session, the
coordinator puts a filled-in command like this first in the brief. The child
runs it as a standalone command before working:

```sh
quest records route --size M --harness codex --model gpt-6.3-astra --effort medium --passed claude/claude-opus-5-6/medium=logged-out
```

The command records routing for the child session identified by the harness.
Claude Code and Codex need `quest setup` and a Quest with `records route` on the
harness's hook `PATH`.

Keep the literal `quest records route` prefix in Codex briefs. Codex must trust
the Quest hooks and support rewriting Bash input with `PreToolUse`, verified
with Codex 0.172.0. Its hook saves the routing outside the shell sandbox.
A Codex call the hook did not rewrite fails, naming why: Quest's hooks missing
or drifted from `hooks.json`, untrusted or modified since trusted (re-trust
them with `/hooks`), or trust Codex could not report. `quest setup --status`
reports the same, and `quest setup --status --probe` runs one short Codex turn
to check that `SessionStart` and `PreToolUse` actually ran.
In Claude Code, Quest's hook supplies the child ID to the command. Brief a
routing-capable invocation such as `bun run --silent quest` in the trusted
Quest checkout or the path to a current installed Quest. In Antigravity
(`--harness agy`), the command reads `ANTIGRAVITY_CONVERSATION_ID` with no
hook. Repeat `--passed` in rank order. When a writer runs an A/B arm, give both
`--arm` and `--cohort`.

`quest gate admit --probe` prints a read-only JSON snapshot without reserving a
slot or waiting. It reports `os`, `arch`, `nix` (on PATH outside Windows),
`pending` agents and `memory` in bytes (`total` usable, `available`, per-agent
`need` and `headroom` equal to available minus pending reservations). The
`cpu` object includes `budget`, command counts `running` and `queued`, their
charges `runningCpu` and `queuedCpu`, `backlog`, and `pressure` (Linux CPU PSI
`some` percentages `avg10` and `avg60`, or null when unavailable). A busy probe
still exits zero with `ready: false` and `reason` of `memory`, `load` (sustained
CPU pressure) or `queue` (null when ready).

When fresh local provider quota readings exist, `--probe` also includes an
optional `quota` map keyed by harness (`claude`, `codex`, `agy`) with
`remainingPercent` (`0`–`100`), optional `resetsAt`, optional per-model
`models` entries (`{ remainingPercent, resetsAt? }`), and `updatedAt`. `ready`
stays scoped to host compute capacity so an exhausted `agy` account still
accepts Codex and Claude tasks. External host tooling writes
`$XDG_STATE_HOME/quest/provider-quota.json` (overridable via
`QUEST_PROVIDER_QUOTA_PATH`) atomically with
`{ "updatedAt": "<ISO>", "providers": { "<harness>": { "remainingPercent": <0-100>, "resetsAt"?: "<ISO>", "models"?: { "<model>": { "remainingPercent": <0-100>, "resetsAt"?: "<ISO>" } } } } }`.
Missing, unreadable, malformed, stale (`updatedAt` older than 30 minutes), or
expired (`resetsAt` in the past) snapshots are treated as unknown and omitted.
Live `agy` `ReviewLimitError` responses naming an explicit `resetsAt` are also
cached in `$XDG_STATE_HOME/quest/provider-quota-observed.json` until `resetsAt`
(unknown-reset throttles are never cached). Before spawning an `agy` backup
reviewer, tiebreaker, or advisor turn, `quest review` and `quest advise` check
this combined fresh quota state and short-circuit with `ReviewLimitError` when
the target model or harness is at `0%`, failing over immediately instead of
paying a 429 round-trip.

Before dispatch, run `quest gate admit --try` on the target host. On busy
(exit 3), leave one `quest gate admit` waiting in the background there while
other work continues. Each success admits one dispatch for five minutes. Admission waits for CPU pressure to ease and the gate queue backlog to drain. The host needs one command's memory budget, min(4 GiB, RAM/4),
plus one budget for each agent admitted in the last five minutes. On macOS,
the first agent skips this check. On Linux, admission accounts for the
user's `background.slice` limit when builds run there. A full slice can
delay new agents even when the host has free memory. Running agents continue
and their builds queue independently. Use `quest gate -- admit` to run an
executable named `admit`.

`quest start` uses Git worktrees and initializes submodules recursively in a
new checkout. At the expected path, it reuses a detached checkout of the
same repository only at an ancestor of the target branch or an empty claim
on the base. An unrelated directory or another branch blocks checkout.
Before `git worktree remove <path>`, check for nested checkouts, including
ignored ones. Keep their parents even when Git reports a clean tree. Quest does not prune checkouts
or their build artifacts. Older Quest checkouts may be locked. Verify that no
session still uses one before running `git worktree unlock <path>`.

## Work with your agents

Open this repository in Claude Code or Codex. The binary carries the skills;
a repository installs only a stub per skill, so the installed version decides
what your agents follow. Claude Code's stub inlines `quest skill <name>` when
the skill is invoked; Codex's asks the agent to run it. Either way the skill
arrives with the guide sections and other skills it builds on, in one call:

| Skill | What it does |
| --- | --- |
| `quest-brainstorm` | Review the current code and quest tree (or a focused topic) for missing product needs, deletions, state-of-the-art ideas, and bold spikes before planning. |
| `quest-plan` | Ask the questions that turn an idea into scoped quests, including recurring ones whose finishing PR creates the next run. |
| `quest-import` | Triage untagged GitHub issues, close low-value reports, fix small issues and plan larger keepers, advance the resulting PRs, then recheck until idle (maintainers only). Ask separately about each external or unconfirmed author’s issue. Add `afk` / `afk soon` to run under `quest-afk`. |
| `quest-start` | Claim a ready quest, complete it, and open a PR. |
| `quest-iterate` | Iterate on an open PR to settle its open decisions, fix CI and review findings, and push. |
| `quest-review` | Review a PR's branch locally with a model no weaker than its writers, then mark it ready for review. |
| `quest-advice` | [Ask a stronger model for advice](#ask-for-advice) on a PR decision or a stuck branch. |
| `quest-merge` | Queue a PR to land (maintainers only), running `quest-iterate` first when it needs work. |
| `quest-run` | Orchestrate a project from one session: start ready quests, auto-merge clean write-access and reviewed `security-pass exempt` bot PRs (pausing only for irreversible/high-blast-radius changes, dramatic changes in direction, external human PRs, open/disputed decisions including `AFK (unsure)`, or review locks), and settle what quests and drafts wait on you, in a loop until only your decisions remain. Pass `afk` / `afk soon` to run under `quest-afk` from the start; remaining args such as `m0`, or `prs` to start none, narrow only which quests start; PR work always covers every open PR. |
| `quest-yolo` | Run `quest-run` with `/quest-start`, `/quest-iterate`, `/quest-review`, and `/quest-advice` workers spread across this machine and reachable T3 linked environments, scheduling by `## Hosts` OS, architecture and Nix constraints, available models, placement rules, `quest gate admit --probe` capacity and fresh provider quota headroom (preferring `agy` headroom for `agy`-led work), and remote `quest gate admit --try` (falling back to 1 task/host when unavailable) while keeping questions and merges local. Arguments matching a linked environment's label limit which remote hosts join alongside local, `afk` / `afk soon` runs under `quest-afk` from the start, and remaining arguments act as `quest-run`'s quest filter. |
| `quest-finish` | Wind down a `quest-run`: start no quests, let running agents finish, and still take ready PRs to merge. |
| `quest-afk` | Keep a session such as `quest-run`, `quest-yolo`, or `quest-import` going while you are away: makes decisions automatically and records each in the PR's `## Decisions`, auto-merges confident reversible PRs within the `Merge picks` rules, resolves a review `next decide` lock (once until your next unlock) by applying the ruling (`QUEST_AFK_UNLOCK=1`), and holds ready any PR carrying `AFK (unsure)` decisions (which `quest merge --land` refuses) for `quest-back`. It waits for you on `--accept`, PR closes, issue closes it would ask about, external comments, untrusted PRs lacking a security pass, teammates' stale claims, releases, and human-only actions; `afk soon` asks pending questions in one batch before you leave. |
| `quest-back` | End `quest-afk`, relitigate `AFK (unsure)` decisions on held ready PRs, list confident `AFK:` merges for spot-checks, settle queued blockers, and resume interactive mode. |

Use `/quest-plan` in Claude Code or `$quest-plan` in Codex. Skills coordinate
within your agent session. A started quest stops at a pull request; merging is
a separate invocation, so you review every change.

To use Quest in your own repository, paste this into your agent:

```text
Follow https://github.com/kixel-ai/quest/blob/main/SETUP.md to set up Quest here.
```

The [getting started guide](docs/getting-started.md) covers what happens next.

`quest context` prints the rules agents follow in every task, `quest context <pack...>`
prints on-demand topic packs (`--list` lists them), and `quest guide`
prints the quest format and workflow agents read before working on a quest outside a skill;
`quest guide prompting` prints one section.

### Configure your agent

`quest setup` configures your own Claude Code, Codex, and Antigravity (`agy`)
settings for quest work, in every repository:

```sh
quest setup
```

Host metrics and decision uploads default off. On a terminal, setup asks
about unset host metrics. Use `--reconfigure` to answer again.
Flags work with or without a terminal.

- `--decisions` and `--no-decisions` set host-wide consent for decision records
  sent to the visibility server. Transcripts stay local.
- `--host-metrics` and `--no-host-metrics` set host-wide consent in
  `$XDG_CONFIG_HOME/quest/config.json` for uploading this host's gated command
  runs, agent admission waits, and cache savings. Disabling removes pending host
  metrics and their local logs at once.

Explicit flags take effect before any prompt or hook change.

It sets Claude Code's `env.BASH_MAX_TIMEOUT_MS` and
`env.BASH_DEFAULT_TIMEOUT_MS` to 3300000, so a foreground command such as
`quest wait` or a gated build runs for up to 55 minutes, just under the 1h
prompt-cache TTL, without the agent passing a timeout or backgrounding it.

It also loads the rules once. The repository's `Quests: ` line has agents run
`quest context` before any work, which costs a turn and is summarized away
when the session compacts. Instead, `quest setup` installs a `SessionStart`
hook (startup, resume, clear, and compact), and for Claude Code a
`SubagentStart` hook, each running `quest hook` (`quest hook --codex` for Codex), which adds `quest context` to
the session in a repository whose root `AGENTS.md` or `CLAUDE.md` has the
`Quests: ` line, and nothing elsewhere. They also add the primary language
packs for the manifests at the checkout's root (`rust` for `Cargo.toml`, `ts`
for `package.json` or `tsconfig.json`, `python` for `pyproject.toml`, and `nix`
for `flake.nix`), once per session; agents print other packs with
`quest context <pack>` when their work needs them. Claude Code caps each hook's
context at 10,000 characters, so its packs come from a second `SessionStart`
and `SubagentStart` hook running `quest hook --packs`. Codex holds the rules and
packs in full, rather than spilling them to a file, through the hook's
`additionalContextLimit`. Quest loads no rule files: Claude Code reads its
native `.claude/rules/`, and Codex its own instruction files (`AGENTS.md` and
overrides) from the project root down to the directory it starts in. A new session's `SessionStart` (startup or clear) and a Claude Code
`SubagentStart` also keep the GitHub repositories the checkout's origin
fetches from and pushes to, and its branch, under
`$XDG_STATE_HOME/quest/started` for as long as its transcript stays, so its
[record](#session-records) still names its repository and PR once the checkout
is deleted. Codex transcripts name only the branch a session started on, and
token-max names no branch for an Antigravity conversation, so Codex's `Stop` and
`SubagentStop` hooks and Antigravity's `Stop` hook also note there each branch a
turn ends on in the hook's checkout, and
`quest start` notes the branch it claims for a lone Codex or Antigravity session
(only one of `CODEX_THREAD_ID` or `ANTIGRAVITY_CONVERSATION_ID` set, without
`CLAUDE_CODE_SESSION_ID`). The record sender matches those branches to PRs too.
Rerun `quest setup` after upgrading to remove obsolete Claude Code worktree hooks.

The rules a program can check are enforced instead of read. A `PreToolUse`
hook denies the following calls and explains why:

- a T3 `delegate_task` call missing `target.providerInstanceId` or `target.model`
  when `target.environmentId` or `ANTIGRAVITY_CONVERSATION_ID` is set. This
  check applies wherever the checkout has `quest/README.md`, independently of
  the `Quests: ` line.
- a `git push` whose refspecs lack a `:`;
- a force-push, `git rebase`, or `git pull --rebase`, unless the command
  starts with `QUEST_USER_ASKED=1` because the user asked for it;
- killing processes by name with `pkill` or `killall`, which can hit sibling agents;
- loading the CPU with `stress` or `stress-ng`, which starves sibling agents;
- `gh run view --job` (or `-j`) with `--log` or `--log-failed`, which can drain
  the shared GitHub REST quota. Download the run archive once with
  `gh api repos/<owner>/<repo>/actions/runs/<id>/logs > run.zip` or use
  `gh run view <run-id> --log-failed`. Prefix with `QUEST_USER_ASKED=1` only
  when the user explicitly asks for one job's log.
- a `gh pr` or `gh issue` command whose `--body-file` (or `-F`) names a file
  while a here-document, here-string, or `<` redirects its stdin, which `gh`
  ignores. Pass `--body-file -` to post stdin.
- a question dialog, Claude Code's `AskUserQuestion`, Codex's
  `request_user_input`, or Antigravity's `ask_question`, with a question of two
  or more options none of which ends with `(Recommended)` (for `ask_question`,
  whose own tool description puts the mark first, starts or ends with it).

Antigravity gets this `PreToolUse` check, running `quest hook --agy` on
its `run_command`, `ask_question`, and `call_mcp_tool` calls. Only T3 delegation
is checked inside `call_mcp_tool`. Antigravity's
hook output can only allow, deny, or ask. It blocks in every writable
mode, `--dangerously-skip-permissions` included. Antigravity runs a call whose
hook fails, so `quest hook --agy` denies the call instead, naming why; only a
`quest` missing from its `PATH` lets calls through unchecked. Its `SessionStart`
and `Stop` hooks keep where each conversation started and the branch it
reached, and queue its record, which `token-max` prices from the
conversation's transcript.

For Claude Code, `Stop` and `SubagentStop` hooks refuse to end an agent's turn
while a gated command or `quest wait`
it started still runs in the background. The hook names each command so the
agent can wait for it through the harness or stop it if it no longer needs
the result. Claude Code stops a subagent's background commands when it ends,
and a print-mode or Agent SDK session's when its turn ends. A session someone
attends (`CLAUDE_CODE_ENTRYPOINT` of `cli`, `claude-desktop`, `claude-vscode`,
or `t3-code`) keeps them and wakes when each ends, so its `Stop` hook refuses
none of them: an orchestrator can wait on agents, PRs, and gated commands that
may outlast Claude Code's 55-minute foreground cap in the background while the
user keeps talking to it.
A command is the agent's when its transcript holds the ID Claude Code
gave it on backgrounding it, so a sibling's command does not hold an agent. A
subagent Claude Code keeps no transcript for is held by every running gate,
since losing one loses a whole build, but never by another agent's wait. Claude Code lists a command
only while it runs, so the refusal ends with the command. When a turn,
subagent, or session ends, Claude Code's, Codex's, and Antigravity's hooks
queue the session's [record](#session-records) and start a flush.
For a standalone `quest records route`, `quest implementer`, or `quest review`
call, Claude Code's `PreToolUse` hook appends the calling agent's ID as a
hidden `--claude-session` argument.
Codex's trusted `PreToolUse` hook checks the literal routing arguments, saves
them under the session ID from the hook event, and replaces the command with
a confirmation.

`quest context` still prints these rules, under a last `Checked` section that
the hook leaves out, for agents without it.

`quest` must be on the `PATH` the agent starts with. Codex asks you to trust the hooks once, and after each upgrade that
changes them, through `/hooks`; until then it silently skips them. `quest
setup --status` asks Codex which of Quest's hooks it trusts, and `--probe`
also checks they run in a fresh turn. `quest review` runs Codex without your
config, so its reviewers run none of them.

It edits `$CLAUDE_CONFIG_DIR/settings.json`, or `~/.claude/settings.json`,
`$CODEX_HOME/hooks.json`, or `~/.codex/hooks.json`, when that directory exists,
and the `quest` hook in `~/.gemini/config/hooks.json` and in each T3 Code
Antigravity profile's `config/hooks.json` (under
`$T3CODE_HOME/userdata/providers/antigravity/`, or `~/.t3/userdata/...`) when
that directory exists.
It keeps your other settings, refuses a malformed file unchanged, writes each
once, and prints each change. Rerun it after upgrading. `quest setup --remove`
takes the hooks out, and each timeout while it still holds Quest's value. It
keeps the telemetry preferences.

## Where this is going

The first release should let you paste one line into your agent to set Quest up,
bring in existing GitHub issues, work through quests, and leave again without
losing your plans. The binary carries the skills, one host install serves all
your repositories, and your repository's instructions stay yours. Quest supports
macOS, Linux, and [native Windows](docs/windows.md).

[`m0`](quest/m0/) holds the most urgent work, and [the quest tree](quest/README.md) the rest of the roadmap.

## Contributing

Quest is planned in the open with Quest itself: [its quest log](quest/README.md)
is the backlog, and contributors claim quests from the same log their agents
read. To work on Quest:

```sh
nix develop
just install
just check
just test
just build
```

The merge queue runs the same checks. See [CONTRIBUTING.md](CONTRIBUTING.md) for the details.

MIT or Apache-2.0, your choice. The CLI, initial skills, and development setup
were extracted from [MoQ at `2bb3e6e`](https://github.com/moq-dev/moq/tree/2bb3e6e3f3f357be7bb5f7a8e7feb4348cfdefe4).
Original notices are preserved in [LICENSE-MIT](LICENSE-MIT) and
[LICENSE-APACHE](LICENSE-APACHE).
