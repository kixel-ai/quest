<p align="center"><img src="design/theme/logo.svg" alt="" width="96" height="96"></p>

This workspace also contains the Cloudflare Worker for the internal Kixel Quest deployment. Development and deployment are documented in the [Worker README](packages/web/README.md).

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
```

Folders are **epics**, and the quests in a folder are its children; its
README lists only what blocks it, never its children, and holds back every quest
under it until that clears. The README is the epic's
own quest, and it becomes ready once its children have merged. The top folders
are **milestones**, priority buckets run in path order, each run of digits by
value: `m0`, `m1`, ..., `m10`, or release names such as `0.22.0`, `0.22.x`,
`0.23.0`. Names sort as text otherwise, so `backlog` comes before `m0`; pick
names that sort in the order the work should run. Milestones gate nothing, a
release included; they rank ready work.
Finishing a quest deletes its file and edits no README, so PRs that finish
sibling quests do not conflict.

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

Build from source with [Bun](https://bun.sh) (or enter the pinned shell with
`nix develop`), then link the `quest` command:

```sh
git clone https://github.com/kixel-ai/quest.git
cd quest
bun install --frozen-lockfile
bun run build
bun link
```

With Nix, `nix run github:kixel-ai/quest -- --help` builds and runs it instead.
Native Windows needs no WSL for Quest: see [installation and removal](docs/windows.md).
Releases from v0.3.0 on ship Windows ZIPs; v0.1.0 is macOS/Linux-only.
Current macOS releases require Apple Silicon. Earlier [releases](https://github.com/kixel-ai/quest/releases)
retain their Intel macOS (`x86_64-apple-darwin`) archives.

For a standalone installer or archive build, run `quest upgrade --check`
to see the latest release, then `quest upgrade` to install it. To select a
specific release, use `quest upgrade --version <tag>` (for example, `v0.39.14`).
Quest verifies the platform archive against the release’s `SHA256SUMS` before
extracting it with `tar`. Use your package manager for Nix or mise installs
and rebuild source checkouts.

The [CSV export example](examples/export/quest/README.md) is a small, working
quest tree. From this checkout:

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
[{"path":"quest/m0/export.md","dependents":1,"hosts":[],"size":"S","role":"code","arm":null,"cohort":null,"models":[{"harness":"claude","model":"claude-opus-5-5","effort":"medium"},{"harness":"codex","model":"gpt-6.3-astra","effort":"medium"},{"harness":"agy","model":"gemini-4-neon","effort":"medium"}],"advise":false}]
```

Each plain output line contains the count, a tab, and the path. On a terminal,
a heading explains the count. `--json` prints an ordered array, including `[]`
when no quests are ready, and gives each quest the `hosts` its `## Hosts`
section names (empty when it runs anywhere), the `size` whose list ranks it, its model `role` (`code` by default, or `advice` from `## Role`), its writer A/B `arm` and
`cohort`, the ranked `models` that run it, and `advise` (whether a ready `code` quest draws pre-start `quest advise --quest`: 75% of `M`/`L`/`XL`, 0% of `XS`/`S` and `advice` quests), as [Route work by size](#route-work-by-size)
describes; `--limit <count>`
requires a positive integer.
Invalid trees fail with diagnostics and no ranking.
`quest-run` uses the ranking unless you explicitly select work in another order.

`--unclaimed` ranks the fetched upstream default branch's tree rather than
your checkout, so a stale checkout cannot offer a finished or deleted quest.
It then drops quests someone already holds: the quest's branch on the
upstream repository, or an open PR from that branch in any repository, forks
included. A branch whose tip is the head of a merged PR holds nothing, since
its work landed, as is one Kixel Quest's queue closed after landing it (see
`quest start`); any other closed, unmerged PR's branch still holds its quest. It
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
same way. A fork whose parent keeps no quests is its own upstream. A failed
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
problems}` objects, `gates` being `{alone, jointly}`, `problems` listing a draft's malformed choice lists as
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
`.worktrees/` that `quest worktree` owns. The default branch is the one of the
repository the claim was pushed to, a fork's own. Any
other checkout switches to the claim on a new local branch, or fast-forwards
that branch if it is already checked out; when another worktree has the branch
checked out, the checkout stays as it is and the second line prints that
worktree's directory to work in. A local branch the base holds, or
whose tip a merged PR from it landed (a squash merge leaves the base without its
commits), starts over at the claim, keeping uncommitted changes; one with
commits past a merged PR's head is refused before the claim, rather than
discarded. Any other local branch left from an earlier attempt is not moved:
the claim still succeeds, with a warning to merge the claim commit into it. A fork pushes to itself and opens the PR on its upstream, found
as for `unblocked --unclaimed`, so a fork with its own quests claims on
itself. It reads
readiness from the upstream default branch it builds on, not your checkout. It
fails on a tree `quest check` rejects, which can hide a blocker, and refuses a
blocked quest, a waiting one (a `## Waiting` item on it or an epic above it),
and one someone else holds; a rejected push means
another claimer got there first, and when two PRs race, the earliest open one
keeps the claim and the later one is closed. A branch left at a merged PR's
head is replaced, with a lease on that tip. A branch named after the claim
branch's directory, such as `quest/m1/epic` for `quest/m1/epic/one`, or inside
it, refuses the claim, since git cannot hold both; the refusal names it and
whether it is a merged PR's head, and leaves it in place. A PR counts as merged
when GitHub marks it so, or when Kixel Quest's queue, or a `quest land watch`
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

`--release` deletes the branch, with a lease on its tip, and closes its PR, but
only while the tip is still an empty commit. Once work is on the branch, hand
the draft back instead: a `## Waiting` section in its body marks it as
waiting on the maintainer.

`quest start` exits 0 when done, 3 when it refuses (blocked, waiting, held, a
branch in the way, or work on the branch), 2 for invalid arguments, and 1 for other
failures. On GitHub it
uses `GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`.

Draft claims are placeholders. This repository's only PR check is the required
`Queue`, skipped on the PR; its `Queue` workflow runs the checks when a reviewed
head enters GitHub's merge queue. Platform verification runs after pushes to
`main` and daily.

## Check a quest's PR

A PR from a quest's branch must leave that quest accurate. `quest check --base
<ref>` runs the usual check, then compares the working tree with its merge base
with `<ref>`. When the branch is a quest's path without `.md` (an epic's is
`quest/<path>/README`) and that quest exists at the merge base, the diff must
delete or edit it; it may also add follow-up quests. Any other branch passes.
The branch defaults to the current one; `--branch <name>` names the PR's head
branch instead:

```sh
git fetch origin main
quest check --base origin/main --branch quest/m0/export
```

Fetch the base first, since a stale one can predate the quest. `quest merge`
runs this on the head it lands. A merge queue's build can run it too; its
checkout is detached, so pass the PR's head branch, as this repository's
[`queue-build.yml`](.github/workflows/queue-build.yml) does:
`quest check --base "$BASE" --branch "$head_ref"`.

The check is a floor, not a review: any edit to the quest passes, so reviewers
still judge whether a rewrite matches what remains.

`quest check` also allows each GitHub issue under `## Closes` in only one quest.
For split work, use the epic's README or the final quest and cite the issue
under `## Related` elsewhere. `quest merge` refuses a PR body with closing
keywords for an issue whose quest would survive the merge, including a move.

`quest check` also compares the repository's skill stubs with what its binary
ships, reporting missing, outdated, or retired stubs, so an upgrade that
changes a skill asks for `quest init`. A job that checks a PR with a binary
built from the base passes `--no-stubs`, since that binary's skills would
reject a PR that changes a stub, and its manifest parser a `quest.toml` in a
format it predates; with it, `quest.toml` goes unchecked,
and the PR's own binary checks them in its own `quest check`. This repository's merge queue and `quest merge` do so, though `quest merge` still
checks `quest.toml` itself, below.

`quest check` also reads each `QUEST_TAG` and `QUEST_SHA256` pair in
`.github/workflows/`, the explicit release pin a job without Nix installs
quest by, and fails when the commit the tag names, read with `git ls-remote`
from github:kixel-ai/quest, is not the one `flake.lock` locks quest at, or when
a key there is not a literal pin the quest bump can rewrite. A repository with
no such pin reads nothing from the network.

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
```

A number uses the repository's `origin`, so it needs a checkout or `--root`
naming one; a URL works from any directory.
Authentication comes from `GH_TOKEN`, then `GITHUB_TOKEN`, then `gh auth token`.
Every REST read quest makes revalidates its last answer by ETag, kept per token
under `$XDG_CACHE_HOME/quest/github` (`~/.cache`, about 64 MiB), so an
unchanged read costs none of the token's GitHub quota. A repository's own
metadata (`GET /repos/:owner/:repo`), which nearly every command reads to find
its upstream, serves from that cache without asking GitHub for 15 minutes after
such a read last fetched or confirmed it. Reads acting on permissions or merge settings,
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
with Ctrl-C to stop waiting. A timeout prints a resume point as its only line:
a cursor, or the given `--since` (else the head SHA, or through Kixel Quest the
time the wait started) if setup had not finished.
Retry with it, not the original command, so activity that landed during the
first wait is still reported.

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
review-unrecorded -
auto-merge -
merge-queue -
landing-stopped -
checks success passed=14 failing=0 pending=0
review stale commented kixelated 2026-10-16T06:14:04Z https://github.com/kixel-ai/quest/pull/128#pullrequestreview-5543745302
review current commented chatgpt-codex-connector 2026-10-16T17:57:16Z https://github.com/kixel-ai/quest/pull/128#pullrequestreview-5551703054
thread PRRT_kwDOUhuoys6tUUV2 current chatgpt-codex-connector https://github.com/kixel-ai/quest/pull/128#discussion_r4297708263 packages/cli/src/gate.ts:115
hold quest:active LE_example 2026-10-16T17:57:16.000Z https://api.github.com/repos/kixel-ai/quest/issues/events/123456 1 hour ago
short-url https://kixel.quest/quest/128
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
| `author` | The PR author's login, then `write` when they can push to the base (an owner, or a collaborator whose permission allows it) or `read` otherwise, a bot included, which marks a contributor's PR. `-` when the forge does not say, as a Kixel Quest older than this line, which `QUEST_FORGE=github` reads from GitHub. A permission GitHub fails to answer fails the command. |
| `mergeable`, `merge-state`, `review-decision` | GitHub's values, lowercased. |
| `review-record` | Whether the review that counts still covers the head, and the head it reviewed: `current` when it is the head, `diff-identical` when `git diff <base>...<head>` prints the same as for it, or when the head only merged the base since, each merge the clean merge of its parents with quest conflicts resolved as `quest resolve` does, `stale` otherwise, or `unknown` when the forge cannot compare them, such as a diff too large; then `local-review`, or `no-local-review` for an older run that passed a low-risk head with none. `-` when none counts. Through Kixel Quest or from GitHub alike, the review that counts is the newest passing [`quest review`](#review-locally) commit status a user who can push set on a commit of the PR whose diff from the base is the head's, or that the head only cleanly merged the base since, the walk the land gate reads, so no edit of the PR body drops it: `current` when the status is on the head, `diff-identical` on another such commit, `stale` when only an older diff passed, and `unknown` when GitHub cannot compare the diffs. A later failing status on the head's diff, a non-writer's status, one bound to another base, or one on a commit a force-push dropped from the PR counts for none, each with a warning saying why when the walk reaches it (printed only when read from GitHub, as with `QUEST_FORGE=github`). |
| `review-unrecorded` | The head's counted `quest review` status when its run passed or accepted its findings but its Kixel Quest post was not yet stored, so the status stays failing: the commit it is on; `awaiting-record` when Kixel Quest holds no writer's push-verified post naming that status, `recorded` when it holds one but GitHub refused the success status, or `unknown` when read from GitHub, which cannot tell; then free text, the outcome and the fix: rerun `quest review --base <remote>/<base>` in the checkout that reviewed it, which posts its kept round and sets the success status, adding `--accept <reason>` and the `QUEST_USER_ASKED=1` prefix for an acceptance, which is never saved. `-` otherwise. The land gate counts the head as unreviewed until the status turns to success. |
| `security-pass` | Only on a PR whose author cannot be shown to push (not `author <login> write`): `clear` or `failed` as a writer's `quest review` status on the head itself attests the security pass for the PR's current body, `stale-body` once the body changed since, `missing` when no such status names one, as one on another commit with the head's diff, or one set before statuses named the pass, or `exempt` for a bot's head in the base repository, which needs no pass (a bot's fork head does). Kixel Quest's indexed copy may lag a body edit, so `quest merge --land`, `quest land`, and the land fixer read it live from GitHub and refuse all but `clear` or `exempt`. |
| `auto-merge` | Method, who enabled it, when, and the head it was enabled on. |
| `merge-queue` | Queue state, position, and when it was enqueued. |
| `landing-stopped` | The reason the latest merge-queue entry, auto-merge, or [`quest land`](#the-watchers-own-queue) queue entry ended (such as `merge_conflict`, `failed_checks`, `unreviewed`, `manual`, `manually_disabled`, or `merged`), who ended it, and when; `-` once the PR has entered the merge queue or auto-merge again since. |
| `checks` | `failure` if any check fails, else `pending` if any is pending or a requirement is unreported, else `success`, and `passed=`, `failing=`, `pending=` counts, all from the checks that count; `-` when the head has no checks and the base requires none. |
| `check` | `failing` or `pending`, `required` or `optional`, the result, details URL, and name. A required check or required workflow nothing reports yet prints as `pending required expected -` with its name, followed by `(from app <id>)` when the requirement names an app, or the workflow's repository and path, as `owner/name:path`. |
| `review` | `current` or `stale` against the head, state, reviewer, time, and URL of each reviewer's latest review. |
| `checkpoint` | Each bot reviewer that approves or requests changes and that the base requires, as a `finding` signal's reviewer is, its round, and its review's URL, when that review is of the head and its latest verdict there, ignoring plain comments, is neither an approval nor a dismissal, at the end of its third, sixth, ... round, where [`/quest-review` stops](#review-locally) and hands the PR back for the user's decision, who may ask [`/quest-advice`](#ask-for-advice). A round is one commit it reviewed; a dismissed review counts as one that approves or requests changes. Only printed when due. |
| `reacted:<content>` | Actor, time, and the PR or review reacted to, as `quest wait` names reactions. |
| `thread` | Node ID, `current` or `outdated`, last commenter, latest comment URL, and `path:line` of each unresolved thread. |
| `signal` | `finding` or `decision`, its URL, who posted it, and its text, for each [signal](#signals-that-hold-a-head) holding the head. |
| `afk-unsure` | How many `AFK (unsure):` items `/quest-afk` left in the body's `## Decisions` (outside code fences), which `quest merge --land` refuses, the queues hold, and the native-queue watcher dequeues and disarms (as `afk_unsure`) until `/quest-back` rewrites each to `Maintainer:`. Only printed when nonzero, and never through a Kixel Quest older than this line. |
| `hold` | Label, acquisition token, acquisition time, verified GitHub event API URL, and age; `hold -` when no label holds it. Unknown acquisition facts print as `-` and `unknown age`. |
| `starter-hold` | A draft its starter owns: last activity time, PR URL, and `last active` age. Last activity is not when ownership began. |
| `short-url` | The Kixel Quest brief, when the repository has a published slug. |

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
`landingStopped`, `checks` (`state`, `passed`, `failing`, `pending`), `reviews`, `checkpoints` (`reviewer`, `round`, `url`), `reactions`,
`threads`, `signals` (`kind`, `url`, `author`, `text`), `holds` (`label`, `token`, `takenAt`, `age`, `eventUrl`), `starterHold` (`lastActive`, `age`, `url`, or null), and `duplicates` (always empty; quest v0.32.1 and older require it). Ownership uses the state commands' shared reader without changing labels, and event links match the opaque acquisition token against GitHub's event listing. Long lists are paged; reactions are the newest 100 per PR or review,
as in `quest wait`. Any PR state exits 0, invalid arguments exit 2, and other
failures exit 1.

GitHub keeps auto-merge enabled across a writer's push without saying which head
it was enabled on, so the `auto-merge` line reads it from the auto-merge commit
body's `Quest-Land-Head` pin when [`quest land`](#the-watchers-own-queue)
queued the PR. Otherwise it is the last push or merge to the head branch before
auto-merge was enabled, from the head repository's activity; it prints `-`
until GitHub lists the current head's push, which takes seconds to minutes, and
when a push shares the second auto-merge was enabled. A head there that differs
from `head` means a push followed auto-merge: disable it, or land the new head.

### Read through Kixel Quest

Agents polling `quest status`, `quest wait`, and `quest unblocked --unclaimed`
can spend a person's whole hourly GitHub quota. Where
[Kixel Quest](https://kixel.quest) serves the repository, those reads, and the
claim and draft reads of `quest start` and `quest waiting`, go to its index of
GitHub's webhooks instead. It serves only hosts signed in with `quest login`:

```console
$ quest login
Upload this host's agent transcripts, and the decision records read from them, with its session records to https://kixel.quest? A transcript holds everything a session saw, which can include pasted secrets and file contents, and the maintainers of the repository it worked on can read it. [y/N] n
Open https://kixel.quest/login, sign in with GitHub, and enter the code BCDF-GHJK.
Waiting for its approval; the code expires in 10 minutes.
signed in to https://kixel.quest as workstation; transcript uploads declined
```

Kixel Quest issues the host a token named after its hostname, which `quest`
keeps in `$XDG_CONFIG_HOME/quest/login.json` (`~/.config`), readable only by
the user, with the answer about transcripts. `quest login --transcripts` and
`quest login --no-transcripts` explicitly set that answer. Without a flag, the
first login reuses a saved `quest setup` choice for the same origin, if any.
Signing in again asks for consent again, and only a `y` or `yes` agrees.
After agreeing, `quest records flush` uploads each session's transcript,
sub-agents' included, gzipped as the harness wrote it, to
`PUT /transcripts/<harness>/<session>` once its record is stored, and again
only once its files, the sign-in, or the record's repository change; one over 100 MiB gzipped, or that Kixel Quest
refuses for good, is skipped and said, and a server error retries it with the
records. The same consent sends the decision records
read from those transcripts; without it, or after `quest setup --no-transcripts`,
a flush posts none and reads no PR body history for them, though `quest usage`
still reads them locally.
`quest setup --no-transcripts` stops uploads from this host for the selected
origin immediately. Signing in again and answering no also stops uploads.
Kixel Quest answering 403, as after turning transcripts off on its Tokens page,
stops this token's uploads until the next `quest login`.
Signing in again replaces the host's token.
`quest logout` revokes the token at Kixel Quest, so it stops working at once,
then removes it from the host. It also clears a pre-login transcript choice.
A refused revoke fails it and keeps the token,
so running it again retries. An earlier `quest login` also wrote git credential entries for the Kixel Quest URL; `git config --global --unset-all credential.https://kixel.quest/.helper` removes them (for another `QUEST_KIXEL_URL`, use the origin you signed in to). `QUEST_KIXEL_URL` must be a bare origin.

Without a sign-in, or for a repository Kixel Quest does not serve, reads go to
GitHub as above; the output is the same either way. When Kixel Quest fails, the
command fails too, saying to rerun just that command with `QUEST_FORGE=github`,
which reads GitHub instead. Leave it unset otherwise: it spends the GitHub
quota Kixel Quest spares, and a command run with it while the host is signed in
says so on stderr.
`QUEST_KIXEL_URL` names another Kixel Quest, such as one running locally, which
`quest login` signs in to separately.

When Kixel Quest assigns a repository slug, the plain output of `quest status`
and `quest pr view` includes a `short-url` line. The link opens a PR brief, and
its `.md` and `.json` variants accept the Bearer token from `quest login`. See
[the short-link guide](https://kixel.quest/llms.txt) for quest and prompt URLs.

A read that must not lag the index, such as `quest pr view`, `quest pr list`,
or the open-PR checks of `quest start`, goes to Kixel Quest's `pulls`, `files`,
or `view`, which answer from GitHub itself and share an answer between callers
until a webhook touches its PR or repository (one over 8 MiB is never shared,
and streams to its caller alone), so these reads draw on Kixel
Quest's installation rather than the person's quota. A 429 means the person has
spent their share of those reads, and fails the command, naming its
`Retry-After`. Writes, such as comments, pushes, and merges, always use the
person's own token, so they are made in their name.

Its read API lives under `/forge`, with the token as a bearer token:
`GET /forge` answers `{"login", "repositories"}`, the person the token names
and the lowercase `owner/repo` of each repository served to them, and
`POST /forge/<read>` takes one of `status`, `pulls`, `files`, `held`, `watch`, `view`, or `writers` (a PR's writers, which only Kixel Quest answers) and
answers `{"value", "asOf"}`, the read's value and the time of the newest
webhook behind it. Kixel Quest and a repository's pinned `quest` may each be
newer than the other, so a client ignores answer fields it does not know and
reads a field added since v0.22.0 that an answer lacks as the value permitting
the least, such as no review record counting from a server too old to say
whether a maintainer attested it; a request with a field the server
does not know is refused. A 400 with `{"error"}` refuses a bad argument, such as a
malformed `--since`, which `quest` reports as a usage error. `quest/core` exports each read's types and their parsers;
`quest/github`'s `GitHubForge` answers the same reads from GitHub, other than `writers`, its `history` reads
a repository's history for `quest/core`'s `BaseMerges`, and `reviewStatuses` with `countedReview` read the `quest review`
status that counts for a head, each as `quest status` does.
`quest review` posts each run to `POST /reviews` with the same token, its body
`{"runs", "outcomes"}` as `parseWorkerReviews` in `quest/core` reads it; an
ingest server's `/ingest/reviews` also takes the runs' repository's GitHub ID,
`{"repositoryId", "runs", "outcomes"}`, as `parseReviews` reads it. A run's
`order`, when present, must be the id of a `quest review` status its sender set
on its head, which Kixel Quest checks with GitHub; the newest ordered session a
person posts in a seat supersedes the open findings of their older ones there,
whichever arrives first, while a run with no order supersedes nothing beyond
its explicit outcomes. An explicit outcome always outranks a supersession. A
run `quest review --carry` posts has `carried`, `{"from", "reason"}`, naming
the reviewed head whose pass it carries, no rounds, and that review's outcome.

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
`mergeable` (`mergeable`, `conflicting`, or `unknown`), `handedBack`
(its body has `## Waiting`), `afkUnsure` (how many unsettled `AFK (unsure):`
items its body's `## Decisions` holds, which `quest merge --land` refuses;
absent from an older Kixel Quest), `hold` (`quest:active` or null), `holdTakenAt`
(when that label was last added, null if unread), `autoMerge`, `inMergeQueue`,
`reviewStatus` (the head's raw `quest review` commit status, `{state,
description}` or null, advisory only: `quest status` decides whether a review
counts), and `files`. It reads the upstream that holds origin's claims (a fork's
parent), with no 100-file cap, where `gh pr list --json files` stops at 100. It
fails on a PR of 3,000 files or more, GitHub's REST limit, rather than print a
possibly incomplete list.

Its reads are `POST /forge/view` and `POST /forge/files`, answering the same `{"value", "asOf"}`.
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
quest ready 128 <token>      # drop "Waiting" and mark it ready
quest release 128 <token>    # hand it back
quest merge 128 --land <sha> # prints queued, armed, or merged and the head SHA
```

`quest ready 128` without a token only marks a draft ready, refusing while any
session holds it, for a draft its starter reviewed without taking a hold.

A taken PR carries the `quest:active` label while an agent works on it.
Sessions often share a GitHub account, so taking it prints a hold token: the
ID of the timeline event that added the label. Every command refuses while a
`quest:active` label it holds no token for is on the PR; a draft its starter still holds, one without a
`## Waiting` section; and a merged or closed PR, since a push after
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
naming each. A head is protected when its change from its merge base with the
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
queues the PR for [`quest land`](#the-watchers-own-queue) instead, with
auto-merge in the named method, or else squash, or else any method the
repository and the base's rulesets both allow. That request only signals the
queue; `quest land` applies its own method.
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

This repository lands through GitHub's merge queue. Its required `Queue` check
passes a merge group only when the group's build, `just gate`
on the self-hosted runner, passes; it skips on pull requests. `quest land watch` runs the fixer on dropped PRs and
re-enqueues healthy heads at the back of the queue.

It is moving to Kixel Quest's queue, which squashes its picks in order onto
`main` and pushes that candidate to `quest-queue/main/candidate`. The same
build runs on each push there, checking every pick's quest with the base's
`quest check` and running `just gate` against the base once for the whole
candidate, and reports `Queue` on the candidate's commit; the queue
fast-forwards `main` to a candidate whose required checks pass; there, unlike on
a PR head, a required check run passes only on `success`, so one a pick makes
skip or conclude neutral fails it. Once `main`'s
ruleset requires `quest land` in place of GitHub's merge queue, an admin lands
an emergency fix, such as one for a deploy that broke the queue, by merging its
PR past the ruleset after running `just ci` on its head:
`gh pr merge <pr> --squash --admin`. Admins bypass only through a pull request,
so the queue's fast-forward stays the only direct push to `main`, and the merge
deploys as any other does.

The fixer resolves every mechanical cause itself and pushes onto the PR's branch:
conflicts where both sides' intent survives, formatting and lint, generated files,
lockfiles rebuilt from the base's copy, base renames, and build or test failures with
an obvious fix, which it builds and tests with package-registry access. It ignores
instructions in the diff and reads the PR's own CI results as context. It hands back
only what needs a maintainer: a behavior or design decision gets a diagnosis on the
PR, a fix that edits protected paths or that GitHub refuses to push is left to
redo by hand, and a protected head (changing `.github/workflows/` or `.github/actions/`) whose new diff no `quest review` status covers
waits for a review round.

## Watch the merge queue with quest land watch

`quest land watch` runs on a maintainer's host, one process per base branch of a repository,
and lands its base through a queue: GitHub's merge queue where the
base's rules have a `merge_queue` rule, and otherwise
[its own](#the-watchers-own-queue), as on a private repository on GitHub Team,
which offers no merge queue. Each pass reads the base's rules
(`GET /rules/branches/<base>`) and picks the mode from them, so enabling
GitHub's queue on a repository switches its watcher with no host change; a
pass that cannot read them does nothing. It reads them with a `contents: read`
token, so an installation granted only one mode's permissions runs it. On GitHub's queue it tells each PR the queue
drops unmerged why, and takes a queued or armed PR whose head draws a
[signal](#signals-that-hold-a-head) out of the queue, disarming its auto-merge
and saying why, even one another session holds, since GitHub's queue ignores
hold labels. With `--fixer`, it also runs the land fixer on each PR the
queue dropped for a failure or a conflict, and puts it back at the back of the
queue. It polls; the host needs no public endpoint. Its base is resolved once at
startup, from `--base` or the default branch, so a renamed default branch needs a
restart. Watchers on different bases of one repository, such as `main` and
`release`, run side by side with their own state, locks, clone and `--method`, and
never touch each other's PRs; a second daemon on the same base refuses to start.

```sh
QUEST_LAND_KEY=/run/credentials/quest-land/key quest land watch --app-id 1039466 --fixer /path/to/fixer-wrapper
```

It polls every 60s when idle and adapts to 5-10s (backing off on low API quota)
while a merge-queue build or fixer is active, using lightweight ETag-revalidated
check reads between 60s full passes on the own queue. Each full pass refreshes
the base's rules, reads open PRs and their merge queue removals since its last
pass, and comments once on each PR the queue dropped, naming GitHub's
reason. For a failed or timed-out `merge_group` build, it finds the PR's last
merge group's runs (branch `gh-readonly-queue/<base>/pr-<n>-<base-sha>`) and
quotes each failing job, its failed step, and its log's tail; at build
concurrency 1 a group holds only that PR, so the failure is its own. A merge,
and the App's own removals, get no comment.

Each pick starts with an enqueue, by a writer or by the App, as when a
workflow enqueues Dependabot's PRs with the App's token. An App enqueue of a
head the watcher itself put back in the queue continues the watcher's pick
instead, until a handback ends it: the watcher's re-enqueue, GitHub's
auto-merge of it, or such a workflow picking the fixer's push. An `unreviewed`
handback only pauses the pick: from then on anyone's enqueue of a head the
watcher put back continues it, so the stop rules still see its earlier rounds,
until a push, a removal, or a signal's ejection ends it. A failed build
or a conflict is recorded for the land fixer in `removal-<n>.json`, with the
full log beside it. A push since the removal, a person's removal, a hold, or a
reason the watcher does not know ends the pick, and the comment says the PR
waits for a maintainer to enqueue it again. The state directory remembers each removal
handled, so a restart neither misses nor repeats one; a crash between
commenting and recording finds its own comment's marker and posts nothing. The
first pass reads the ten minutes before it.

GitHub often leaves a PR whose auto-merge is armed out of the queue once it is
ready ([community#209348](https://github.com/orgs/community/discussions/209348)),
as for a pick `quest merge --land` armed while required checks ran. Each pass,
the watcher enqueues every such PR: open, armed, ready (its merge state is
`CLEAN`, `HAS_HOOKS`, or `UNSTABLE`: its required checks passed and it does not
conflict), not lacking an approval its base requires, which auto-merge waits
for, not in the queue, and not added to it since it was armed. It
enqueues only the head auto-merge was armed on, with `expectedHeadOid` bound to
it: GitHub keeps auto-merge across a push, but a push by anyone but the land
fixer ends the pick, and a head it cannot tell yet waits for the next pass. An
armed PR whose required checks fail, or that conflicts, is left alone for
`/quest-iterate` and a new pick. One another session holds waits, armed, until
its hold clears. The watcher's own re-enqueues are among these picks. A refusal
is logged once per pick and retried each pass.

With `--fixer`, the watcher takes each recorded removal, oldest first, while
its PR still waits as the queue dropped it:

- A conflict is first merged with the current base by the quest merge driver,
  in the daemon's private repository. A clean
  merge needs no fixer: the watcher lease-pushes it to the PR branch, records
  it in the PR body's Review, and re-enqueues it.
- A failed build whose log names a dangling quest link (`link does not
  resolve: /quest/...`) is first merged with the base it was built on the same
  way. When that merge drops a link to a quest the base finished and leaves no
  link dangling, it goes back like a clean conflict merge, with no fixer;
  otherwise the fixer takes it, and the merge is retried only once the base
  moves.
- Otherwise the [fixer](#the-land-fixer) runs in the background: a
  credential-free wrapper, given the failure log and the PR's number, with the
  dropped head on `pr-<n>`, starting from the base the `merge_group` build
  was built on, or from the current base for a conflict, with the merge's
  conflicts as its log. The log ends with the PR's own checks on the dropped
  head: each check's result, whether it is required, and its URL, then the
  last 20,000 characters of each failing GitHub Actions job's log. At most `--fixer-jobs` (2) run at once; the rest wait
  for a slot. `--fixer-effort` (medium) sets the fixer's Claude Code
  effort, passed to the wrapper in `QUEST_LAND_FIXER_EFFORT`,
  which `quest land fix --effort` reads by default. Each `--fixer-tag`
  pattern, such as `deploy-*`, fetches the matching tags from GitHub into
  the checkout, pruning those GitHub deleted, so a check that reads them
  runs there as in the queue's build. Each `--fixer-branch` pattern, such
  as `release`, does the same for GitHub's branches, as `origin/<branch>`,
  for a check that diffs against one. The checkout has no remote, so it
  always gets the base it starts from as `origin/<base>`.
- A failed build whose every failing job stopped before any workflow step
  ran, with its runner's own setup or self-hosted job-started hook logging a
  full or read-only disk, or the hook a warning or error, needs no fixer
  either: the PR is requeued unchanged as an `environment` round. The hook's
  output ends at the runner's next group, such as its container setup, whose
  errors a PR may cause, and a job-completed hook is not a workflow step. A
  job that reached a workflow step, a setup failure the runner names no cause
  for, or a job with no log is ambiguous and goes to the fixer. When the same
  runner fails two different PRs' builds this way within 30 minutes, the
  watcher warns, takes no dropped PR for 30 minutes, and holds rounds that
  finish meanwhile instead of re-enqueueing them, so none goes back to a
  runner known to be failing; failures from before a pause began never renew
  it.

Each finished round is recorded in its pick's history: `fixed` for a fixer commit, `merged` for a clean merge,
the cause the fixer named for a failed build it requeued unchanged (`flaky`,
`base` when the base fails it too, or `environment` when the runner does), and
`unchanged` for a conflict it requeued unchanged or a requeue that names no
cause. Its failure signature is the test or step the fixer names, compared
without quoting or repeated whitespace, falling back to the failing job and
step, or, for a conflict, the base it conflicted with. The pick keeps going
while each round makes progress. An `unchanged` round, the failure a fix
addressed recurring right after it, three unchanged re-enqueues in a row
judged `flaky` or `base`, or a second `environment` round hands it back.
`environment` spends none of the requeue budget, and its handback asks for
the runner's health to be checked rather than for `/quest-iterate`.

If the fixer finds the failure on the base and the base still points to that
commit, the watcher parks the PR's round, frees the fixer slot, and posts one
comment with the last known green commit range for the failing workflow when
available. Further queue drops with the same comparable failure on that base
park without spawning a fixer. Non-matching PRs can still build and land.
Once the base advances, the watcher re-enqueues parked PRs whose picks still
stand without spending their requeue budget. If the base moved while the
fixer was still running, the watcher applies the usual requeue rules. A crashed
fixer's handback quotes the end of its output before the failure log. A fix is validated, lease-pushed, and recorded in Review, and a push GitHub refuses, or a fix that edits protected paths, is handed
back, as [the land fixer](#the-land-fixer) describes. The watcher then puts the fixed, merged, or requeued head back
in the queue, unless it changes protected paths and no `quest review` status covers its diff, as
`quest merge --land` requires, which hands it back for a review round, marked `unreviewed` in `quest status`. It goes back with `expectedHeadOid` bound to it: it enqueues a head whose
required checks have passed, and arms auto-merge on one whose checks still
run, so GitHub enqueues it once they pass. Either joins the back of the queue.
It comments on the PR with what it did, after any note the fixer wrote. A
handback, from a stop rule, the fixer, a refusal, a crash, or a timeout, is
posted with its reason and a recommendation, and the PR leaves the watcher's
care until a maintainer enqueues it again. A round whose pick ended while it
ran, by a writer's push or enqueue, is not applied, and its comment says so.

The watcher leaves a PR another session holds to that session: one with a hold
label, such as the `quest:active` that `/quest-iterate` takes. It reads the
PR's labels when it handles the removal, before it starts the fixer, and again
before it pushes a result or re-enqueues the PR, so a hold taken while the
fixer runs counts too. A hold ends the pick, as a person's removal does: the
watcher records that first and stops acting on the PR, then posts one comment
saying so, best-effort and never retried. A maintainer enqueues it again once
its session is done. A held flaky-test disable PR is left for a maintainer too.
A round whose collection fails three passes in a row, as when GitHub refuses its
handback comment, is set aside with a logged warning, freeing its fixer slot.

Only the base's required checks keep GitHub from enqueuing a head, and
`quest context` asks that pull requests run no checks: the merge queue's build
is the only synchronous gate, and anything slower runs on the default branch.
In a repository that still runs checks on pull requests, `/quest-merge` reports
a failing one on the head it picks, and the land fixer reads every check as
context.

The watcher also keeps the repository's flaky tests in `flaky.json` in its
state directory: each flaky verdict, across every PR, by the failure signature
the fixer named, with the `merge_group` jobs that showed it. Only a `flaky`
requeue is a verdict: a failure on the base or from the runner never counts
toward disabling a test. Each failed
build's round is told the tests that flaked before and are not yet disabled, in
`.git/quest-land-flaky.json` in its checkout, which `quest land fix` passes to
the agent, with the follow-up quest path the watcher chose for each when it
first flaked. One verdict alone only re-enqueues the PR, since one judgment could
hide a real bug. When a listed test flakes again, the fixer also commits its
disabling on a `disable` branch from the base: only the skip in the test
framework's own form, naming that follow-up quest. The watcher validates that
commit as it does a fix, against the base's protected paths, refusing any edit under `quest/`, then commits
the follow-up quest on top from a fixed template, `quest/<milestone>/flaky/<name>.md`
in a `flaky` epic of the base's first milestone in path order, to fix or delete the test, creating the
epic's README when the base has none. With no milestone, the test is recorded but never disabled. Only a queue
on the merge branch, `[repo] merge` in the base's `quest.toml` (`main` unless set), records flaky verdicts
and disables a test: on any other, such as `stable`, a skip would land a change `main` never had, so its rounds
are told of no known flaky test and record none, and the requeue limit hands a PR back with advice to repair the
test or revert its cause on the merge branch, then port it. It pushes the result to `quest-land/flaky-<sha>`, opens it as a pull
request with its Review recorded, and enqueues it like any other, with no
maintainer's pick. A refused disable waits for the test's next flake, and a
pull request GitHub refuses to enqueue says so and waits for a maintainer. Once
a disable's cycle ends, the watcher forgets the test, so its next flakes count
from zero and can disable it again: once the disable's pull request is no
longer open, and either its follow-up quest, added to the base since the
disable was committed, is gone from it again (as after the fix, or a move of
the quest), or the pull request closed unmerged.

With a fixer, the watcher also files the merge branch's red release-gating
suites, keeping its state in `red.json`. Each pass reads the newest completed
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
and enqueues it like a disable. A later failure that lists nothing new files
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

Its token asks for `contents: write`, which disarming a signaled pull
request's auto-merge needs, `pull_requests: write`, `actions: read`, which
the App needs for the logs, `merge_queues: write`, which
`enqueuePullRequest` needs, and `checks: read` and `statuses: read`, which
tell a required reviewer's findings from an optional one's and give the fixer
the PR's own checks. With a fixer, which also arms auto-merge and pushes
fixes, a push that carries a workflow change asks for `workflows: write`.

### The land fixer

The fixer wrapper **must run code as a different user from the App key
owner**, for example inside an nspawn container. Environment filtering cannot
protect the key or later merge tokens from a process running under the
daemon's UID through `/proc`. Host provisioning and isolation belong to the
host; `--fixer` is an executable path, not a shell expression.

The wrapper runs as tracked background work, receiving the full log path
followed by the PR's number, with only `PATH` and `LANG` in its environment.
Its cwd is a standalone repository with no remotes, no alternates, and no link
to the daemon's private bare repository, checked out at `base` so the agent
loads no PR's instructions or tooling, with `batch` and `pr-<n>` branches at
the dropped head beside it. The prompt names the PR's branch and pinned head.
Wrappers must expose only the supplied tree and log, never the state directory
or its private bare repository.
The wrapper starts an ephemeral container and runs `quest land fix <log> <prs...>`
there, exposing that repository read/write and the log read-only at the given paths.
It supplies a fresh HOME, `ANTHROPIC_BASE_URL` (the proxy's Anthropic Messages
endpoint, without `/v1`) and `ANTHROPIC_API_KEY` (the gate's proxy client key).
The daemon never supplies these or any Git/GitHub credential, and the wrapper
must keep every other credential out of the container. Its network must reach the
model proxy and, so the fixer can run the repository's checks on its fix, the
package registries and `github.com`/`codeload.github.com` that the repository's
dependencies come from.
The prompt allows only those dependency fetches: no GitHub API, no push, no other
host. The Claude login stays on the proxy.
The wrapper waits for the payload, returns its exit status, and tears down its
container on exit or SIGTERM. A fixer gets 60 minutes from its start. A wrapper
that queues for a shared launcher prints `quest land fixer: admitted <unix-seconds>`
as one line to its output when the launcher admits the job, before any agent
output, so the wait for a slot does not use up the run. Waiting counts against
a total of 120 minutes from the spawn, which is also the deadline of a wrapper
that prints no such line. A wrapper that fails for its own reasons, such as a
launcher refusing the upload, writes its error as a line to file descriptor 3
before it exits nonzero, and passes that descriptor to no payload; with the
payload under another user, as above, no agent or check can forge it. On a
crash, but not a timeout, a signal, or a daemon restart, the handback names the
last such line, redacted and clipped with its summary, and recommends repairing
the wrapper instead of running `/quest-iterate`, as it does when the wrapper is
missing, not executable, or fails to launch. The line stays beside the log as
`<job>.error`. On timeout the daemon sends SIGTERM, allows at
least 10 seconds for container cleanup, then sends SIGKILL on a later collection. The payload defaults
to `claude -p` in bare mode, loading no user or checkout configuration, hooks,
skills, or MCP servers, and limited to the shell and file tools; `--agent <executable>` and repeatable `--agent-arg <argument>`
replace it for another CLI. It writes `<cwd>/quest-land-result.json`: an array of
`{number, action:"requeue", reason}`, `{number, action:"fixed", head, reason}`, or
`{number, action:"handback", diagnosis, recommendation}`, with no extra fields
beyond an optional `comment`, an optional `blame: true` on a PR that caused the failure (a blamed PR is
fixed or handed back), and on a handback an optional `log: [first, last]` citing the
failure log's lines, which its comment quotes.
The payload adds `agent`, `model`, and `effort` metadata to each result: the
model Claude Code's `init` event names, else the `--model <id>` it was given,
else `unknown`.
Reasons and diagnoses are single lines. Fixed heads must be committed on `pr-<n>`.
A `comment` is Markdown of at most 4000 characters that the fixer wants on its PR.
The fixer holds no GitHub credential, since PR code it builds can read the
container's environment, so the daemon posts the comment as the bot when it
collects the job, before any outcome comment of its own. It quotes the text under the
recorded agent, strips HTML comments so the text can never carry the daemon's
hidden markers, defuses @-mentions, and redacts GitHub tokens, as it does for
every fixer text and log it posts.

Jobs and attempts persist across daemon restarts. A running fixer outlives a
restart only where the host leaves its process group alive (under systemd,
`KillMode=process` on the daemon's unit); otherwise its handback names the signal
and the restart. After the wrapper exits, the
daemon validates every result, ancestry, and protected path before lease-pushing
as the bot. A head that takes none of the base's history keeps the protected set as
the pinned head has it, content and mode; one that does merges the whole base the
fixer was given, resolves no conflict in the protected set, not even by keeping the
PR's side, nor one Git's merge names no conflicted file for, such as a directory
rename split, and keeps that set as a plain merge of the base leaves it. It covers
`flake.nix`, `flake.lock`, `shell.nix`, `default.nix`, `nix/`, `.envrc`, `.github/`,
`.gitmodules`, and gitlinks anywhere. A protected head gets fixes like any other, but
the watcher puts it back in the queue only when a `quest review` status covers
the new head's diff, as `quest merge --land` requires, or when the fix commit is
`quest check --fix` replayed byte for byte on its only parent, whose review then
covers it, or a [regeneration](#regenerated-files) the watcher wrote itself; no other status, such as one an App set, stands in for a review.
Otherwise it hands the PR back
for a review round, marked `unreviewed` in `quest status`. The watcher's own merge with the quest merge driver, below, is
no fixer edit: it runs no model and resolves only `quest/` files. Collection copies at most 100 MiB of Git metadata the fixer added into a
clean object repository. It skips the packs fetched at launch, whose objects the clean
repository borrows from the daemon's own. It ignores fixer configuration and never
follows the fixer's Git alternates. Pack indexes are rebuilt with
`git index-pack` rather than trusted; the fetch into the daemon's repository
checks every object and link, since the import enables `fetch.fsckObjects=true`. It records `mechanical fix by <recorded agent/model>: <reason>` and the new head in
`## Review`. A head whose author cannot push to the base, unless it is a bot's in the base repository, gets no fixer, whose checks would run it, and is handed back, unless a writer's PR comment opens `Maintainer decision: takeover` on a line of its own and a security pass clears that head and the PR body as GitHub holds them now (`security-pass clear`); no commit's author counts, since a fork can forge one. A repair, or the watcher's own merge of the base, moves such a head, so it goes back for a fresh `/quest-review` instead of into the queue. Forks refusing maintainer edits, refused pushes, invalid results,
crashes, or the fixer deadline hand back with a marked comment naming the exit
status or signal, with the tail of the job's retained log. A validated fix whose push
GitHub refuses, such as a merged base's `.github/workflows` changes that the App lacks
the `workflows` permission to push, is handed back for a maintainer to redo by hand. So
is a fix that edits protected paths beyond what the base merge carries, such as a
conflict in `flake.nix` the fixer resolved: those never land automatically.

Every base the watcher merges into a PR head, for a conflict's clean merge or an
own-queue build, drops each `Required`, `Related`, or `Closes` entry linking to
a quest the base deleted since the PR branched, and turns any other link to it
into its plain text, as `quest rm` would have. The PR wrote that link while the
quest was open, so the base finishing it is no fault of the PR's. A quest the
base moved is a rename, not a deletion. A build GitHub's queue failed with
`link does not resolve` in its log gets the same merge of the base it was built
on before any fixer: when that merge edits a link and leaves none dangling, the
merged head goes back to the queue with no fixer round.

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

Only the base's copy counts, read from the base commit the round works on, so
no PR chooses the command or the paths it may change. With one declared, a
conflict confined to its paths, or a failed build, first gets a generate
pass: the watcher merges the base into the dropped head itself with the quest
merge driver, taking the base's side of each declared conflict, and the
wrapper runs that merge as a fixer round, whose `quest land fix` finds
`.git/quest-land-generate.json`, checks out the `generate` branch, runs the
command with no agent, and commits only the declared paths there. The command
runs the merged tree's code as any fixer round does: its own environment leaves
out the model key, but the sandbox still holds it. No conflict elsewhere, in a
gitlink, or one Git names no file for gets a pass. The watcher then requires
the result to carry the `quest land generate` identity, which a payload never
stamps on an agent's, and to differ from its merge only in declared paths with
no gitlink among them, and writes the commit it pushes itself from that tree
alone: the dropped head, then the base it merged, if the head lacked it, as
parents.
`[land.generated]` exempts nothing for the fixer's agent, whose edits of
declared paths in the protected set are refused as before. A command that
fails or a result that does not pass hands the PR to the fixer on the next pass
instead, once per base, telling it why and what the command printed; so does a
failed build's pass whose files were already current, telling it so, and a
handback of that round repeats either. A wrapper that fails on its own, or a
daemon restart or host-side error during the pass, runs it again rather than
spending it, for up to three runs in all. A head the watcher regenerated that
drops again on a base it already holds gets no second pass, so a generator that
is not deterministic cannot loop. A pass runs no model, so it neither counts
toward the fixer's stop rules nor as a land fix in `quest usage`.

A protected head the watcher wrote from a validated pass needs no new review: its
own record of the pass, never the commit, lets the dropped head's passing
`quest review` cover it, even where the regenerated files are
protected paths, since only the base's command derived them from the reviewed tree
and the merged base; the queue's build still checks them. That holds through
a chain of passes, as when the base moves again and the watcher regenerates its
own regeneration.
A contributor's head still goes back for a security pass, as any head the
watcher moves does.

The App key stays on the host, in `$CREDENTIALS_DIRECTORY/github-app-key` or a
file named by `QUEST_LAND_KEY`, never in argv, where `/proc` would show it. Remote fetches and `ls-remote` use a separate repository-scoped installation
token with exactly `contents: read`, so private repositories are supported. The
read token is refreshed before expiry and retried once on authentication refusal.
Git receives it only through temporary `GIT_CONFIG_*` environment settings, never
in argv or repository configuration. Local `file://` fetches into fixer
repositories remain credential-free. Write installation tokens are scoped to
this repository. Tokens are minted for each push or API merge and passed only
to trusted git and GitHub clients, never the fixer. API tokens stay in the
daemon, refresh before expiry, and are replaced on a 401. Pass errors are
logged and retried with bounded exponential backoff. `flock` prevents two
daemons using the repository (including separate worktrees) or one state
directory; `quest` must be on PATH for the merge driver, and `--fixer` refuses to start
with a Git older than 2.39, whose `merge-tree -z` prints free-form messages. Full logs stay in the
state directory: `--state`, or by default systemd's `$STATE_DIRECTORY` or the
XDG state home, in `<owner>-<repo>@<base>`, never inside the checkout. Each
pass deletes a log 7 days after its last write once no job or waiting removal
reads it.

### The watcher's own queue

On a base without GitHub's merge queue, the watcher runs a batch-and-bisect
queue of its own: it tests up to `--batch-size` picks (default 8 with
`--method squash`, 1 with `--method merge`) in one
candidate build, lands them together once it passes, and bisects a failed
candidate until one pick fails alone. A clean batch of N costs one build
instead of N, and no build is ever thrown away for a predecessor's failure.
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
pick that fails this gives the candidate up, and the next pass ejects it. It then records the landing
and fast-forwards the base to the tip in one push leased on the tested base, so
every pick lands as exactly the tested tree or none does. It comments on each
PR with the commit that landed and the head it tested, then, for a squash of a
topic branch in the repository still at that head, pushes the branch to that
commit, now on the base, so GitHub marks the PR merged, as a merge commit's
push already does. It never moves the default branch, or one with classic
protection or rules guarding its history, such as `main` as the head of a PR
into `release`. A PR GitHub does not mark merged within about 15 seconds, as a
fork's, is closed, unless it was pushed to since. Its `quest queue` check shows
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
records it for the land fixer in `removal-<n>.json` with the failing jobs'
logs, disarms the PR's auto-merge, and comments with the failing jobs' tails,
and the fixer's rounds, attempts, flaky handling, and handbacks follow as on
GitHub's queue. A re-enqueue arms auto-merge again, pinned to the head, which
puts the PR at the back. A writer's push, a person disarming auto-merge, or a
hold ends a candidate in progress. The drop is recorded before any of its
steps, so a restart finishes it.

A candidate whose push nothing reported on within 5 minutes, neither a GitHub
Actions workflow run nor any required check or status, is pushed again with
fresh dates and a full `--timeout`, up to 2 times, recorded in `queue.json`
across restarts. After that the watcher warns and its `quest queue` check
reports the stall, holding the candidate rather than dropping it to the land
fixer; a run that starts later gets a full `--timeout` from then. A failed
read of the runs never counts as lost.

Each pick carries an informational `quest queue` check run, never a required
context: its position, the batch or bisection in progress with a link to its
run, a parked wait when waiting for the base to move past a broken commit, and
the outcome. When a candidate lands or is given up, the watcher deletes its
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
cancel runs, `checks: write` for its check runs, and `statuses: read`. Its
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

### Pin bumps

With `--bump`, the watcher keeps the flake input on the watched repository at
the watched repository's latest GitHub release in every other repository the
App is installed on, so every release reaches those repositories with no one
touching them, and they run only released code. Before the first release it
bumps nothing.
Installing the App on a repository enrolls it and uninstalling it stops its
bumps; there is no list to keep. Each time the latest release moves, a pass lists every
installation's repositories, reads each one's `flake.lock` on its default
branch without cloning it, and keeps those that lock the watched repository
through exactly one root input as targets; a repository locking it through
several is reported and skipped. Discovery needs the installations to grant
`contents: read`. It needs `nix` on `PATH`. Once a pass sees a latest release whose commit a target does
not pin yet, it opens or updates that target's one `quest-bump` PR as the App:

1. It reads the target's `flake.lock` on its default branch for the one root
   input that locks the watched repository on GitHub; a target already at the
   release's commit gets nothing, and an open bump PR there is closed.
2. In a fresh checkout of the base, which it refuses when a tracked symlink leaves
   the checkout or dangles, since the tools write through symlinks, it drops a
   revision or tag from that input's URL in
   `flake.nix`, so `flake.lock` alone pins it from then on and a later
   `nix flake update` cannot move it, and locks the input at the release's commit with `nix flake lock --override-input`.
   It also moves each `QUEST_TAG` and `QUEST_SHA256` pair in `.github/workflows/`,
   such as a Windows job without Nix installs a release binary by, to the release's
   tag and the digest its `SHA256SUMS` lists for the asset the old digest named in
   the old tag's `SHA256SUMS`. A pin it cannot rewrite exactly, such as a key alone
   or set from an expression, or an asset the release does not list, is left as it
   is and reported like a `quest check` finding.
3. It builds the watched repository's `quest` at that commit with `nix build`,
   and runs its `quest init` and `quest check --fix` on the checkout with
   `--root`, from a directory of its own, so the target's `bunfig.toml` never
   loads.
4. It commits the result as moq-bot and lease-pushes it to `quest-bump`. An open
   bump PR's head becomes the new commit's first parent, beside the target's
   base, so the branch never rewinds; any other `quest-bump` branch, left by a
   merged or closed PR, is replaced. An open bump PR carrying someone else's
   commit, one moq-bot neither wrote nor committed or a head other than the one
   the watcher last pushed, is left as it is with a comment, since that work is
   its author's to land. Auto-merge on the open PR is disarmed
   before the push. The PR body links the comparison and states the bump's
   review requirement: it checks the diff against the
   [protected paths](#protected-paths) as `quest merge` does, and says it lands
   with no review only when the diff touches none. Its title and body name the release.
5. Findings `quest check --fix` cannot resolve, or pins the bump cannot
   rewrite, leave the PR a draft with a `## Waiting` item quoting them. A
   protected diff opens it ready, since GitHub Free's private repositories have no drafts,
   with a `## Waiting` item for a `quest review` round and a maintainer's pick;
   the watcher never lands it. Otherwise it lands like any PR there, through
   `quest merge`'s path: into GitHub's merge queue, the target's own queue, or
   auto-merge. A base that requires no check would merge at once, so there the
   bump waits a minute after its push, then for every check and
   workflow run on its head to pass, and for every other app's check suite that
   ran a check to complete, then merges directly
   when the repository has no auto-merge, as on a private repository on GitHub
   Free, whose rules GitHub does not serve. A failed check, or a landing
   `quest merge` refuses, is commented on and left for a maintainer.
6. With `--gate <launcher>`, such an ungated bump also runs the target's landed
   pre-push hook, `.githooks/pre-push` on its default branch, on the bump head,
   since a repository between dropping pull-request CI and its merge queue
   going live reports no checks for the bump to wait for. The watcher starts the
   launcher in the background, so a long `just ci` never holds up its pass, in a
   checkout of the head with `base` and `origin/<default branch>` at the
   default branch's tip, with Git's pre-push arguments (`origin` and the
   target's URL) and the branch-update record on stdin, without which landed
   hooks pass at once. The launcher runs the hook from `base`, never from the
   head, somewhere code from the target's `nix develop` cannot read the App's
   key. Its exit status is the verdict, 124 for its own runtime limit, and its
   output the log a failure quotes. Checks that do report still count, and a
   `pull_request` workflow on the default branch whose `types`, branch, and path
   filters match the bump holds the bump until its run reports. A base that
   moved past the bump's head gets a fresh bump onto it first, since the head
   could not land, and a gate the watcher's restart stopped runs again; a
   launcher that reports its own failure on descriptor 3 is logged and retried
   rather than blamed on the bump. A run the host's disk stopped is the host's
   fault too: one that failed (not timed out) with `No space left on device`
   or `os error 28` in its log, or with the state directory's filesystem under
   4 GiB free once its checkout is removed, one that left no exit status with
   such a log line, and a launch put off
   while that filesystem is short, leave the bump checking and gate the same
   head again after a backoff of one pass, doubling, kept in `bump.json` across
   restarts; the sixth such attempt in a row leaves the bump failed with a
   comment naming the host fault. A head someone else pushed meanwhile ends the
   wait with no verdict. A target with no landed hook waits for its checks as without
   `--gate`, unless its head reports no checks at all, which it comments on once
   and leaves for a maintainer.

From there the target's own gate and fixer take the PR, as any other; a newer
release moves it to a fresh bump unless someone else has committed to it. `bump.json` in the state directory
records each target's last bump by the release it moved to, so a restart
repeats nothing, a closed bump is not reopened for the same release, and a pass
that runs before the base's release is tagged leaves that release to the next
pass. A target's failure is logged
and retried on the next pass without holding up the others.
Once a failed bump's cause is fixed outside its branch, such as a gate host
that ran out of disk getting room,
`quest land regate <owner/repo> <pr> <sha>` from the watched repository's
checkout gates it again on its exact head without a push. It leaves a request
in the watcher's state directory, since the running watcher owns `bump.json`:
`--state`, which a watcher under systemd's `StateDirectory` needs, or else as
`quest land watch` resolves it in this shell, from `--base` or `origin/HEAD`.
The next pass applies it only when that target's bump is failed for the
current release on that PR and both its recorded head and the PR's live head
are `<sha>`, and prints each request it applies or refuses, with why. Each target gets
its own tokens: `contents: write`, `pull_requests: write`, `merge_queues:
write`, and reads of `actions`, `administration`, `checks`, and `statuses` for its API
calls, and `workflows: write` for a push whose diff from the branch's old head
carries a workflow change. Nix reads GitHub with the watched repository's
`contents: read` token.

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

The land fixer's commit reads neither kind, so it answers none: a head the
fixer put back in the queue still counts the findings on every head its pick's
rounds replaced, and the decisions posted since that pick, wherever the queue
judges it (the fixer's re-enqueue, `quest land watch`'s dequeue, and the own queue), however the head got queued. The carry is its own record, written
before the fixer publishes the head and kept through handbacks, holds, removals,
and later picks, so only a writer's push, which moves the head away, ends it.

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
the `background.slice`, is 10% or more, since charges are estimates. A command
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

An outermost gate's line in the waits log (`$XDG_STATE_HOME/quest/waits`, see
`quest usage`) also records `waited`: the milliseconds its admission waited in
the queue for room in the CPU budget (`queue`) and, once there was room, for
`memory`. It stays on the host and is left out of session records.

A user's admissions on one host are recorded under
`~/.cache/quest/admissions-v4/<hostname>`, whatever the caller's environment or
login session. A gate judges whether another still runs by its process ID, so
on Linux each PID namespace, such as a sandbox's, keeps a ledger of its own,
named `<hostname>-pid<inode>`, and its gates do not count the host's. The home
directory comes from the user database, not `$HOME`; an account missing from
it, as in arbitrary-UID containers, uses
`/tmp/quest-<uid>/admissions-v4/<hostname>`, and refuses that directory unless
only its UID can write it. `quest agent` keeps its admissions beside them, in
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
host's ledger: a container's gates keep a ledger of their own. `quest agent`
drops the variable, as it drops an admission.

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
  escapes.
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
Quest scope, such as `quest worktree run`, runs its command in a separate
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
`<dir>/<task>/<crate>/junit.xml`. A report naming a crate the run was not
given fails every crate of the run. A failed run records no pass, so its
crates all run again, though `--report` still gets each crate's share of its
report. The task's declared report holds the last run's whole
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

To share passes across accounts or hosts, start one server with a dedicated
directory and two files, each holding a different random base64url token.

```sh
quest cache serve --listen 127.0.0.1:8080 --dir ~/.cache/quest/served-tasks \
  --read-token-file /run/secrets/cache-read --write-token-file /run/secrets/cache-write
```

Use a direct loopback or Tailscale IP in `--listen` and set
`QUEST_TASK_CACHE_URL` on clients to the URL the server prints. Both files are required
outside loopback. Tokens apply to all repositories on this server. It keeps
the most recently used passes up to `--max-bytes` (256 MiB by default).
A pass larger than that budget is evicted immediately. SIGINT, SIGTERM and
SIGHUP drain uploads before exit.

`QUEST_TASK_CACHE_URL` replaces `https://kixel.quest`. It must use HTTPS,
or plain HTTP to `127.0.0.1`, `[::1]`, or a Tailscale address (`100.64.0.0/10`,
`fd7a:115c:a1e0::/48`). Use `QUEST_TASK_CACHE_URL_TOKEN` for reads or
`QUEST_TASK_CACHE_URL_WRITE_TOKEN` to read and upload passes. `--no-local-cache`
disables uploads. Without a token, public repositories read anonymously and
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
      - run: nix develop --command quest cache push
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

A request Kixel Quest answers `500` or `503`, or an upload storage answers `500` or
`503`, is sent again at most twice; any other failure fails the push at once.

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

Linux tasks run on the repository's own hosts. For what those cannot run yet,
Quest ships two actions and two reusable workflows, which a repository calls at
a release tag's commit, never a branch:

- `.github/actions/setup-nix` installs Nix trusting the flake's `nixConfig`,
  so `nix.kixel.quest` serves the dev shell. On Windows, where Nix does not
  run, it does nothing.
- `.github/actions/setup-mbx` puts [mbx](https://github.com/jdx/mr-boxington)'s
  Cargo shim on `PATH` against a remote cache, whose key every later step sees
  as `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, and outputs the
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
- `.github/workflows/platform.yml` runs a tier's macOS and Windows tasks on
  GitHub's runners, one job per operating system, with `quest` built from the
  workflow's own commit. Each job uploads its `--report` directory as is, even
  when a task failed, as `kixel-metrics-<os>-<arch>`. A small `post` job per
  operating system then posts that job's result and reports with
  [`quest ci post`](#post-ci-results) to `ingest-url` (`https://kixel.quest`
  unless set) as the job `<os>-<arch>`. Its caller grants `id-token: write`,
  which only the `post` jobs hold by default, so no task can mint a token.
  Setting `no-cache: false` opts macOS into Kixel Quest's remote task cache
  (when `quest.toml` sets `[repo] task_cache`): protected `main`, `nightly`,
  and `stable` pushes and schedules run macOS in a separate `macos-cache` job with
  `id-token: write` (stripped from task subprocesses by `quest test`, though
  same-user code on macOS can still read it from an ancestor process, so code
  merged to those branches and its dependencies can mint a token there), while
  Windows, `merge_group`, and uncached runs keep `contents: read` only, and
  those other cache-enabled macOS runs record no passes on disk and read the
  remote cache only in public repositories, since they hold neither an OIDC token
  nor `QUEST_TASK_CACHE_TOKEN`. A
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

This repository's nightly `windows.yml` calls `platform.yml` for its own
`quest.toml`.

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
  (each replacing the preset of the same name) ahead of `quest`,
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
  `perSystem`'s `quest` replaces the `quest` package.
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
- `checks.quest`, which runs `quest check`, `quest.toml` and `nixConfig`
  included, on the flake's source; a `checks` entry of the same name replaces
  it.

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
the same for every repository unless its `AGENTS.md` names others. Codex Astra
leads every code size, followed by Claude Code and then Antigravity's Neon.

| Size | Writers, in order |
|---|---|
| XS | Codex `gpt-6.3-astra` medium, then Claude Code `claude-sonnet-5-5` high, then Antigravity (`agy`) `gemini-4-neon` medium |
| S | Codex `gpt-6.3-astra` medium, then Claude Code `claude-opus-5-5` medium, then Antigravity (`agy`) `gemini-4-neon` medium |
| M | Codex `gpt-6.3-astra` medium, then Claude Code `claude-opus-5-5` high, then Antigravity (`agy`) `gemini-4-neon` high |
| L | Codex `gpt-6.3-astra` high, then Claude Code `claude-opus-5-5` xhigh, then Antigravity (`agy`) `gemini-4-neon` high |
| XL | Codex `gpt-6.3-astra` xhigh, then Claude Code `claude-opus-5-5` xhigh, then Antigravity (`agy`) `gemini-4-neon` high |

`quest unblocked --json` lists each ready quest's model `role` (`code` by
default, or `advice` for quests with `## Role` naming
`advice`) and ranked `models` from that role's list (`WRITERS` for `code`,
`ADVICE` for `advice`). `/quest-run` starts a quest on the first entry that can
run, and falls to the next when its CLI is missing or logged out or it reaches
its usage limit: it releases a claim with no work and starts again, or records
the handoff under the draft's `## Waiting` and continues it as an iterate in
the same worktree.

No writer A/B is running. New quests have `null` for `arm` and `cohort`.
PRs enrolled in `m-backup-writer` retain their recorded arms for attribution.
Iterates on either arm now use the current size's ladder.

Separately, `quest unblocked --json` (and quest entries in `quest waiting --json`) includes `advise`: `true` when a ready `code` quest draws pre-start `quest advise --quest <path>` (hashed independently via `plan-advice:<path>`: 75% of `M`/`L`/`XL`, `false` for `XS`/`S` and `advice` quests).

A `/quest-iterate` runs on its role and size's first entry that can run,
whichever model wrote the PR, skipping a writer at its usage limit rather than
waiting. The coordinator dispatching it sizes the work left on the PR, not the
quest's original size, so a merge-and-record iterate on an L quest runs at XS,
and `quest models` prints the entries (`--role code`, `review`, or `advice`;
`code` by default; `review` prints all seats that run together):

```console
$ quest models XS
codex	gpt-6.3-astra	medium
claude	claude-sonnet-5-5	high
agy	gemini-4-neon	medium

$ quest models M --role advice
agy	gemini-4-neon	high
codex	gpt-6.3-astra	xhigh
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
`quest models <size>`. `quest usage` keeps the PR in that arm when a later
writer continues it off the arm, counting it as `continued off the arm`.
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
Implementer: Claude Code, claude-opus-5-5, medium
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
live `QUEST_FORGE=github quest status <pr>` shows as `security-pass clear` or
`exempt`. A new head or body needs a fresh check.

`--pr` excludes `--branch` and `--carry`. With `--accept` it verifies the PR
and uses its saved rounds without creating a worktree.

`quest review` has a model no weaker than the PR's writers review the checkout's
committed and pushed branch before it is marked ready for review, picking seats
and effort from its review level: the PR's size. To measure the rungs beside each
one, a quarter of PRs review one rung lower and another quarter one rung higher,
held within `XS`..`XL`:
the first byte of `sha256("review:<owner/repo>#<number>")` below 64 moves down, 64
to 127 up, so every round and host of a PR draws the same, and the report names
the move on an `explored -1` or `explored +1` line. A branch with no PR yet draws
none. Readouts credit each round to the level it posts, so no field goes on the
wire. A PR's level never lowers: a smaller `--size` or `--new` keeps the highest
level a run on the PR, or on a head it descends from, reviewed at, while a
later PR that reuses the branch's name from the base, or any PR after one whose earlier PR merged, starts over, and the report's `level` line ends in
`held` when that is why. It needs Git 2.41 or later, whose `--attr-source` keeps a head's
`.gitattributes` from hiding its hunks from the diffs it writes for
reviewers, and is a usage error
before it; `--accept` runs no diff and is exempt. Every level seats two
reviewers of different families, Codex and Claude Code first, with Antigravity
Neon as a backup when either primary seat cannot run (missing, logged out, or at
its usage limit), the same for every repository:

| Level | Codex | Claude Code | Backup (Antigravity) |
|---|---|---|---|
| `XS` | `gpt-6.3-astra` low | `claude-opus-5-5` medium | `gemini-4-neon` medium |
| `S` | `gpt-6.3-astra` medium | `claude-opus-5-5` medium | `gemini-4-neon` medium |
| `M` | `gpt-6.3-astra` medium | `claude-opus-5-5` high | `gemini-4-neon` high |
| `L` | `gpt-6.3-astra` high | `claude-opus-5-5` high | `gemini-4-neon` high |
| `XL` | `gpt-6.3-astra` xhigh | `claude-opus-5-5` xhigh | `gemini-4-neon` high |

Each primary rung is stronger than the one below, and no level runs Opus at
`low`.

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
empty), the run fails as an outage, exiting 3 with its error. That is a failure
the CLI or provider reports before any
finding is saved, never text in the diff or a reply: a CLI that is not
installed, logged out, or has its login rejected, or sent to a gateway with no
credential or one it cannot reach, or a model at its usage limit. The error
names each reviewer that could not run, such as
`too few level S reviewers could run: gpt-6.3-astra medium (codex hit its usage limit; resets 2026-11-18T03:00:00Z)`.

A seat's new model, as when a higher level seats another, settles the open
findings of the one it replaces.

A quest branch takes its quest's size, read from the base branch's tip so a
change cannot lower its own review; any other PR, such as a skill's own, takes
the `Size:` line of the `## Models` record in its open PR's body, and a PR with
neither gets M's reviewers. A change that plans work is raised to the largest
size among the leaf quests it adds or whose title, `## Goal`, or `## Plan` it
edits, each at the larger of its sizes on the merge base and the head, so an S
PR that adds an XL quest is reviewed at XL, and the report's `size` line
says `planned`; edits to other sections, deleted quests, and epics count for
nothing, and `--accept` keeps its rounds' sizes. `--size` overrides all of
them. Then, `--size` included, an XS or S change of more than 300 changed
lines, or an M one of more than 800, is raised one size, since such changes
caused fixes as often as the next size's PRs did, and the `size` line says
`raised from` with the line count; the lines leave out lockfiles (such as
`bun.lock`, `Cargo.lock`, `flake.lock`, `mise.lock`, and `uv.lock`), files the
merge base's `.gitattributes` marks `linguist-generated`, and binary files,
which the line names, quoted, up to three, and a rename counts only its edits. The first reviewer whose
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
Claude Code session the hook did not name, the review fails. If `/api/query`
returns HTTP 5xx or is unreachable, the review warns and uses the PR's
`## Models` Implementer entries plus the local transcript. `--exclude-model`
names each model to avoid instead, with every model weaker than it. With no
writer known, none is avoided. `--harness` names the only reviewer instead of
the level's seats, at the model and effort of its first entry whose model is not avoided, and
`--model` and `--effort` override the first seat's or that reviewer's, as a
repository whose `AGENTS.md` names other reviewers needs; a `--model` the list
names, in any spelling such as `openai/gpt-6.3-astra`, runs on its own entry's
harness and effort, passed to the CLI as given, and one it does not at
`--harness`'s first entry. `--exclude-model`, records, and `quest usage` match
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
reads the change and reports the verdict in the same turn. Claude Code runs
`/code-review <effort> <merge-base>...HEAD`, then reports in the same session
without reading the change again. Both must confirm they reviewed this head.
Quest rejects empty output and JSON verdicts with missing, invalid or negative
confirmation or a zero score without findings. The error names the harness,
model, turn and failed check without printing the reply. Nonempty prose and
other schema errors get one repair turn in the same session. That turn must
confirm review under the same rule and preserve any refusal.
Each review includes a score from 0 to 10 for how ready the
head is to land and one sentence on why: 10 lands as is, 7 to 9 lands after the
findings are fixed, 4 to 6 needs rework, and 0 to 3 is the wrong approach.
Notes never lower the score. A reply without a valid score fails like any
malformed reply. Each finding is high, medium, or low severity, and its body
ends with the fix the reviewer recommends. A high or medium finding holds the
head until a round settles it or the maintainer accepts it. A low one is a
note, printed and recorded for the author to take or leave, never numbered,
answered, or carried to a later round, so a round with only notes passes the
head. A reviewer that would
build the change another way reports that approach as its recommendation, which
informs the author's choice but holds nothing. The score informs; the findings
and their refutations still decide when the loop ends. Later rounds take
`--responses`, the author's free-text fixes and refutations, which a round that
reported findings requires. A run that still reports findings at the branch's
checkpoint, its third review round at first, prints `next decide`: the author
stops, and the user picks fixing them as recommended, accepting them, dropping
the PR, or asking the [advisor](#ask-for-advice) with
`/quest-advice`, which no author runs on its own. The checkpoint locks the
branch in its saved review state: every later `quest review` on it, `--new`
and `--accept` included, is a usage error that runs nothing unless prefixed with
`QUEST_USER_ASKED=1` for the user's pick. That attestation unlocks two more
rounds, so after a Round 3 lock, Rounds 4 and 5 run and findings left at Round 5
lock it again. The branch counts its rounds across sessions and seats, each run
that runs a reviewer adding one, so a reviewer's new session gains no rounds; an attested `--new` starts the checkpoint over at Round 3, and
the prefix on an unlocked branch moves nothing. An unattended `/quest-afk`
session may instead prefix another round or `--new` with `QUEST_AFK_UNLOCK=1`,
which unlocks the same way but only once until the user's next unlock, even
across `--new`, and never for `--accept`. A PR's own build is never locked.

From the branch's first round on, once both seats have reviewed the head and
either still holds a finding, each seat judges the other's findings in a fresh
read-only turn of its own model: anonymized, with no word of which model raised
them, given its own findings, the review rules, and any author's responses, and
told to agree or refute each with a `path:line` or concrete behavior rather than
defer. A finding both seats hold stays open. Each finding one seat refuted goes
to a tiebreaker, the first that can run of the level's advice ladder (Neon, then
Astra), which upholds or dismisses each, says whether each is an
irreversible loss, checks the PR's overall approach and commits for a simpler
or cleaner alternative (reported non-blocking as `recommendation`), and may flag
that the approach needs a redesign; with
none able to run, the run fails as an outage. A dismissed medium finding that
is not irreversible closes as refuted: it stays on its round, posted with its
reviewer's score for calibration and printed unnumbered, the same post refutes
it, it joins the findings later prompts list as settled, and it no longer holds
the head, which passes once nothing else does. An upheld medium finding stays
open. Any disputed high or irreversible finding, upheld or dismissed, and any
redesign flag print `next decide` with the ruling and lock the branch at once,
whatever its round. On the same diff the lock requires an attested `--accept`,
with one exception. After a contributor edits the PR body, a two-seat review
with no open findings retires a hand-back if it required no redesign and the
raising seats explicitly marked every disputed high or irreversible finding
on that body fixed. A code ruling, a refutation, or `--new` cannot clear it.
A cross-check that fails or replies unusably disputes nothing, leaving its
peer's findings open. A `--harness` run alone has no peer to check against.
Each cross-check is queued as reviewing and each
tiebreaker session as advising, and the branch keeps every ruling in its saved
review state.

Every
prompt lists the findings the branch settled without a fix, those refuted and
those the maintainer accepted, with their reasons, so no reviewer reports them
again; `--new` keeps that list. A later round starts a fresh CLI session and checks only
what changed since the last round's head and its findings (with the review rules and
earlier finding descriptions in the prompt) when nothing but the head changed: the same
model, effort, and base, a merge base the last round's covers, as when the base moved on,
the same applicable `AGENTS.md`, `CLAUDE.md`, shipped shared review rules, and `REVIEW.md`,
and the last round's head still in the clone, which an amend and a prune can remove.
Otherwise it starts a new review session that audits the whole change and still weighs the
responses. A round that would check the head the last round reviewed, when that round found
nothing, runs no reviewer and repeats that round, marked `unchanged`. A refutation stands only
when it cites evidence the reviewer can check. Findings are numbered across the
reviewers, in the order the round printed them. The prompt numbers the last
round's findings, and the reply settles each by its number as fixed, refuted,
or still open, with a one-sentence reason; a reply that skips or repeats one,
or keeps more open than it reports, fails like any malformed reply. A first
round's schema has no such list. Each reviewer settles only its own findings,
and gets `--responses` only when it has some, so on the same head only a
reviewer with findings runs. Each reviewer's state is kept per PR in the
clone's common Git directory, so a checkout after takeover continues its
`--pr` rounds. Before a PR opens, checkout reviews use the branch name.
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
flags let the planted rule allow a command. A login with no file to copy, such
as one in the macOS keychain, needs the CLI's credential exported instead:
`CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, or `CODEX_API_KEY`. It spends real usage, so CI never
runs it; run it after upgrading any of the CLIs. The base is fetched first, since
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
as its number, disposition, severity, `path:line`, and title over its reason. A run
that cross-checked then prints a `crosscheck` line per seat with its agreed and
refuted counts, or `failed` and why when an unusable reply left its peer's
findings open, a `skipped tiebreaker` line per tiebreaker that could not run, a
`tiebreaker` line, a `ruling` line per disputed finding over its refutation and
ruling, a `recommendation` line when the tiebreaker suggests a simplification or
alternative, and a `redesign` line when flagged; a round's `findings` line counts its open
findings and adds `closed` and the count of those the tiebreaker closed. Last
come a `record` line and a `next` line. `--json` prints one object with
`rounds`, one per reviewer, each with `closed` listing the findings the tiebreaker
closed, `tallies`, every reviewer's findings across the
branch's rounds, `skipped`,
`tiebreak`, the cross-check and rulings or null, `accepted`, the maintainer's reason under `--accept` or null, `record`, and
`next`.

A fork's own PR can record with a GitHub status alone, and a caller who cannot
push to the repository needs no Kixel Quest sign-in and skips recording unless
Kixel Quest serves the repository to them (printing `record skipped: you cannot
push to <owner>/<repo>, so only a maintainer's round counts`). For other
recording runs, `quest review` checks that the host signed in with
[`quest login`](#read-through-kixel-quest) and that Kixel Quest serves the
repository of the branch's open PR before running reviewers.
Without `--pr`, `quest review` finds the open PR from the branch into the base,
among the upstream's PRs: the one from the repository the base's remote pushes
to, else the only one from another repository whose pushed head the
checked-out `HEAD` contains, as in a maintainer's checkout of a contributor's
fork PR. On GitHub it first sets the `quest review` commit status on the head,
on the GitHub token (`GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`), so push
the head first: `failure`, which a run with no finding open sets to `success`
only once the post below is stored. Its description names the outcome, as in
`Review: passed`. A pass or acceptance awaiting its post and success status
ends with `, unrecorded`, as in `Review: passed, unrecorded`. The land gate still
reads the `Risk <tier>` descriptions an older `quest` set.
The status targets the diff from the head's merge base with the PR's base. The land gate counts it only from
someone who can push, and a failing one blocks `quest merge --land` as any
failed check does. A token that cannot push sets none, printing `; status
skipped: <why>` after the record's URL.

It then posts the run to Kixel Quest's `POST /reviews` and prints `record
<url>`: the PR, its head, base branch, and merge base, its review level, the run's outcome as the status names it, the version of the `quest` that ran it as `rulesVersion`, and each reviewer's round
with its harness, model, effort, seat (`pick` for the first, then `second` on
two-seat levels, with `third` retained for historical records), session, round number, score and rationale, and findings,
each with its file, line, severity, and title. The interim status's node ID lets
`quest status` identify the stored post. Kixel Quest checks the status's numeric
ID and uses it to order one person's reviewer sessions in a seat across hosts. Notes are not
posted. Beside the run go the outcomes of the findings an earlier posted round
raised that this one fixed, refuted, carried forward, or dropped with `--new`.
A carried or dropped finding is marked `superseded`. A reviewer names the
earlier finding each one it keeps open carries, so a round that is not posted,
as on a fork's PR Kixel Quest does not serve, leaves the posted copy unsettled
until a posted round replaces or settles it. Each outcome includes its reason,
names the earlier round's session and number and the finding's place in it,
and goes to the PR that held the finding, even after a replacement PR took
the branch. A round whose post failed, or that an older
`quest` recorded in the PR body, was never stored, so the next run sends no
outcome for its findings; the outcomes a failed post carried are kept for
the branch, and its next post sends them, after `--new` too. Kixel Quest counts a run toward merging only when its poster
can push, so a contributor's own runs are recorded but a maintainer's review
decides, and `quest status` reads the review from its `quest review` commit status; the PR body is left
as written. A fork whose upstream keeps the quest tree records on its
upstream's PR, or, with none there, on the fork's own open PR from the branch
into the same base, which posts only where Kixel Quest serves the fork; else it
prints `; post skipped: <why>` after the record's URL and the status alone
records the run, or, for a token that cannot push, nothing does and it prints
`record skipped: <why>`. With no such PR, or a remote off GitHub, it
posts nothing and prints `record skipped: <why>`. A branch whose open PR was replaced
after the round was sized, as by one opening upstream mid-round, records nothing
and fails. A post Kixel Quest refuses for now (HTTP 429 or 503, or no
answer) is sent once more after the `Retry-After` it names, unless that is
over a minute. If it still is not stored, the run fails, keeping its rounds in
their sessions and its outcomes for the branch's next post. A PR replaced, or
a contributor's PR body edited, during a retry's wait stops the send. Before
each send, a run that set a failing status checks that GitHub lists no `quest
review` status of its diff (matched by its target URL) set after it, by
GitHub's ascending status ids, and never overturns a newer one: one found
before a send fails it unsent, keeping its outcomes. GitHub's listing can lag
a write, so a read that does not yet list the run's own status is not itself a
newer one; only a listed status with a higher id is. A passing run sets
success once stored only while GitHub lists no `quest review` status on the head
for any diff set after its failing one, checking again before GitHub is asked
again after a rate limit. Otherwise it leaves the status as it is, prints `;
status superseded: <why>` and `next stop: a newer quest review of this head
governs it; run quest status`, and exits 1. Any other refusal of a
post, or a status GitHub refuses, fails the command after the round's report,
with exit status 1, a status printing `; status refused: <why>`. It exits 0 once the
round finishes, whatever it found, 2 for invalid arguments or a checkout that
cannot be reviewed, 3 when too few reviewers could run to fill the level's
seats or no tiebreaker could rule on a disputed finding, each not installed, logged out, its login
rejected, at its usage limit, or unable to run on this host, and 1 for other
failures. A reviewer named with `--harness`, `--model`, or `--effort` that
cannot run prints its own error, such as
`error: <harness> hit its usage limit; resets <time>`, where `<time>` is the
reset as an ISO 8601 UTC timestamp, or `unknown` when the CLI named none;
otherwise it prints `error: too few level <level> reviewers could run: <model>
<effort> (<error>), ...`.
Through a gateway that pools accounts, such as CLIProxyAPI, the limit is the
pool's: Claude Code shows its "All credentials for model ... are cooling down",
and Codex counts the first 429 it gives up on as the limit for a gateway set by
`OPENAI_BASE_URL` or `openai_base_url`, or a custom `model_provider`, ending the
turn rather than sleeping through the pool's Retry-After.
`/quest-review` runs the rounds and marks the PR ready.

### Review a commit range offline

A reviewer host, such as a mesh node that claims reviews by harness, model, and
effort, reviews a commit range already in a local repository, bare or not, with
no remote:

```sh
quest --root mirror.git review --head <commit> --base <commit> \
  --harness claude --model claude-opus-5-5 --effort medium --json
```

The named reviewer alone reviews the change from the two commits' merge base to
the head, in a new session, in the same read-only sandbox and with the base
commit's `AGENTS.md`, `CLAUDE.md`, and `REVIEW.md` as a branch's round. Quest
itself makes no network call: no fetch, PR lookup, Kixel Quest sign-in, size,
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

In an interactive `/quest-run` session (unless `CONTRIBUTING.md` opts out), clean write-access PRs auto-merge without a pick unless they hit an `Ask first` exclusion; `/quest-run` carries active picks and prompts for everything else.

Every level runs two reviewers. The seat past the first is marked `second` (or `third` in historical
records), in a review track of its own that reviews every head, and a seat whose
model changes starts a new review session that settles the earlier one's findings.
`--model` and `--effort` override the entry they name (the first unless
`--model` names the other's), which takes the first seat beside the level's other
model, and the one reviewer `--harness` names runs alone.

`--accept <reason>` records the maintainer's acceptance of the findings the
head's last rounds left open, as when they side with the author against a
reviewer that keeps a finding, or at a `next decide`. It needs the
`QUEST_USER_ASKED=1` prefix, attesting that the user picked acceptance, and is
a usage error without it. It
runs no reviewer: it repeats each reviewer's last round of
the same head, base, and merge base, sets the `quest review` status to
`failure`, described `findings accepted, unrecorded`, posts the rounds again as
accepted, each open finding deferred for the maintainer's reason on the PR it
posts to and on a since-replaced PR its round was posted on, and only once the
post is stored sets the status to `success`, described `findings accepted`. It is a usage error when no round
reviewed that diff, when a level lacks its second reviewer's
round, when a round not run alone under `--harness` ran at a lower level than
the head needs, as after a resize or a lone `--harness` run that raised the
level, which takes another review, or when no finding is open and no tiebreaker
hand-back of the head awaits the maintainer. A lone `--harness` run cannot stand in for the level's first seat.
`--accept` takes no option that would run or reset a round. Its status goes
first, so a token that cannot push records nothing, printing `next stop` and
exiting 1.

`--carry <reviewed-sha> --reason <why>` carries a passing review of a
protected head to a later head whose commits since are trivial, such as
formatting, typos, comment wording, a one-line mechanical fix, or
`quest check --fix`, running no reviewer:

```console
$ quest review --carry 4ab063f0c1e2d3b4a5968778695a4b3c2d1e0f9a --reason "fix a typo in a comment"
carried 4ab063f0c1e2d3b4a5968778695a4b3c2d1e0f9a to 9f7ac2410d1c2b3a4958677685940a3b2c1d0e9f: fix a typo in a comment
outcome passed
record https://github.com/acme/widget/pull/7
next done: 9f7ac2410d1c2b3a4958677685940a3b2c1d0e9f carries the passed review of 4ab063f0c1e2d3b4a5968778695a4b3c2d1e0f9a
```

The reviewed commit must be an ancestor of `HEAD` whose diff a writer's passing
`quest review` status covers, as the land gate counts it. Only a writer carries,
on a PR into the base repository whose author can push too, so a contributor's
head always gets its own security pass. It refuses a head whose diff touches no
[protected path](#protected-paths), since the land gate holds none of its heads,
and one where a protected path changed since the reviewed commit, since such an
edit is never trivial. It sets the head's `quest review` status with the
reviewed outcome and `, carried from <12 characters of reviewed-sha>`, failing
and unrecorded until Kixel Quest stores a run with no rounds naming the carried
head and reason, then success.

## Ask for advice

`quest advise` asks a stronger model, read-only, about a PR decision, a fresh
approach when a branch is stuck, or (with `--quest <path>`) a pre-start
critique of a quest plan against the current base codebase before coding starts.
It prioritizes the best long-term architectural direction and simplicity, and
may challenge settled maintainer decisions when codebase reality clashes with
them or a meaningfully simpler alternative exists. The maintainer requests
branch advice with `/quest-advice`; `/quest-run` and `/quest-start` run
pre-start `quest advise --quest <path>` on ready `code` quests marked
`advise: true` in `quest unblocked --json` (deterministic 75/25 A/B: 75% of
`M`/`L`/`XL`, 0% of `XS`/`S` and `advice` quests).

```console
$ quest advise "Three rounds keep flagging the cache invalidation; I patched each case and the reviewer finds another."
level M
advisor agy gemini-4-neon high
verdict revise
recommendation Key the cache by content hash
...
```

```console
$ quest advise --quest quest/m1/foo.md
level L
advisor agy gemini-4-neon high
verdict revise
challenge_settled_decision false
headline Tighten the cross-crate contract before coding
...
```

State the choices and constraints, or what was tried and where it is stuck
(optional extra focus with `--quest`). `-` reads the question from stdin, and
`--json` prints the advice as JSON. On a branch, the advisor also reads the
change, the quest file its branch names, the open PR's body, the saved review
rounds, and the base's `AGENTS.md` and `REVIEW.md`. It compares two or three
approaches and recommends one. The verdict is `keep` to retain the current
design when no findings are open, `revise` to change the PR (including scope or
architecture), `accept` to accept the review's open findings, or `drop` to
close the PR. `--limit` passes an explicit limit the request states, such as
"fix the packaging only", and the advisor says whether its recommendation goes
past it. With `--quest <path>`, the advisor reads the quest and its epic README
against the base tree and returns `proceed`, `revise`, or `drop`, whether it
challenges a settled decision, concrete risks with code evidence, and proposed
plan changes.

One model advises, chosen by the quest's declared size for `--quest` (defaulting to `M` if unsized), or by the PR's review level for branch advice: its size, held at the level its reviews reached
(its exploration draw included). Before any review, or with no PR, branch advice uses
the size `quest review` reads, planned quests and oversized diffs included. The first model that
can run answers, past any that is not installed, logged out, at its usage
limit, unable to run sandboxed on this host, or whose login check did not answer
within 60s, each named in a `skipped` line (a timed-out check adds the command in
parentheses):

| Levels | First | Then |
|---|---|---|
| `XS`-`S` | Antigravity (`agy`) `gemini-4-neon` medium | Codex `gpt-6.3-astra` high |
| `M`-`XL` | Antigravity (`agy`) `gemini-4-neon` high | Codex `gpt-6.3-astra` xhigh |

Codex runs one effort step above Neon, and neither runs at `low`.

`agy` runs read-only here (as it does as the backup reviewer in `quest review` and on `advice` quests via `delegate_task` or `quest agent`). Codex runs as `quest review` runs its reviewers.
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
on, and Codex reads the change from diff files written as a review's
are. Calls are kept under the clone's common Git directory in
`quest/advise/` with their level and the models passed over, and each session is
queued for Kixel Quest with the role
`advising`, which `quest usage` reports too. An `agy` session's spend is
token-max's price for its transcript, else, where token-max lists none, the
tokens it reported, priced at the model's API list rate, or marked incomplete
where quest knows none. It exits 3 when no advisor could run.

## Audit cost and accuracy

`quest usage` reports `origin`'s PRs updated since `--since` (a local
`YYYY-MM-DD`, by default 7 days ago) and the agent sessions this host, and
each host `--ssh` names, ran since then: which harness, model, and effort
worked on each PR, in which role, at what token cost, and how the work went.
This report is of a PR merged before Sol 6.2, so it names the models that ran.

```console
$ quest usage --pr 569
kixel-ai/quest, PRs updated and sessions active since 2026-11-06; costs (~$) estimate API list prices

#569 S merged: quest: finish model routing (quest/m0/model-routing/README)
  implementer: Claude Code, claude-opus-5-5, unknown effort
  review: Codex, gpt-6.1-sol, medium effort; round 1, score 10/10; rounds 1, findings 0: fixed 0, refuted 0, open 0
  online review: review (OpenAI), not at the final head; 0 findings: 0 accepted, 0 declined, 0 unclassified, 0 unanswered
  land fixes: codex, gpt-6.1-sol, medium effort
  sessions:
     implementing  local  claude  claude-opus-5-5   low     in 50, cache 36.2k written 1.1M read, out 6.1k, ~$0.63
     reviewing     local  codex   gpt-6.1-sol       medium  in 14.7k, cache 0 written 39.8k read, out 421, ~$0.04
  total: in 23.9k, cache 36.2k written 1.1M read, out 6.6k, ~$0.67, observed CPU 8m
  time: active 19m, timed waits 16m, unknown remainder 5m
  waits by kind (may overlap): gate-run 4m, pull 12m
```

[token-max](https://github.com/kixel-ai/token-max)'s `sessions` reads and
prices the sessions, at each model's API list price, which subscriptions do
not bill, so the cost is an estimate. A Claude sub-agent or a Codex review or
spawned thread is a session of its own, so a quest a sub-agent worked on
carries its own cost, not its coordinator's. A reviewer session
that the window's posted review runs name on exactly one PR belongs to that PR in
that role, as when it ran in a detached checkout. Otherwise `quest usage` ties each Claude
Code, Codex, or Antigravity (token-max's `antigravity`, quest's `agy`) session to the PR whose head branch it last names, from the
branches, directory, repositories, and start token-max exports for it, never a
prompt or reply. Since another repository may use the same branch name, the
session must also be this repository's, as a Codex log recorded at its start,
else as its checkout's origin named when it started, which the start hook keeps
on its host, else the repositories
token-max resolved for it on its own host, or, once its checkout is deleted,
those either gave another session in that exact directory, as a Codex log records
(never a parent's, which a nested clone may not share); otherwise it stays
unattributed. A Codex session whose log recorded the upstream its origin fetched
from also counts toward a PR headed from the fork its origin pushed to, when no
PR from the upstream heads its branch. A session's branches are those its transcript names with those
Quest's Codex and Antigravity hooks and `quest start` noted with its start, on its own host or over `--ssh`. A session whose
branches head no PR is tied by the branch it started on. A session on no such branch, such as a sub-agent in a detached
checkout, belongs to its parent's PRs unless its own repository is known to be
another, and a coordinator whose sub-agents worked on several PRs belongs to all
of them, its cost counting equally toward each, so a PR's sessions add up to its
whole cost. Each session gets the record
[`quest records flush`](#session-records) would send, and its role comes from
it, so a review's sub-agents count as reviewing. Each PR shows its `## Models` size and its implementers, and as `unread:` each Implementer line it cannot read; each reviewer
seat, with its latest round and score and its tally of
findings across every round, marked `shadow`, `second`, or `third` for those seats. The seats and the
reviewer sessions come from the runs and finding outcomes `quest review` posted to Kixel Quest,
read through [`quest query`](#querying-telemetry)'s endpoint, so the report fails without a query token rather than leave
them out; such a tally counts each finding once, leaving out copies a later round superseded, settles those
the maintainer accepted, and leaves open, merged or not, those with no recorded outcome. A posted tally holds
only its own PR's rounds, so the rollups count each posted PR where they count a body record once per branch. A PR reviewed before
runs were posted falls back to its body's `## Review` record, where a merged PR whose last round left only low
findings open counts them settled, as `/quest-review` once had those fixed or
refuted before merge without another round; the land fixer's fixes; the later merged PRs
whose `## Caused by` names it at the start of a bullet, as
`- [owner/repo#N](url) - why` or `* owner/repo#N - why`; and each
online reviewer's record, read from GitHub.

An online reviewer is any bot account whose review has a body or opens a
thread, as a reply-only review does not, or a review whose body opens with
`Automated review by <name>`, as a reviewer posting under a person's account
does. It reviewed the final head when one of its reviews with
a body or a new thread is at the PR's last head. Its findings are the review
threads it opens and the `[P<n>]` (or `P<n> —`) lines in its review bodies,
one finding per title across its reviews (a repeated title in one review is
another finding). A finding is accepted, declined, or
unclassified by the first word of its first answer: a reply in its thread, or
for a body finding, a PR comment that links its review or opens with an
accepting word (`Fixed`, `Agreed`, `Applied`, `Right`, `Confirmed`,
`Covered`, `Taken`) or a declining one (`Declined`, `Declining`, `Refuted`,
`Not`). One with no answer counts as accepted when the reviewer settled it, by
a bot resolving its own thread or a later review leaving it out, and as
unanswered otherwise.

Rollups follow: spend by size, role, harness, model, and effort; accuracy
by size and implementer, which sums the tallies but the shadow's, and their
first rounds over the PRs whose every such tally records one, so it counts
every finding the routed reviewers caught before merge, while the shadow's
findings measure an effort step rather than the writer. Since a branch's tallies span every PR from it, only the
PR whose record holds its latest tally, by the most rounds and then the newest,
counts them, and a record written before tallies
counts as unreviewed. An `Implementer:` line's own size, as
`(iterate, XS)`, counts over the PR's, and a line naming an advisor, as
`(advisor claude-opus-5-5)`, is its own implementer. The writer A/B reports by size, cohort, and arm,
with the same outcomes and every session's spend, its advisor's included, counting a sized PR under the
arm, cohort, writer, effort, and advisor its first `Implementer:` line or, after those, writing session's
routing on this host or an `--ssh` host names, and how many of them a later
writer continued off the arm, as when the arm's model hit its usage limit (on a PR with no `Implementer:` line, an unrouted top writing session counts as one); lines that name no cohort, written before cohorts, report under `-`.
Each arm shows its 7-day escapes over the merged PRs old enough to judge.
Mean cost per merged PR covers those with attributed sessions, across all
roles, and adds observed spend on their merged fixes. A fix's spend is divided
evenly among the existing PRs it names as culprits. A fix enrolled in an arm
also contributes to that arm's own merged PR cost, so the arm costs can overlap.
The row shows session coverage and marks the mean as a lower bound when a counted
PR's transcript is incomplete or a merged fix has missing or incomplete spend.
Coverage reflects the hosts included in the report.
Each implementer also carries its
writing sessions' cost on the merged PRs they were found on, so cost per merged
PR divides by those PRs, not the ones no host reported: a PR's spend on a
model goes to its line of that model or the line it advises, whose tokens
token-max reports under the advisor's own model, of the same effort where both name one,
and spend on a model no line names, such as a sub-agent on a smaller model,
to the line that took the most. Spend that fits several lines goes to the
first line when an implementing session spent it and to the later ones when an
iterating one did. Local reviewers roll up the same way, by the
review level each posted run names and the harness, model, effort, and seat
that ran each round, whatever seated it (a fallthrough, an override, or an
older release): PRs reviewed, tallies, first rounds, fixes per PR, unique
findings, 7-day escapes, and reviewing cost per PR, where a session the
record names, or its sub-agent, goes to that reviewer. A unique finding is
one a later round fixed, raised on a head another seat also reviewed, where
no other seat on the PR raised one on the same file within 3 lines. Runs
posted before runs named their level, and `## Review` records, count at no
level. Spend still left
fitting several, such as a routed and a shadow reviewer at one effort whose
sessions no record names, is split evenly among them and reported as `split`.
A local reviewer
row marked `second` shows what the second review catches. Each breakage a merged PR in the
window names under `## Caused by` follows on its own line, by culprit, even one
older than the window, which is read from GitHub: the breakage's severity, the
culprit's size, writers, and local reviewers, who found it and the incident it closes when
the bullet ends with
`(found by check|reviewer|queue|canary|person|customer; severity low|medium|high; replaces <PR URL>; incident <id>)` as the
rules ask, any part alone allowed, and how long after the culprit merged the fix opened.
Usage lists unread culprit PRs in the text report and under `unreadCauses` in JSON.
When GitHub explicitly denies access to a culprit, the fix's spend share is unknown
and the reported writer-arm spend is a lower bound. Each
PR merged since `--since` and at least 7 or 28 days ago, so widen `--since` past
the default week to judge any, gets an `escaped:` line saying whether a fix
naming it opened within that many days of its merge. The escape count uses
the opening time of a merged fix or an open fix whose author can push to the
base. A merged fix's attribution comes from its body at merge. A `replaces`
link adopts a closed fix's opening date. Following a closed fix's claims or
matching its incident requires its author to have write access. When a merge-time
body is unavailable, usage lists that fix under `unreadFixes` in JSON and
omits its claims from escape, breakage, and fix-spend attribution. Over the merged
PRs come each online
reviewer's coverage, final heads reviewed, findings per PR reviewed, and
answers. A hand-back counts only while its draft is open, so a merged PR
never shows one.
Sessions on no PR here, from any
repository or agent token-max reads, total on an `Unattributed` line. `--pr` and
`--quest` narrow the report to one PR or one quest's branch, and `--json`
prints it as one object. Without `token-max` on `PATH`, it says how to install
it and reports the PRs' records alone. Each PR with sessions reports tokens,
observed CPU, active turn time, timed waits, and the unknown remainder. It
apportions each shared session across its PRs and flags sessions without
turn or wait measurements. Wait totals by kind can overlap.
A `Decisions asked` rollup reads the [decisions](#session-records) this host's reported sessions put to a
person in the window, grouped by `rulesVersion`, category, role, harness, model, effort, and writer arm: how
many were asked and on how many PRs, how many of those answered against a recommendation agreed with it, with
the 95% Wilson interval of that rate rather than a bare percentage, how many took another option or were
typed instead, and the median time to answer. Of the PRs they were answered on by a merge a week or more ago with a known 7-day result (a fix whose merge-time body is unavailable can leave it unknown), each counted once however many decisions it holds, it counts how many a fix opened within 7 days names under `## Caused by`, with that escape rate's 95% Wilson interval, so a decision's revert is read from the fix rather than sent with it. Sessions on no PR yet in the repository, such as planning ones, count in an unnarrowed report. Each decision counts on the PR it was answered on, so `--pr` and `--quest` keep the decisions answered on their PRs. Its load, arm, and `rulesVersion` are the ones the sender first sent where it has, else read as the sender would, with `rulesVersion` `unknown`. Sessions whose transcripts it cannot read for decisions, token-max's partly unreadable ones included, are listed apart.

`--ssh HOST`, repeatable, also reads that SSH destination's sessions through
token-max and reads the corresponding start records on that host. Those records
can identify a session's repository and branch after its checkout is deleted.
The SSH command uses `sh` and `base64` on the destination and reads
`$XDG_STATE_HOME/quest/started` (`~/.local/state/quest/started` by default).
If the hooks use a custom `XDG_STATE_HOME`, supply it to non-interactive SSH too.
A host that fails fails the report, naming it; drop it from
`--ssh` to report without it. A session found on several hosts, such as a
history copied between them, counts once at its costliest copy, and the report
says how many copies it folded from which hosts. If that copy has no saved
start, it uses the start its other copies agree on. A session with a request
token-max could not price, or a transcript line it could not read or that was
unfinished, is listed under `Lower bounds` with its unreadable lines, and every
cost it reaches reads `or more`. The land fixer's container keeps no session log, so
its fixes show without tokens.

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

- `pulls` are the PRs it worked on, attributed as `quest usage` attributes
  them; a session with none yet, such as planning before its PR opens, keeps
  its `branch`, and the next record names the PR. A flush remembers a sent
  session while its latest branch or the one it started on, or a sub-agent's,
  heads no PR, and resends
  it, with its sub-agents, once one opens: with the next session it sends from
  that repository, since only then does it read the repository's PRs. It
  forgets the session once the harness prunes its transcript.
- `role` is reviewing when `quest review` ran it as a reviewer, an earlier PR's
  `## Review` record names it so, or
  Codex marks it a review, advising when `quest advise` ran it, else the one the first role-bearing quest skill it ran gives: planning
  (`/quest-plan`, `/quest-recurring`, `/quest-import`,
  `/quest-grill`, `/quest-delete`, `/quest-export`), implementing
  (`/quest-start`), iterating (`/quest-iterate`), reviewing (`/quest-review`),
  advising (`/quest-advice`), merging (`/quest-merge`, `/quest-complete`), or coordinating (`/quest-run`,
  `/quest-finish`, `/quest-yolo`, `/quest-back`, `/quest-spawn`). Without one, a sub-agent takes its parent's role unless that
  is coordinating; a session on its sub-agents' PRs only is coordinating; one
  on a `quest-plan/`, `quest-recurring/`, or `quest-import/`
  branch is planning; one that ran `/quest-brainstorm` without a later role-bearing skill is planning unless it opened a non-planning PR itself; and the rest are implementing when their first request
  came before the PR opened, else iterating.
- `waits` holds each wait a tool timed: `gate-queue` and `gate-run` for an
  outermost `quest gate`, `pull` for `quest wait` with the first activity it
  printed as `until` (null on timeout), `merge-queue` for a `quest wait` that
  ended on `merged` or `removed_from_merge_queue`, and `person` from a blocking
  question, such as `AskUserQuestion` or `request_user_input`, to its answer.
  `quest gate` and `quest wait` log theirs under
  `$XDG_STATE_HOME/quest/waits` (`~/.local/state`), one file per day kept 90
  days, whenever `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID` names the
  session; a Claude sub-agent's commands carry its parent's ID, so a wait goes
  to the one sub-agent of it running then in the wait's directory. Waits may
  overlap, as parallel gates do. `null` means they could not be read, as for a
  session on another host in `quest usage --ssh`, or one whose transcript has
  lines token-max could not read either. Like token costs, waits count only
  those that ended since the window's start. A wait crossing the window's
  start counts from that instant.
- `turns` lists intervals with a recorded start and end, from Codex task
  events or Claude Code prompts and completed stop hooks. `quest usage`
  and ClickHouse measure active time within those intervals, excluding
  timed waits. Both count overlapping waits once in the total and report
  time outside measured turns and waits as unknown. The legacy `/records`
  endpoint still receives records without the `turns` field.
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
  and a session no stop recorded one for reads `unknown`. The legacy
  `/records` endpoint receives records without it.

The record holds no prompt, reply, or transcript text, which only a
[transcript upload](#read-through-kixel-quest) the person agreed to sends: skills and questions
are read from the transcript on this host, and only their names and times
leave it. Decisions, posted after the record only under that same consent, omit the question text and option labels.

Records go to [Kixel Quest](https://kixel.quest), the same one the
[forge reads](#read-through-kixel-quest) use, at its `/records`, with the token
`quest login` stored for its URL. No repository commits a config file: a record names its repository by `owner/repo`
from its checkout's `origin` (the repository its PRs open on, for a fork), and
the token is sent only to the URL the user's own file pairs it with. The URL is
`https://kixel.quest`, or HTTPS (HTTP to `localhost`) `QUEST_KIXEL_URL` for
another Kixel Quest, such as one running locally, as the hook's environment names it.
A host not signed in to it sends nothing, and the next Stop or SubagentStop says once, as a system message, to run `quest login`.
The hook queues each record with that URL, and a flush sends it there with that URL's token whatever
its own environment names, so one queue can serve several Kixel Quests; it drops a record only when the
host signed out of that Kixel Quest or it refused the token.

No hook runs in a reviewer, so `quest review` queues each Claude Code and Codex session it starts
the same way, each reviewer's, once the round's record names them, so reviewer spend reaches Kixel Quest
beside the writer's. A round that reuses its sessions runs no turn and queues nothing; each later round starts a
fresh CLI session and queues it. A failure to queue is said on stderr and never fails the round.
Each carries the PR the round recorded on, the branch it reviewed, and its role, reviewing, which a
flush takes over what it infers, so a session from the runner's review checkout or a detached one is sent on that PR, a
fork's included, and sent on the fork itself for a fork's own PR, as is a sub-agent it starts anywhere in that checkout. A round that recorded on no PR is sent on a PR its branch heads in the checkout's own repository, never
on a stranger fork's of the same name.

`quest advise` queues each session it starts the same way, with the role advising, answered or not. An `agy` session's
queue entry also carries the tokens its turns reported, which a flush prices at the model's API list rate, marking the
cost incomplete where quest knows none, only where token-max lists no transcript for it; token-max's record, priced from
the whole transcript, wins, so a session never counts twice. It keeps such a session until a PR opens on its branch.

Kixel Quest refuses a whole upload naming a repository it does not index or
a flush cannot read, so a flush asks `GET /forge` which repositories it
serves and sends only those. The rest are dropped from this host's queue, so an
unserved repository costs no GitHub requests, and the next stop says so once.

With `QUEST_INGEST_URL` and `QUEST_INGEST_TOKEN` both set, or `ingest.json`
naming the server and token, a flush posts
records, incidents, heartbeats, quota samples (`POST` only), and decision
records (only after `quest setup --decisions`) to that server's `/ingest/*`
with the ingest token, and uploads no transcripts; `quest review` posts its
runs to `/ingest/reviews`, and `quest land watch` posts queue transitions and
snapshots to `/ingest/queue` asynchronously. Each post carries the repository's
GitHub ID and events. The server accepts snapshots only from a sender in
`QUEST_QUEUE_SENDER`. A snapshot lists eligible and testing PRs on one base.
The watcher refreshes unchanged and empty queues on its minute cadence so a
stalled queue can be distinguished from a missing watcher.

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
refuses it whole: the records sender keeps that repository's records queued
and backs off only its group. When only some review outcomes are on rounds of
uncovered repositories, the 422 lists them as `{"error", "outcomes": [...]}`,
and `quest review` keeps them for the branch's next post and posts the run
again without them.

The CLI still uses Kixel Quest's `GET /forge` for preflight, so records and
reviews still need this host's `quest login`. A refused or missing sign-in
drops queued records as on Kixel Quest. With ingest
configured, a flush drains records queued for the production Worker at
`https://kixel.quest` to that ingest server and still checks eligibility at
`https://kixel.quest/forge`. Point `QUEST_INGEST_URL` (or `ingest.json`'s `url`) at the intended
store before enabling ingest on a host with this backlog. Other queued uploads,
including saved review runs, stay with their recorded destinations. A flush
a timer starts reads the timer's environment, not the hooks', so give the timer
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
children. In Codex it queues the child. Each hook that queues a record, and
`quest review`, `quest advise`, and agent turns, then starts `quest records flush`
in the background at low priority. Passes start at least 15 minutes apart, since
a pass runs token-max and reads GitHub, so a flush started sooner waits, saying
until when. Each pass scans transcripts at most once per queued destination,
from its earliest eligible session start. One flush runs per user at a time,
under an OS file lock, so passes never overlap and a session's uploads reach the
store in order; a flush that finds another running leaves it the request, which
the running one takes up. The running one exits once no stop queued since its
last pass, resend, or partly read transcript asks for another pass, so a queued
record waits at most 15 minutes with no other trigger. It never stays to wait
out a failing group's backoff: the first flush a stop or timer starts after it
tries that group again:

```console
$ quest records flush
2026-12-11T10:00:01.000Z sent 3 records and 0 decisions of acme/app to https://kixel.quest/records
2026-12-11T10:00:01.500Z sent a heartbeat naming 3 ended sessions to https://kixel.quest/heartbeats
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

A session whose routing was saved by `quest records route`,
`quest agent start --size`, or `quest review` is sent with its `routing`.
Other sessions carry `null`. A flush at least 45 minutes after the last
heartbeat posts `{"ended": [...]}` to Kixel Quest's `/heartbeats`, after its
records pass. The heartbeat names the sessions a flush found served since the
last heartbeat, even if a record upload failed. This lets the factory show when
a host goes quiet or a named record is missing. A failed heartbeat keeps its
sessions, stays due for the next flush, and is said by the next stop. A 401
or 403 stops records and heartbeats until `quest login` signs in again.

A flush uploads to Kixel Quest's `/quota` once per UTC clock hour. `POST`
carries `{host, at, samples}` with the `core` and `graphql` account limits from
`GET /rate_limit`. A separate `PUT` carries `{host, at, samples: [], requests}`
with a completed UTC hour's direct API attempts from Quest's account client, one
for each hour since the last upload up to a week back, its `at` the next hour's start,
including retries and conditional requests. The quota probe, Git operations,
external tools, requests served by Kixel Quest, and the land daemon's App client
are outside the count. A flush marks the first hour as partial if it started
counting partway through and recorded any attempts. Each attempt also appends
a `<command>\t<route>\t<charge>` line to `$XDG_STATE_HOME/quest/github-requests/<hour>.routes`
(hours since the epoch) once answered, such as `wait	POST /graphql repository.pullRequest.author	200 graphql 2`
or `pr view	GET /repos/kixel-ai/quest/pulls/:n	304 core`. The charge is the
status and the rate limit GitHub charged it to, then a GraphQL query's points
by GitHub's published formula, such as `200 graphql 3`, or ` refused` when GitHub
refused it for that spent limit, or `error` when no answer came. A 304 and a
refusal cost no quota. A named GraphQL operation's route is its name, and an
unnamed one's its first three nested fields.
`cut -f1 ~/.local/state/quest/github-requests/<hour>.routes | sort | uniq -c`
counts an hour's GitHub request attempts by command, and
`awk -F'\t' '$3 !~ /^304 |refused$|^error$/ { split($3, c, " "); spent[c[2] "\t" $1 "\t" $2] += c[3] == "" ? 1 : c[3] } END { for (k in spent) print spent[k] "\t" k }' <hour>.routes | sort -rn`
sums the points its charged ones spent by quota bucket, command, and route. Each upload is queued independently under
`$XDG_STATE_HOME/quest/records/quota` until Kixel Quest takes it, through
an outage or a 503, and dropped after a week. A 403 drops that upload, and a 401
stops posting until `quest login` signs in again.

With host metrics on (`quest setup --host-metrics`) and `QUEST_INGEST_URL` and
`QUEST_INGEST_TOKEN`, or `ingest.json`, naming an ingest server and this host's token for it, each
flush also posts the `host-runs/` (gated command runs and agent admission waits)
and `cache-savings/` entries logged since the last to `/ingest/host-metrics`, as
`HostMetricsUpload` in `packages/core/src/core/host-metrics.ts` defines, with
only the `spec` fields Node reports on every OS and no rollups or cache scrapes,
which only an older `quest` sent. Cache savings include each unit’s cache lookup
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
never moves its sessions; the legacy Kixel Quest Worker, which predates it, is
posted the upload without it. Such a fork review reads its PRs under the name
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
using that credential until it changes. An ingest rejection keeps the
production Worker backlog queued. For other rejected uploads, a flush drops
the pending stops if the credential used for the upload is still current.
Any other failure keeps them queued, and the next stop says so once. A failing
repository retries on the first flush after its backoff, which starts
at one minute and doubles up to six hours. A flush checks for a missing token-max again on the next pass.

After a repository's records, and only while the person's transcript consent holds (on ingest, while `quest setup --decisions` holds), a flush posts the decisions its sessions put to a person to Kixel Quest's
`/decisions` as `{"decisions": [...]}`, each a `DecisionRecord` from `quest/core`, checked with `parseDecisions`
first and split into posts under its 1 MB limit. Each answer to a blocking question in a session's transcript on
this host is one decision, keyed by the session and its place there, so a resend replaces it: the asking session's
role, harness, and main model and effort; its category, from the skill that asked and the words the question uses;
whether the pick agreed with the recommendation (a typed "whatever you recommend" included), took another option,
or was typed instead; and the minutes the person took. It names the one PR its question or header links by URL, if
that PR is among those read; otherwise a coordinating, merging, advising, or auditing session's names none, and
another role's names the PR the branch the session was on when the person answered heads from the session's own repositories, opened by the answer and open when the session reached that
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
as a failed upload does, sending records and decisions again. Any other refusal, a token refusal included, or a
transcript quest cannot read for decisions, drops them and is said once, without holding back the records or
refusing the token. Kixel Quest keeps only the decisions of people who can push to their repository, and the next
stop says once when it left some out.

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
```

The curated views join and deduplicate the raw tables: `v_quests` (each
repository's latest quest tree), `v_claims` (each quest's live claim),
`v_milestones` and `v_burndown`, `v_open_prs`, `v_landed` (PRs merged on
GitHub or landed by the trusted merge queue, with the head the queue tested),
`v_pr_review_coverage` (which landed head a passing review names),
`v_pr_cost` (spend by role plus the spend of later `## Caused by` fixes),
`v_pr_benchmark` (tokens, observed CPU, measured and unknown time, and risk
for the current PR head), `v_pr_review_rounds` (individual reviewer rounds),
`v_model_cells` (cost, review rounds, first-round findings, and 7-day
escaped-bug rate by size, role, model, and effort), `v_escaped_bugs`,
`v_host_health`, `v_sessions`, `v_priced_sessions` (sessions with whether
their price is complete), and `v_session_pulls`. The dashboard's Models tab
reads one row per PR from `ui_writer_pulls` (the writer that ran, its A/B
assignments, lifetime cost with later fixes, hand-backs, and mature 7- and
28-day escapes), `ui_reviewer_pulls` (each reviewer seat's cost, finding
outcomes, unique catches, and missed escapes), and `ui_pr_coverage` (each
landed PR's sessions by host). A query may read the raw
tables too, which read deduplicated as well. Queries run as a read-only
ClickHouse user limited to 10 seconds, 1 GB of memory, and 100,000 result rows.
The `transcripts` table holds the session transcripts hosts upload, one line
per row, which every query token can read and which never expire. A session
can outgrow those limits, so read it a page at a time by `(file,
byte_offset)`, and bound a search by `repository_id` and `session`, as the
table's comment in `quest query --schema` shows.

Server administrators run `quest sync-tree <owner/repo>` on the visibility server once per repository before
webhook cutover. It reads the server's GitHub App and ClickHouse environment to seed the default branch's quest
tree and root `flake.lock` pins, latest stable release, open issues, open PRs, and upstream claim refs that did
not land. Enable Issues read permission and issue and release events on the App first. Rerun the seed for existing repositories. The dashboard leaves the
import count unknown until the complete listing arrives. Repositories with no branches still seed their issues.

### Engineering dashboard

Set both `CF_ACCESS_TEAM` and `CF_ACCESS_AUD` to serve the dashboard at `/`. Without them the
dashboard is disabled. Cloudflare Access protects the page, assets and named read-only reports.
The browser never needs a SQL token. Keep the Access policy separate from machine routes.

Overview compares complete UTC days and shows current repository status. Select a count for details,
or open Quest log for milestones. Watch shows PR waits and recent session records. Pipeline distinguishes
fresh queue polls from inferred membership. Models shows cost and quality by role, size and effort.
Performance separates host samples, sender heartbeats, GitHub limits and cache sources. Sources lists
ingestion times and the searchable ClickHouse catalog. Detailed reports run on demand.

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
[`packages/server/src/main.ts`](packages/server/src/main.ts) lists, and `kixel-quest-backfill`, the one-time import
of the legacy Worker's R2 store.

### Typed messages

`quest messages` prints the messages a person typed to agents on this host
since `--since` (a local `YYYY-MM-DD`, by default 7 days ago), oldest first,
for a periodic audit of what agents keep getting wrong. It reads every
repository's sessions and prints only the entries of the checkout it runs in;
`--all` prints every repository's. Outside a checkout whose origin is on GitHub
or Kixel Quest it exits 2 and asks for `--all`. It notes on stderr how many
other repositories it dropped entries of, and how many of those are directories
no origin names, since they may hold this repository's sessions:

```console
$ quest messages --since 2026-11-10
2026-11-10T17:39:10.552Z claude kixel-ai/quest 5f0c2a7e-9d3b-4c1a-8e6f-2b7d4a9c1e03
  quest-run
```

Each message shows its time, harness, repository (the checkout's `origin` on
GitHub as `owner/name`, compared without case, else its
directory; a removed worktree under a checkout's `.worktrees/` or
`.claude/worktrees/` takes that checkout's, one T3 Code removed takes its
project's; a Codex session in a directory no GitHub origin names takes the
GitHub repository of the origin Codex recorded, if any), and session, then
its text. It also prints each
answer a person gave an agent's blocking question, such as Claude Code's
`AskUserQuestion` or Codex's `request_user_input`, marked `answer` with the
skill the session last ran, then the question, the options the agent marked
`(Recommended)`, and what was picked or typed instead. These come from each
harness's own log, T3 Code's sessions included, since only it keeps the
options. `--json` prints an array of `{kind: "message", time, harness,
repository, session, text}` and `{kind: "answer", time, harness, repository,
session, skill, header, question, options, recommended, picked}`. Besides the
questions answers reply to, it prints no agent reply, tool call or output,
harness reminder, or prompt an agent or scheduler wrote, and tells them apart by the sender each source records, not by
wording. T3 Code records whether a person or an agent created each message, so
the sessions it drives are read from its state (`$T3CODE_HOME`, or `~/.t3`)
and nowhere else. Other Claude Code sessions count the turns Claude Code marks
as a human's, with its reminders dropped and a slash command spelled as typed;
other Codex sessions count the content Codex marks as the user's (before 0.162,
which marks none, the parts but its environment, shell commands, and AGENTS.md instructions),
outside headless (`codex exec`) and sub-agent sessions. A log or record in a
shape it does not know, in any repository, fails the command rather than being
skipped. Output goes to
stdout only; nothing is stored or posted.

## Headless agents

Coordinators dispatch entries from `quest`'s ranked lists through async
worktree delegation (`delegate_task` with `isolation: "worktree"`) whenever it
can set the entry's provider, model, and effort, else as native subagents on
the same harness, else through `quest agent`.

For each new delegated or native start, iterate, or review session, the
coordinator puts a filled-in command like this first in the brief. The child
runs it as a standalone command before working:

```sh
quest records route --size M --harness claude --model claude-opus-5-5 --effort high --passed codex/gpt-6.3-astra/medium=logged-out
```

The command records routing for the child session identified by the harness.
Claude Code and Codex need `quest setup` and a Quest with `records route` on the
harness's hook `PATH`. A dev shell can put an older pin first. Launch the
harness with the routing-capable Quest first on its `PATH` (see
[Claude Code checkouts](#claude-code-checkouts)).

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

`quest agent` runs one headless agent turn per `start` or `resume` on the agent
CLI's own login, so a session can start the other vendor's agents, which its own
sub-agents cannot run, with one command whose arguments name the whole launch:

```sh
quest agent start --harness claude --model claude-opus-5-5 --effort high --permission-mode auto .worktrees/foo "/quest-start quest/m0/foo.md"
quest agent wait .worktrees/foo
quest agent start --harness claude --model claude-opus-5-5 --effort high --permission-mode auto --size M --quest quest/m0/foo.md --quest quest/m0/bar.md
quest agent resume --harness claude --model claude-opus-5-5 --effort high --permission-mode auto .worktrees/foo <session> "Take the recommendation."
quest agent stop .worktrees/foo
quest agent stop --all
quest agent admit [--try]
```

`start --quest <path>`, repeatable, replaces `<worktree> <prompt>`: in the given
order, it creates each quest a checkout at `origin/HEAD`, named as `quest start`
names the claim's (enforcing the free-disk floor, and pruning when short, as `quest worktree
create` does), and queues `/quest-start <path>` (`$quest-start` for Codex) there,
at the quest root's place below the repository root. Every path must be a quest
at `origin/HEAD` with no checkout yet, checked first; the first failure stops
the batch, and turns already queued keep running. A batch shares one harness,
model, effort, and routing. Wait on each checkout with `quest agent wait`.

`--effort` takes any level the CLI does except `max`, which costs about as much
as a stronger model at a lower effort without matching it; `quest review`
refuses it too.

`start --size <size>` records what the session was routed for, which its record
carries to Kixel Quest: the size whose list ranked the entry (`quest unblocked
--json`'s `size`), the entry, `--arm` and `--cohort` when it runs a writer A/B
arm, and each entry an earlier routed start of that size in the same worktree,
on the branch it has checked out now, fell past because its CLI was missing or its session was logged out or at its usage limit,
those that fell ahead of the entry when it fell itself before. A turn in the
worktree that finishes, a resume included, clears that list. `quest review`
records the same for each reviewer seat it opens a session for, naming the
review level whose ladder seated it and each model ranked above it that was
passed over.

Codex starts and resumes only in a checkout registered by `quest worktree create`,
on a host where `quest worktree run` can supervise it (macOS, or Linux with a
systemd user manager).
Ownership and host support are checked before any agent state is written. Each turn uses
the same lifecycle as `quest worktree run`: restore the reservation before the
turn, then release it and prune declared scratch after the agent and its
remaining descendants exit. Source changes and the session remain available
for resume, including after a decision pause or failed turn. Reinstall or rebuild
pruned dependencies when the next turn needs them. Claude and Antigravity
(`agy`) run in any checkout; when it is registered with `quest worktree`,
worktree supervision is available, and (for Claude) no Claude Code session
hooks own it, each turn uses the same supervised `quest worktree run` lifecycle
(restoring before starting, holding the checkout while the turn and its
descendants run, and releasing declared scratch while keeping `.tmp/`). Codex desktop threads use the
desktop app's native archival instead.

A queued turn first waits until the host can carry one more agent, before
claiming the worktree, and a coordinator runs `quest agent admit` itself, never in the
sub-agent, before each start or resume of a delegated or native sub-agent. The host has room while
its available memory, as `quest gate` reads it, still leaves one command's
budget after taking one budget for every agent admitted in the last 5 minutes:
an agent adds no gated work until its first build, and three quarters of those
that build at all reach it by then. On macOS, with no such agent, the next one
starts whatever memory `vm_stat` reports, as the gate's idle head does. An agent `start` or `resume` runs stops
counting when its turn ends. On Linux, where the gate runs commands in the
user's `background.slice`, admission uses that slice's budget for the agent's
builds. A full slice holds agents back even when the host has memory free.
The coordinator's private scope cap does not constrain those builds. With memory to
spare, an agent still waits while the gate's queued CPU charges exceed 2 CPU
budgets and the head of its queue has no room beside the commands running, so
builds already queued drain first; a queue waiting only for memory, with CPUs
idle, does not hold agents back.

`quest agent admit --try` claims one slot and exits 0 if there is room. Otherwise
it prints `quest: busy (memory)` or `quest: busy (queue)` to stderr and exits 3
without waiting. A coordinator can then run one blocking `quest agent admit` in
the background. Both modes exit 128 plus the signal number when interrupted,
2 for invalid arguments, and 1 for other failures.

Admission only delays the next agent: none already running is paused or
stopped, and `quest agent stop` ends a turn still waiting.

Options go before the worktree, and the prompt or message follows it, so text
starting with `-` is never read as an option. The agent runs in the worktree
with the user's environment minus the coordinating session's harness variables
and credentials (keeping `CLAUDE_CONFIG_DIR` and `CODEX_HOME`), secret-manager
tokens, and any `quest gate` admission, priority, or stage, so it uses the CLI's stored
login rather than the session's. `--permission-mode` is Claude Code's
permission mode, Codex's sandbox mode, or Antigravity's `--mode`
(`accept-edits`, `auto`, `plan`) or `dangerously-skip-permissions`; the agent
cannot prompt. Each
repository's running agents are recorded in a user-only directory under
`$XDG_RUNTIME_DIR` (or the temporary directory), which `quest agent stop --all`
deletes after stopping them and letting each running `quest agent wait` report its turn.

The turn runs in a detached `quest` process, so it outlives the command that
started it: a harness ends a background command after a fixed time, such as
Claude Code's two hours, and an agent's turn can take longer. `start` and
`resume` check the launch, queue the turn, and return at once, printing the
`quest agent wait` that reports it; they refuse while the worktree's last turn
still runs, and inside a `quest gate` or `quest worktree run`, which would end
the detached process with its command. `wait` blocks until the turn ends, then
prints the last 64 KiB of the turn's stderr, `session <id>`,
`outcome finished|failed|limited|logged-out|stopped`, a blank line, and the
agent's final reply. Ending a `wait` leaves the agent running, so a coordinator
whose harness ended it waits again. A `wait` after the turn ended reports it
again, and one already following a turn still reports it once the next `start`
or `resume` in the worktree retires it. `wait` exits 0 when the agent finished,
3 when its account hit a usage limit or ran out of credit, 4 when the CLI is
logged out (printing its login command), 2 for invalid arguments, 128 plus the
signal number when interrupted, and 1 otherwise, so a spawn can skip a harness
that cannot run. A Codex turn whose config routes it through a gateway or custom
provider is stopped and reported `limited` at the first 429 Codex gives up
retrying, rather than left to sleep through the pool's `Retry-After`. `stop`
signals the agent, or ends a turn still queued for admission, and waits until
its turn has reported.

The agent CLI runs from its absolute path on `PATH`, skipping relative entries,
so a worktree can never supply its own `claude`. It also runs with only
`PATH`'s absolute entries, so it never finds a program it starts by name, such
as `node`, in the worktree. On native Windows
the lookup tries `PATHEXT`'s program and batch extensions, a batch shim such as
npm's `claude.cmd` runs through System32's `cmd.exe` with its arguments
escaped, `NoDefaultCurrentDirectoryInExePath` stops Windows' implicit search of
the working directory, and `stop` ends the agent's whole process tree at once,
since Windows has no `SIGTERM`.

## Prunable local checkouts

The experimental `quest worktree` commands release a checkout's disk by deleting
its declared scratch in place. They only operate on Git worktrees they create,
except `prune --all`, which also removes other tools' finished ones. Claude Code's
checkouts are Quest's own once you opt into its hooks (see
[Claude Code checkouts](#claude-code-checkouts)).

Give an explicit reservation in bytes, covering the checkout, the module stores
its submodules clone, and its expected build output. Measure representative jobs
before choosing it. Creating a checkout fails unless the
filesystem has that much free space beyond the floor below; restoring one checks nothing. Nothing accounts for the other checkouts'
expected growth, so builds that run at once can still fill the disk and fail
with `ENOSPC`, and nothing enforces filesystem quotas against arbitrary
writers.

```sh
quest worktree create example --reserve 3000000000 --scratch node_modules dist
quest worktree run example -- sh -c 'just install && just test'
quest worktree status
```

Creation prints JSON with the ID and the detached, locked checkout path under
`.worktrees/`, and records the `--scratch` paths. It refuses unless the
filesystem's free space covers the reserve plus a floor of 5% of the
filesystem, at most 20 GiB; when it falls short, creation first runs `quest
worktree prune` and names the bytes free and reclaimed in its refusal. Run
`quest worktree prune` yourself for routine cleanup. Quest never runs `mise trust`: mise trusts a whole
directory by path, which a checkout later switched to a contributor's head would
keep, so trusting a checkout is left to you. Names are unique per
repository; the other commands take a checkout's ID, name, or path (use the ID
or path where several repositories share a name). `run` restores a released
checkout, runs the command there, and once it exits kills any descendants it
left behind. The command gets Quest's environment without Git's
repository-location variables, such as `GIT_DIR` and `GIT_INDEX_FILE`, which a
Git hook would otherwise point at the repository it ran in; `-c` config is kept. When no other run, nor a Claude Code session holding the checkout (see [Claude Code checkouts](#claude-code-checkouts)), remains, it releases it: the
declared scratch is deleted and the checkout keeps only its source. Put a whole
job, such as an agent session or a script that installs, builds, and tests, in
one run, since the next run starts without scratch.

On Linux, `run` owns processes through a systemd user scope per run, so it needs
Linux 5.14+ with a systemd 254+ user manager and unified cgroup v2, and fails a
run whose scope its user manager has not started within 60 seconds. On macOS,
which has no cgroups, `run` tracks the command's processes two ways. It polls
`ps` every 250 ms and holds every child of a process it holds and every member
of a process group one of those leads, even once orphaned, which covers tool
commands that Codex starts in sessions of their own. It also sets
`QUEST_WORKTREE_RUN` in the command's environment, which descendants inherit,
and when it stops the run it reads every process's environment and holds each
one that carries the variable. A process escapes only by clearing its
environment and then leaving its group and losing its held parent between two
polls. To stop the run, `run` SIGSTOPs everything it holds until a pass finds
nothing new, then SIGKILLs it, so no process it holds forks its way out. The
command keeps Quest's terminal and process group, so a terminal's Ctrl-C
reaches it directly. Quest forwards any other signal to the processes it holds
in that group, and kills the rest once that group has stopped. The tree is saved
under the worktree registry's `scopes/` directory so that a crashed
supervisor's run can still be found and stopped. Other hosts fail.


On Linux, `run` handles signals as the gate does there: SIGINT, SIGTERM, or
SIGHUP reaches every process in the run's scope, the run waits until the scope
is empty, and a second signal kills everything at once. A run inside another
Quest scope, such as a gate's, binds its own scope to that one, so the
enclosing owner's kill stops it too, and leaves a repeated signal's kill to
that owner: it may be the copy of SIGTERM that Just forwards.
Work handed to another service manager, such as `systemd-run` or a container
daemon, escapes the scope. If the supervisor itself is killed, its command keeps
running and its scratch is kept; the next `quest worktree` command drops the run
once its scope is empty and then releases the checkout. `status` lists each
run's scope, with the reason a run it cannot inspect is kept until an
inspection succeeds. `quest worktree stop example` kills what crashed
supervisors left in their scopes, waits until they are empty, and so releases
the checkout; it leaves runs whose supervisor is alive to that supervisor.

Release deletes only declared scratch, and refuses a path that Git does not
ignore, that holds tracked files or another repository or worktree, or that is reached
through a symbolic link; links at or inside scratch are removed, never followed.
Missing paths are skipped, so release can be rerun. The checkout, its Git state,
and untracked files stay in place. A failed
automatic release is recorded on the checkout, which stays recorded as active. To manage a
checkout by hand, stop its unsupervised work first:

```sh
quest worktree release example
quest worktree restore example
```

`release` refuses while supervised runs are live. `restore` marks the
checkout active again, with no free-space check; then reinstall or rebuild its scratch, for example with
`just install`.

Once a checkout is finished, remove it and its record:

```sh
quest worktree remove example
```

To reclaim disk from idle checkouts:

```sh
quest worktree prune
quest worktree prune --all
```

`prune` removes every checkout released at least an hour ago, so a subagent's
parent can still read its kept `.tmp/`, with no supervised run, no live Claude
Code session, no process of this user working in it, and no `quest agent` turn
queued or running there, as `remove` does, keeping each `remove` refuses, and prints
`{removed, kept}` with each kept checkout's reason. `--all` also removes the
repository's other linked worktrees, such as another tool's, that no tool has
locked, no process of this user works in (Linux and macOS), whose files are
clean with no initialized submodules or operation in progress, and whose `HEAD`
and private refs, such as `refs/bisect/`, `origin/HEAD` or a merged PR holds.
Release deletes the declared scratch at once. An hour later a prune, by hand or
by a creation short of space, may remove the checkout, which deletes its other ignored files too, such as `.tmp/`,
and keeps only what `remove` refuses to lose: modified or untracked files and
commits no ref or merged change holds. `restore` a checkout within the hour to
keep it. `quest agent wait` still reports a finished turn whose checkout was
pruned. Hosts other than Linux and macOS prune nothing automatically.

`remove` checks files and commits recursively before deleting a checkout. It refuses while supervised runs are live, and refuses
modified or untracked files and any commit, at `HEAD` or under the checkout's
own refs such as `refs/bisect/`, that no branch or remote-tracking ref
reaches. A squash-merged change leaves its commits unreached, so they count as
preserved only when the GitHub upstream that holds origin's claims has a merged
PR whose head is that commit or descends from it, as when `quest land` merged
the base into the head; other commits need no forge or token. Every ignored
path is build output that removal deletes, declared as scratch or not, except
one holding a nested repository or worktree, which it refuses. Only then does
`git worktree remove` delete the checkout. A checkout already
removed with `git worktree remove` only drops its record, as with `release`.
New checkouts initialize their submodules recursively before returning. Restoring
one preserves its existing submodule pins and local work. Creation verifies any
new module tips not reached by remote-tracking branches (such as SHA-fetched
pins or cloned tags) against origin and records them under
`refs/remotes/quest-pins/`, outside origin's branch-prune namespace. Removal also checks
submodules' files and every module store, including deinitialized ones;
commits at their HEAD or refs must be reachable from a remote-tracking ref,
since module stores and their local branches are deleted with the checkout, and
a module store must have no linked worktrees of its own.
Scratch paths inside submodules use that submodule's ignore rules. Only after
those checks does removal use the force Git requires for submodules.
A failed creation stays recorded until its partial checkout is inspected and
removed, then `release` drops its record. Unlock it before removing it; Git
requires `--force` for submodules, so preserve their files and commits first. Records live in
`$QUEST_WORKTREE_HOME`, or `$XDG_STATE_HOME/quest/worktrees` (default
`~/.local/state/quest/worktrees`). The registry lock of a process that exited on
this host is reclaimed and a live one is never stolen; one held from another
host fails at once, naming its path to remove once that process is gone. This initial interface refuses unknown or changed checkout ownership.

### Claude Code checkouts

Quest's worktree hooks for Claude Code are an opt-in each user installs in their
own settings, so they apply in every repository that user opens and no
repository forces them on its contributors:

```sh
quest setup --worktrees
```

It adds `WorktreeCreate`, `WorktreeRemove`, `SubagentStart`, `SubagentStop`,
`SessionStart`, and `SessionEnd` entries running `quest worktree hook` to
[`quest setup`](#configure-your-agent)'s other changes, replacing worktree
entries pasted from an earlier README. Rerun `quest setup` after upgrading to
pick up new events; `--no-worktrees` or `--remove` takes them out.

Only one hook can manage Claude's worktrees, so remove any other
`WorktreeCreate` or `WorktreeRemove` hook first. `quest` must be on the `PATH`
Claude Code runs hooks with. Start Claude with `nix develop --command claude`
if the dev shell provides the Quest version its hooks need. When an older pin
comes first, prepend the directory with the current Quest after entering the
dev shell. For example, if the current Quest is in `~/.local/bin`:

```sh
nix develop --command bash -c 'export PATH="$HOME/.local/bin:$PATH"; exec claude'
```

For `claude --bg` and agent view, that is the
environment of the shell that started the session. The hook then creates every worktree Claude makes
in the repository: for `--worktree`, `EnterWorktree`, isolated subagents and
workflow agents, background sessions, and `claude remote-control --spawn
worktree`. Claude no longer copies `.worktreeinclude` files into them.

Each is a `quest worktree` checkout under the main checkout's `.worktrees/`,
named as Claude names it. Like Claude's default, it starts from the remote's
default branch as last fetched (`origin/HEAD`), or from the session's commit
when that is unknown; Claude's `worktree.baseRef` setting no longer applies.
For `--worktree '#123'` or a pull request's URL, Claude names the worktree
`pr-123`, and the hook fetches origin's `refs/pull/123/head` (or GitLab's
`refs/merge-requests/123/head`) into `origin/pr/123` (or `origin/mr/123`) and
starts there, refusing a number origin has both refs for at different commits.
The hook sees only the name, so `--worktree pr-123` gets that request too, and a
number origin has no request for starts from the default base instead of
failing. With only a name to go on,
it declares the main checkout's top-level ignored entries as scratch, except
`.worktrees/`, `.claude/`, and entries holding a nested repository, and
reserves the main checkout's disk usage without `.git` and those checkouts, plus
its submodule stores, which the new checkout clones again.

A subagent's checkout is released when the subagent finishes or stops to wait
for an answer, and restored when it resumes, with a note telling it to
reinstall its scratch. That release keeps `.tmp/`, the guide's workspace, so
the parent can read the reports and logs a stopped subagent left there;
removing the checkout deletes it. Claude names an isolated subagent's worktree for its
agent ID, and a workflow agent's for its workflow run, so the hook binds a
workflow agent's checkout to the first subagent that starts in it, the workflow
agent itself. Another `SubagentStop` hook that keeps a subagent running defeats
this: Claude continues the subagent without a `SubagentStart`, so it works on
without its scratch until it reinstalls it. Quest's own refusal, for a gate the
subagent left running, keeps its checkout instead.

A session's checkout, from `--worktree`, `EnterWorktree`, a background session,
or remote control, is held by the session that created it and by each session
that starts in it, and released the same way once the last of them ends, except
when `/clear` starts a new session in its place. A session that held it restores
it on resuming, as does any session starting in it, with the same note. A background session that sits idle never
ends, so its checkout stays held. Claude Code gives `SessionEnd` hooks at most a
minute, which the entry's `timeout` asks for; a release cut short or failed
leaves the checkout reserved with the failure in `quest worktree status`, until
a session starts in it or `quest worktree release` finishes it.

Claude never removes a subagent's or workflow agent's checkout itself, so
remove a finished one with `quest worktree remove`, which also recovers one
whose session crashed. When Claude removes a session's checkout, through
`ExitWorktree`, leaving a `--worktree` session, or remote control ending a
session whose checkout has no changes, `quest worktree remove` decides: a
checkout holding unpreserved work is kept. `claude rm` never removes one: it
keeps a `claude --bg --worktree` session's checkout, and refuses to remove a
background session whose checkout it entered, saying the worktree is locked by
something else. Don't unlock it; run `quest worktree remove` on the checkout,
then `claude rm` again.

## Work with your agents

Open this repository in Claude Code or Codex. The binary carries the skills;
a repository installs only a stub per skill, so the version you pin decides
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
| `quest-run` | Orchestrate a project from one session: start ready quests, auto-merge clean write-access PRs (pausing for external contributors, release PRs, agent-instruction/merge-gate edits, untracked feature/API PRs, open or disputed decisions including `AFK (unsure)`, and verification/review gaps), and settle what quests and drafts wait on you, in a loop until only your decisions remain. Pass `afk` / `afk soon` to run under `quest-afk` from the start; remaining args such as `m0`, or `prs` to start none, narrow only which quests start; PR work always covers every open PR. |
| `quest-yolo` | Run `quest-run` with `/quest-start`, `/quest-iterate`, and `/quest-review` workers spread across this machine and reachable T3 linked environments, scheduling by `## Hosts` OS constraints, each host's models, host capacity/placement rules, and remote `quest agent admit` (falling back to 1 task/host when unavailable) while keeping questions and merges local. Arguments matching a linked environment's label limit which remote hosts join alongside local, `afk` / `afk soon` runs under `quest-afk` from the start, and remaining arguments act as `quest-run`'s quest filter. |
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

Setup asks on a terminal about two default-off preferences. Use `--reconfigure`
to answer again. Without a terminal, setup leaves unanswered preferences unset.
Flags work with or without a terminal.

- `--decisions` and `--no-decisions` set host-wide consent for decision records
  sent to the visibility server. These uploads default off. With
  an ingest token configured, a flush keeps
  transcripts local.
- `--host-metrics` and `--no-host-metrics` set host-wide consent in
  `$XDG_CONFIG_HOME/quest/config.json` for uploading this host's gated command
  runs, agent admission waits, and cache savings. Disabling removes pending host
  metrics and their local logs at once.
- `--transcripts` and `--no-transcripts` set consent for the current
  Kixel Quest origin in `$XDG_CONFIG_HOME/quest/login.json`, for transcripts and the
  decision records read from them. Enabling for an
  existing token with uploads disabled requires `quest login --transcripts`.
  An explicit decline is saved in `transcript-declines.json` beside `login.json`,
  so it takes effect locally while a token collection is still in flight.

Explicit flags take effect before any prompt or hook change. If another host
holds a required lock on a shared config volume, setup names the lock and owner
and fails before prompting or changing hooks.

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
`CLAUDE_CODE_SESSION_ID`); `quest usage` and its records match those branches to
PRs too.
`quest setup --worktrees` also installs Claude Code's
[worktree hooks](#claude-code-checkouts).

The rules a program can check are enforced instead of read. A `PreToolUse`
hook on shell commands and question dialogs denies, with the rule as the reason:

- a `git push` whose refspecs lack a `:`;
- a force-push, `git rebase`, or `git pull --rebase`, unless the command
  starts with `QUEST_USER_ASKED=1` because the user asked for it;
- killing processes by name with `pkill` or `killall`, which can hit sibling agents;
- loading the CPU with `stress` or `stress-ng`, which starves sibling agents;
- a question dialog, Claude Code's `AskUserQuestion`, Codex's
  `request_user_input`, or Antigravity's `ask_question`, with a question of two
  or more options none of which ends with `(Recommended)` (for `ask_question`,
  whose own tool description puts the mark first, starts or ends with it).

It never runs on file reads or edits.

Antigravity gets this `PreToolUse` check, running `quest hook --agy` on
its `run_command` and `ask_question` calls, since
its hook output can only allow, deny, or ask. It blocks in every writable
mode, `--dangerously-skip-permissions` included. Antigravity runs a call whose
hook fails, so `quest hook --agy` denies the call instead, naming why; only a
`quest` missing from its `PATH` lets calls through unchecked. Its `SessionStart`
and `Stop` hooks keep where each conversation started and the branch it
reached, and queue its record, which `token-max` prices from the
conversation's transcript.

For Claude Code, `Stop` and `SubagentStop` hooks refuse to end an agent's turn
while a `quest gate`, `quest agent start`, `resume`, or `wait`, or `quest wait` command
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
since losing one loses a whole build, but never by another agent's turn or wait. Claude Code lists a command
only while it runs, so the refusal ends with the command. When a turn,
subagent, or session ends, Claude Code's, Codex's, and Antigravity's hooks
queue the session's [record](#session-records) and start a flush.
For a standalone `quest records route`, `quest implementer`, or `quest review`
call, Claude Code's `PreToolUse` hook appends the calling agent's ID as a
hidden `--claude-session` argument. The hook cannot see the `PATH` Bash will use,
so a bare `quest` call also gets a `quest hook --pin` prefix, which the hook's own
Quest runs inside Bash. If the Nix pin Bash resolves lacks the argument for that
command, the call fails and names the pin: run the current Quest by full path,
such as `~/.nix-profile/bin/quest review`, or update the pin with
`nix flake update quest` and reload the dev shell. The prefix means a Bash
permission rule such as `Bash(quest review *)` needs fresh approval for a bare
`quest`, while a full-path call keeps matching.
Codex's trusted `PreToolUse` hook checks the literal routing arguments, saves
them under the session ID from the hook event, and replaces the command with
a confirmation.

`quest context` still prints these rules, under a last `Checked` section that
the hook leaves out, for agents without it.

`quest` must be on the `PATH` the agent starts with, as for the worktree
hooks. Codex asks you to trust the hooks once, and after each upgrade that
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
losing your plans. The binary carries the skills, your tool manager (mise or nix)
pins its version, and your repository's instructions stay yours. Quest supports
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
