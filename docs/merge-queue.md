# Watch the merge queue with quest-land

Build the internal watcher with `nix build .#quest-land`. From a checkout with
a GitHub `origin`, run one process per base branch. Pass `--base` to override
the repository default. Keep the App key and the state directory private.

```sh
QUEST_LAND_KEY=/run/credentials/quest-land/key result/bin/quest-land --app-id 1039466
```

Sections:
[Transient infrastructure failures](#transient-infrastructure-failures) ·
[Dependabot pull requests](#dependabot-pull-requests) ·
[Stop and restart](#stop-and-restart) ·
[Alerts](#alerts) ·
[Regenerated files](#regenerated-files) ·
[Quest links](#quest-links) ·
[Emptied grouping epics](#emptied-grouping-epics) ·
[Landing checks](#landing-checks) ·
[The watcher's own queue](#the-watchers-own-queue) ·
[Signals that hold a head](#signals-that-hold-a-head) ·
[This repository's queue](#this-repositorys-queue)

The watcher polls GitHub's merge queue when the base has a `merge_queue`
rule. Otherwise it runs [its own queue](#the-watchers-own-queue). It reads
the rules again each full pass. GitHub's queue needs App writes to contents,
pull requests, merge queues and actions, plus read access to checks and
statuses. The actions write permission dispatches native bisect workflows. A
push that carries workflow changes also needs workflow write.

It runs full passes every 60s on GitHub's merge queue and when the own queue is
idle. While an own-queue candidate build is active, it adapts to 5-10s (backing
off on low API quota) using lightweight ETag-revalidated check reads between 60s
full passes. Each full pass refreshes
the base's rules, reads open PRs and their merge queue removals since its last
pass, and comments once on each PR the queue dropped, naming GitHub's
reason. For a failed or timed-out `merge_group` build, it finds the PR's last
merge group's runs (branch `gh-readonly-queue/<base>/pr-<n>-<base-sha>`) and
quotes each failing job, its failed step, and the tail of that step's log; at build
concurrency 1 a group holds only that PR, so the failure is its own. A merge,
and the App's own removals, get no comment.

The watcher records each drop and the build log in its state directory.
A writer's push, a hold or a manual removal ends the pick. For a conflict
or a dangling quest link, the watcher tries a base merge with `quest resolve`
and `quest check --fix`. It retries an unchanged head once per pick for a
recognized runner setup failure, a runner shutdown mid-step, a
[transient infrastructure failure](#transient-infrastructure-failures), or a timeout
where every job was still waiting for a runner. If a job started and ran out
of time, the watcher hands the PR back. When the same runner has setup
failures on two different PRs within 30 minutes, the watcher pauses taking new
dropped PRs for 30 minutes. Requeues already in progress continue.

A shutdown counts only when GitHub's jobs API shows every failing job
concluded `failure` with a `cancelled` step and no failed step. A job stopped
by `timeout-minutes` concludes `cancelled` instead, so it is handed back, as is
a build where any job has a failed step. The log is not trusted for this, since
the PR's code writes to it. A PR can also kill its own runner, so a mid-step
shutdown never pauses recovery, and a second failure hands the PR back.

### Transient infrastructure failures

A workflow vouches that infrastructure, not the code, failed a step by having that
step print this line, alone and unindented, before it exits nonzero:

```text
QUEST_TRANSIENT_INFRA: <reason>
```

Without it, the watcher recognizes these errors at the start of a line of the
failing step's log, after any `quest test` unit prefix:

- Nix's `error: unable to download` for a binary cache's `.narinfo`, `.nar` or
  `nix-cache-info`, on HTTP 401, 502, 503 or 504 or a failed connection. Its
  `warning:` lines are requests it retries, so they never count.
- Nix losing its connection to its daemon or remote store.
- A fatal `mbx[error]` with one of those statuses or a dropped connection.
- `mkdir` finding a directory an earlier job left in the runner's `_temp`.

Every failing job must report one. Where `quest test` names failed units, so must
each unit, unless the step prints the marker itself, outside any unit's output. The unchanged head is retried once per pick, at least a
minute after the drop, keeping its review; a second failure hands the PR back.
These failures never count against the runner.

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
failed attempts at least a minute apart. A GitHub outage (a 5xx, a rate limit
or a failed connection) is retried every minute and never counts as one.

The watcher also files the merge branch's red release-gating
suites, keeping its state in `red.json`. Each pass reads the last week's
`schedule` runs on the merge branch in one listing, ignores cancelled and
skipped completed runs, and inspects the newest non-cancelled, non-skipped
completed run of each workflow when it failed (plus any previously tracked
in-progress attempt that finishes failed), alongside the newest `in_progress`
run of each workflow (bounding job polls of in-progress runs by `updated_at`
changes and a five-minute fallback interval):
each completed failed job not yet read maps its `quest: <unit> failed` log
lines to the `quest.toml` tests of the revision it ran, naming the failing
suites and the tests their output or junit reports name, a workspace task's
output naming its task. Because failed jobs are inspected before a run finishes,
a scheduled job running a release-gating suite must not rely on job-level
`continue-on-error`. A late-completing failed job is suppressed only when its
`(os, arch)` is unambiguously identified (from `quest: suite-result v1` or
explicit job/manifest constraints) and a newer completed run of the same
workflow on a strict descendant commit that is an ancestor of the base already
verified a green pass on that same `(suite, os, arch)` with no failing,
unattributed, or cancelled sibling job on a compatible platform; path touches
and inconclusive runs still file. Only a test that gates
a release counts, so a `weekly` test, one setting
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
deletes the quest. Each job and completed run attempt is read once, so a restart, or a rescan
after a maintainer deleted the quest, files nothing again, while a rerun's
failed attempt or a later failed run does. A run or job listing GitHub refuses fails
the pass loudly; a revision whose `quest.toml` does not parse, a job log
GitHub no longer keeps, or a failed job that reports no unit, such as one
failing in its setup, is said once and files nothing for it.

When a release-gating suite has a verified earlier pass, the red quest records
the first-parent suspect range for each failing OS and architecture. A passed
job counts even when a different platform failed, provided every reported unit
of the suite passed. The watcher saves pending work with the run attempt,
retries it on later passes, and remembers each platform's streak by its last
green commit for two weeks.

A single commit whose only parent passed gets a clean, draft revert PR.
A first-parent step that brought in a merge stays for manual attribution,
including when a bisect isolates the merge. Longer ranges dispatch
`.github/workflows/bisect.yml` on the failed job's native operating system and
architecture. The watcher records each dispatch before sending it. If the
answer is lost, a restart never resends that range, even if GitHub has yet
to list the run. A matching `quest-bisect` run title confirms the streak.
Without confirmation, a later failed revision can still get a bisect.
An explicit server error leaves the work pending for another pass.
The workflow verifies both endpoints, runs a bounded first-parent
bisect with `quest test --all`, and opens a draft revert only after a clean
reverse merge on a protected base. Flakes, platform errors and conflicts remain
in the quest and are never auto-merged.

On either queue, once a writer's PR lands on the default branch, the watcher
closes the PRs its description [supersedes](pull-requests/supersede.md).
It keeps those it could not close in its state and tries again each minute, up
to three times unless GitHub was down.

## Dependabot pull requests

`--dependabot` requests landing for eligible Dependabot PRs on each full pass of
the watcher's own queue. It is off by default, reads only GitHub (never the PR's
code), and needs no App key or workflow in the watched repository. Leave it off
where a dependency bump deploys a live service.

```sh
quest-land --app-id 1039466 --dependabot --allow '**/Cargo.lock' --deny 'fuzz/'
```

| PR | Outcome |
| --- | --- |
| Open, non-draft `dependabot[bot]` update | Requested once per head |
| Changes `.github/workflows/`, `.github/actions/`, `CODEOWNERS`, agent instructions, or a `--deny` path | Left to a maintainer |
| Changes a Nix file or a lockfile (such as `bun.lock` or `Cargo.lock`) whose packages can run install/build code | Left to a maintainer, unless `--allow` matches the file |
| Makes a major bump, or commits carry no semantic `update-type` (such as flake inputs) | Left to a maintainer, unless `--allow-major` is set |
| Targets a base on GitHub's merge queue, or a base whose `quest.toml` sets `[repo] auto_merge = false` | Left to a maintainer |
| Holds a commit Dependabot did not make, a push by anyone else, comes from a fork, or changes 300+ files | Left to a maintainer |
| Any other author (other bots included) | Ignored |

Both sides of a rename count, and bump size comes from Dependabot's signed
commits (`update-type`). Repeatable `--allow <pattern>` admits matching
lockfiles or Nix files, `--allow-major` admits major and unsized bumps, and
repeatable `--deny <pattern>` overrides `--allow`. No flag allows workflows,
actions, `CODEOWNERS`, or agent instructions.

A request still passes the same gates as `quest pr land` (holds, failed checks,
requested changes, required unresolved threads, unanswered findings, breaking
titles, `quest check` findings); a missing approval refuses nothing, since
auto-merge waits for it. To land a PR the watcher left, review it and run
`QUEST_USER_ASKED=1 quest pr land <pr> <sha> --pick`.

GitHub's merge queue gets no request, since GitHub keeps auto-merge on across a
push without pinning it to the head that was judged. The watcher's own queue
pins each request to its head:

- It requests each head at most once, and never one anybody already queued or
  armed. A head that failed or was dequeued stays out until a maintainer lands
  it, even after a restart, a reopen, or a push back to it.
- A refusal, such as a hold or a failed check, spends nothing. The watcher
  tries again once the PR changes, or within 15 minutes, as after a check's
  rerun.
- On either queue, the watcher turns off a Dependabot PR's request made for an
  earlier head, a person's included. If GitHub's merge queue already took the new
  head for the watcher's own earlier request, as after repairing a person's
  pick, the watcher takes it out. It never touches a request made on the current
  head.

It logs each reason it leaves a head once. `dependabot.json` in the state
directory holds each PR's requested heads until the PR merges.

## Stop and restart

The first `SIGTERM` or `SIGINT` starts one 30-second monotonic deadline for
the entire stop, including the active pass. The watcher stops taking work,
cancels GitHub, App and event requests, and signals the process groups for
network Git commands, background garbage collection and the generator.
Each group gets up to 10 seconds after `SIGTERM` before `SIGKILL`. Groups
stop in parallel while alerts already in flight can finish. A second signal
ends the watcher immediately.

The watcher exits `0` on a stop. If the deadline expires, it reports the
incomplete drain and leaves unfinished work for the next start. Alerts cut
short by the deadline keep their pending record and retry count. On restart
the watcher clears transient files under the state lock and checks the
remote refs against its saved landing. It finishes a push that reached the
base or restores moved heads before checking the candidate again.

Each state file is replaced atomically and flushed to disk. If one is still
unreadable at startup, the watcher moves it to `<name>.corrupt` and warns.
`queue.json` or `dependabot.json` then goes back to its backup, respectively
`queue.json.prev` or `dependabot.json.prev`. A cache (`watch.json`,
`queue-checks.json`, `runner-health.json`, `red.json`, `landing.json` or
`alerts.json`) starts afresh, which can repeat a comment, filing or alert. The
watcher refuses to start when either durable state file and its backup are both
unreadable.

Removal logs, and the records of closed PRs, are deleted a week after their
last write.

## Alerts

`--alert-url <url>` posts a JSON alert when GitHub refuses to let the own queue
put a PR's branch back after a landing that did not happen (`restore_refused`),
which only a person or an agent can clear. It carries the bearer token in
`QUEST_ALERT_TOKEN` or the `alert-token` systemd credential. Routine outcomes
send none: a PR that leaves the queue gets a comment, and a red suite or a
failing landing check gets a quest.

```json
{
  "source": "queue",
  "key": "queue:owner/repo:12",
  "title": "owner/repo#12: GitHub refused to restore topic",
  "repo": "owner/repo",
  "body": "what the queue tried, the heads involved, and GitHub's refusal",
  "url": "https://github.com/owner/repo/pull/12",
  "ref": "main",
  "event": "restore_refused",
  "candidate_sha": "<the unlanded commit the PR's branch is stuck on>"
}
```

`key` lowercases the repository, `ref` is the base branch, and `candidate_sha`
is the PR's head as GitHub shows it. `body` can quote branch names and GitHub's
answers, so treat it as untrusted. The receiver acknowledges with `200` or
`201` and a JSON `{action, threadId}`. The queue never waits for it: anything
else is logged and retried for about an hour, then dropped. `alerts.json` in
the state directory remembers each alert for two weeks, so a restart repeats
none.

## Regenerated files

A repository whose files a command derives from the rest of its tree, such as
Nix hashes from lockfiles, declares them in `quest.toml`, and the watcher
regenerates them with no agent instead of handing a conflict in them back:

```toml
[land.generated]
paths = ["nix/Cargo.nix", "nix/hashes.json"] # the exact generated files, never patterns
command = ["nix", "run", ".#regenerate"]     # argv, run from the root of the merged tree
on_failure_units = ["check-hashes"]          # optional, defaults to []
```

Declare the exact files the command writes. A directory is allowed, but only
for one holding nothing written by hand: a pass may rewrite anything under a
declared path, and the dropped head's review carries onto what it wrote.

Only the watcher can carry a review across regeneration. A base merge made
elsewhere that adds its own edits or symlinks at a declared path needs a new
review, even when the PR's author can push.

Only the base commit defines the command, paths, and failure triggers. When
a merge conflicts only in the declared paths, the watcher takes the base's
side and regenerates those files regardless of `on_failure_units`.

For `failed_checks`, list the exact names of units that detect stale output
in `on_failure_units`. These may include checks the queue runs outside
the manifest. Use `unit` or `unit:member`. For declared tasks, the unit must
be a test and only workspace tests can name a member. A batched failure can
report the test name alone. To catch typos, Quest rejects an undeclared name
one insertion, deletion, substitution, or adjacent swap away from a test.
Distinct numbers and one- or two-letter codes separated by `-` or `_` can
identify parallel checks, so `test-1` and `test-2`, `js` and `rs`, or
`js-check` and `rs-check` can coexist.

The watcher runs the command only if it finds at least one failing unit
across all jobs and every reported failing unit is listed.
With the configuration above, a failed `check-hashes` triggers regeneration
unless another unit such as `lint` also fails. Omit the list or set it to
`[]` to regenerate only on conflicts. After failed checks the watcher
publishes only changed output.

The host must provide
`--generator /absolute/path/to/sandbox` for repositories using this feature.
The executable receives the command as separate arguments and runs it in a
disposable checkout of the merge. It must isolate that directory from host
files and credentials, bound runtime and resources, and stop all children
before returning. Each watcher runs one sandbox at a time. It continues
polling the queue and checks the pick again before publishing the result.
An absent sandbox or a nonzero exit hands the PR back. The comment and the
watcher's log then quote the last lines of the sandbox's output as plain
text, without the directories of absolute paths or known forms of
credentials. A sandbox must print the command's output on stdout and its own
errors on stderr, so the command cannot push those out.
The watcher stages only the declared paths with its own Git index and
writes the commit on the original head and any merged base.

The checkout stays small enough to upload. It has every commit, so
`git merge-base`, `git log` and a flake's `revCount` work, but it has files
only for the merge, its parents and their merge base. A command that reads
the files of an older commit fails, and there are no tags.

## Quest links

When one side finishes or moves a quest, the watcher drops links to the
finished quest and rewrites links to the moved quest in documents the
other side added or edited. It checks Git's rename against the individual
commits so a similar quest added separately cannot inherit a finished
quest's links. A link to a missing quest in an untouched document stays
for `quest check` to report.

A clean base merge keeps its review with or without this cleanup, including
the empty epic removals and link-only conflict resolutions below. Quest
replays the edits from Git objects, using the merged base's settings.
Other hand edits to quest files in the merge need a new review.

## Emptied grouping epics

Separate PRs that each finish one of an epic's last quests pass alone, but
together they leave its unsized README with no child, which `quest check`
rejects. The `quest-land` watcher removes such READMEs unless the base opts
out. GitHub's hosted queue does neither.

```toml
[land]
prune_empty_epics = false # default true
```

Only the base's `quest.toml` counts, never a PR's, so each base opts out on its
own, and one that does not parse prunes nothing. When a merge removes a quest,
the watcher deletes each epic README left with no child that names no size and
owes no `## Waiting`, `## Scheduled`, `## Required` or `## Closes` entry, then
each parent that empties in turn, and drops or unlinks links to them as
`quest rm` does, repeating while dropping those links clears another emptied
epic's last `## Required` entry. A sized README is the epic's final work and
stays, as do the root, the milestones, and a README `quest check` rejects for
anything but its emptied title, such as a misleveled `### Waiting`, even one
`quest check --fix` would promote. The queue prunes each pick before committing
it. A child added before or with the last completion keeps its group. If a
later pick adds a child under a pruned group without restoring its README, the
batch ends before that pick. Its author may need to restore the README.

On a drop for an unsized title or dangling link, the watcher tries merging
the base into the PR. A repair must clear unsized titles and dangling links
and introduce no new quest or manifest findings compared with the base.
The watcher checks an epic repair both before and after regeneration when
settling a conflict in `[land.generated]` files.

That base merge also settles a quest one side deleted while the other changed
only its `## Required` and `## Related` links: the deletion wins, and links to
the quest are dropped. The repair must introduce no new findings, as above. The
watcher's own queue settles the same conflict while it builds a batch, treating
the pick as conflicting when the settled tree has a new finding. Any
other edit to the quest, a move, or a conflict elsewhere hands the PR back.

## Landing checks

A landing check is a workflow that runs on each push to `[repo] merge` and
judges the landing it ran on, such as a benchmark comparing it with its
parent. The watcher files a quest for each landing it found failing.

```toml
[land.landing_checks.kuic]          # lowercase kebab-case; names the quests
workflow = "kuic-landing.yml"       # file name under .github/workflows/
artifact = "kuic-landing"           # the artifact each run uploads
file = "landing.json"               # the report's path inside the artifact
```

The workflow must be a regular file under `.github/workflows/`.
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

## The watcher's own queue

On a base without GitHub's merge queue, the watcher runs a batch-and-bisect
queue of its own: it tests up to `--batch-size` picks (default 8 with
`--method squash`, 1 with `--method merge`) in one
candidate build, lands them together once it passes, and bisects a failed
candidate until one pick fails alone. A clean batch of N costs one build
instead of N, and no build is ever thrown away for a predecessor's failure.
A release-plz PR (head branch `release-plz-*` or `release-plz/*`) always
builds and lands alone, ending any batch before it, so GitHub ties its release
commit to that PR alone.

A sync PR lands as a merge commit even under `--method squash`, since a squash
would cut it off from the history it syncs. A PR counts as one only when its
head is in the repository itself and is:

- `quest-sync/main-to-stable`, into the base's `[repo] stable` (default
  `stable`): a promotion.
- `quest-sync/stable-to-main`, into the base's `[repo] merge` (default `main`):
  a back-sync.

The names come from the `quest.toml` on the base, never the PR's. Any other PR,
such as a fork's under the same branch name, lands as a squash. A sync PR
builds and lands alone, like a release PR. Its commit's parents are the base
and the PR's head, it adds no `Co-authored-by:` trailers, and its branch never moves. When
the repository or the base's rules refuse merge commits, or that `quest.toml`
is malformed, the watcher ejects the sync PR (`merge_refused`) and goes on
landing the others.

The watcher checks the [version preview](github-actions.md#nightly-batches)
when it admits a promotion and again just before each push to stable. A stale
preview or a parse error while reading a workflow that calls `promote.yml`
blocks only that promotion. The watcher reports the reason on the PR and
keeps processing backports.

The base keeps requiring the `quest land` context nobody reports, with the App
as the ruleset's bypass actor, so GitHub never merges a pick itself and the
watcher is the base's only writer outside an admin's emergency bypass.

Its picks are the open PRs whose auto-merge `quest pr land` armed, pinned
to their head, in the order they were armed. It ejects, with a comment, a pick
whose head moved since its pin, that lacks a pin, that has a requested change
or unresolved conversations, a `## Waiting` section (`maintainer_wait`), or
[what only a person may land](pull-requests/own.md#what-only-a-person-may-land)
without their pick (`ask_first`, `breaking`, or `decisions_pending`), or whose
required check failed. It ejects a pick as `unreviewed` if its review failed
or it lacks required review coverage. Only unprotected heads qualify for an
[emergency override](pull-requests/own.md#what-only-a-person-may-land) or an
exemption for a validated sync, installed-bot branch containing only that bot's
commits, parked quest, retirement deletion, or the watcher's own filing. A
review and a person's pick carry to a head the watcher regenerated from the
one they name. Pins, required checks, reviews, conversations, and rulesets
stay enforced, and ruleset rules
it cannot uphold refuse the queue, as does, every pass, classic branch
protection or a ruleset that refuses a direct push without letting the App
bypass it (`current_user_can_bypass` of `always` or `exempt`), since the queue
lands by pushing to the base. The auto-merge `quest pr land` enables only
signals the queue, so its method never decides how the watcher lands;
`--method` does, and both the repository's merge settings and a ruleset's
allowed merge methods must include it, and merge commits are refused on a base
that requires linear history. A pick still waiting on its required checks or
a required approval keeps its place, and one another session holds waits,
armed, until its hold clears.

For an installed bot branch, the push-activity gate has three results. `bot`
means GitHub lists a contiguous bot-only history, `not_bot` means a human push
or an unreadable activity response failed the proof, and `unlisted` means the
current push has not appeared in `/activity` yet. The walk stops at a
`branch_creation` event or when the previous head is already an ancestor of the
judged base. That base check makes rolling bot branches safe across merged
history, including a branch restored after a landing moved it. A `not_bot`
head fails closed immediately. An unreviewed, un-overridden `unlisted` pick
stays outside candidate assembly for up to eight minutes from the server's
`enabledAt` timestamp, then is removed with an activity-lag explanation. A
passing review or a recorded `land unreviewed` override bypasses this wait. The
queue uses the same tri-state for recovery and Dependabot, so an unlisted
refusal is retried without spending its refusal cache. Merged branch cleanup
remains limited to `quest/` branches; bot branches in other namespaces are
never deleted by `quest-land`.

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

Each pass checks picks waiting behind a build or on their own checks, once per
arming, head and base, so a hopeless one leaves the queue without waiting its
turn: one that conflicts with the base is dropped, and one with a malformed
`## Caused by` line is ejected.

Before building an unheld pick, the watcher checks its `## Caused by` lines.
A line that names a culprit needs a recognized finder. After `found by reviewer`,
give the name of the reviewer who found the bug. It also needs a `severity`
(`low`, `medium`, or `high`). The ejection comment
identifies the lines to fix. Edit the description and pick the same head again.

In the daemon's private repository it merges each pick's head onto the one
before it with the quest merge driver, starting from the base, and commits it
as one squash commit titled `<title> (#<number>)`, authored by the PR's author,
with each distinct `Discovered by <name>, as vulnerability <ID>.` line from its
commits, a `Co-authored-by:` trailer for each other author and co-author of
them, and with markers such as `[skip ci]` unbracketed. With `--method merge`, which
allows only `--batch-size 1`, the one pick's candidate is the merge commit of
its head on the base. It pushes the chain to `quest-queue/<base>/candidate`,
which the repository's queue workflow builds on push, diffing against the
chain's merge base with the base; the header of this repository's
`.github/workflows/queue.yml` shows the trigger. A workflow that lists the
picks must follow first parents from the tip to that merge base, since a sync
PR's second parent brings in commits that are no picks. A pick that conflicts
with the base itself is dropped, and one that conflicts only with picks ahead of it is
skipped: later picks fill the candidate up to the batch size, and the skipped
one leads a later candidate, or is dropped once it conflicts with the base
itself. Every push names new
commits, with fresh dates, so GitHub fires a new run for it.

The base's required checks other than `quest land`, reported on the
candidate's tip, decide it. Once they pass, and the base is still the one it
tested, the watcher checks each pick again live: still open, armed with the
same pick at the same head, with no changes requested, unheld, cleared, still
reviewed, and with no [signal](#signals-that-hold-a-head) or, when the base
requires resolved conversations, unresolved thread; a
pick that fails this gives the candidate up, and the next pass ejects it. It then records the landing,
pushes each squash pick's topic branch in the repository, still at the tested
head, to its landed commit (leased on that head, so a writer's push is never
replaced), and fast-forwards the base to the tip in one push leased on the
tested base, so every pick lands as exactly the tested tree or none does.
GitHub marks a PR merged only when a base push brings in the head it already
shows, so the heads move first, all at once. Just before the base push it checks each pick live once
more, carrying the review of the tested head to the commit its branch moved to. It never moves the default branch, or one with
classic protection or rules guarding its history, such as `main` as the head
of a PR into `release`. If the base push fails, or a pick was closed in the
meantime, it puts each moved branch back on its tested head before giving up.
When a branch rule or missing permission refuses that three times, at least a
minute apart, the watcher alerts, comments with the command that restores the
branch, ejects that PR alone (`restore_refused`), and builds the others again.
Until the branch moves off the unlanded commit, `quest next` asks a person to
restore it and `quest pr ready` never lands it.
Once a pick from a `quest/` branch in the repository has landed, it deletes that
branch if GitHub has not, leased on the landed commit, or on the tested head
when the branch never moved, so a branch pushed to since stays.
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
cost to them. With an ingest server configured, each landing stays in the
queue's state until that server takes its event, posted again each full pass.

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
minutes (60), is bisected at no cost to its picks unless every job was still
waiting for a runner. A never-started timeout gets one intact retry. Otherwise
they become suspects, its first half builds next, later picks wait so picks land
in order, and a passing half lands while the rest, implied to hold the failure,
go straight to their own first half. A runner that failed before any of the
candidate's code ran,
or shut down mid-step, or a transient infrastructure failure, gets one intact retry first. A pick is dropped only once a candidate of it
alone fails, which is also the flake check: after a flaky failure every
suspect lands. A failed or timed-out candidate of one pick, or a pick that
conflicts with the base, drops it as GitHub's queue removes a PR: the watcher
records the drop and failing jobs, disarms auto-merge and comments with the
log tails. Both queues use the same recovery rules.

Before requeueing, the watcher checks the gates again. A
[landing comment](pull-requests/own.md#what-only-a-person-may-land) can clear
only `decisions_pending`, `ask_first`, and `breaking`. For a
[file gate](pull-requests/own.md#file-gates) (`protected_path`, `agent_rules`,
`quest_drop`, `repo_decisions`, or `destructive_migration`), the watcher needs
the manual marker on an auto-merge request pinned to the dropped head and
enabled by a human writer. It carries that pick only through a recorded retry
or a repair it made itself. GitHub's native queue can leave no such request,
including on direct enqueue. Without that evidence the watcher names the
blocked changes on the PR. A writer can review the files and requeue the
current head with `quest pr land <pr> <sha> --pick`.

Only a promotion's refresh
job writes to `quest-sync/main-to-stable`, so the watcher retries that branch
unchanged after a runner fault or a transient infrastructure failure and otherwise hands it back.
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
pushes ask for `contents: write` and `pull_requests: write`, plus `workflows: write` for one that carries a
workflow change. Pushes share each token for 50 minutes, or until GitHub refuses it.

## Signals that hold a head

A signal holds a PR's head from landing until it is fixed or answered, since
the review its pick relied on predates it. `quest pr land` refuses while
one holds, `quest pr status` lists each as a `signal` line, and a queue takes a
PR that draws one out, ejecting it as `unanswered_signal`, even while it waits
to merge. Nothing waits for a reviewer: a signal the queue reads before the
merge ends the pick. There are two kinds:

- `finding`: an online reviewer's (a bot's, or a review whose body opens
  `Automated review by <name>`) on the head, when the base requires that
  reviewer: on the commit it reviewed, GitHub reports a check posted by the
  bot account the review came from, a check run from its app or a commit
  status it created, as required for the PR. Before that check reports, a base
  rule that takes a required check only from that bot's app counts too, except
  GitHub Actions, for which only a required workflow counts. Every GitHub Actions workflow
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
- `decision`: a writer's comment that opens with `Maintainer decision` or `Orchestrator decision`, not in
  a quote or code block, posted after the head's commit, which therefore cannot apply it. A
  newer commit answers it, as does a writer's later comment that links it.
  `Maintainer decision: land <sha>` alone on its line is [a person's pick](pull-requests/own.md#what-only-a-person-may-land)
  of that head and holds nothing. `Maintainer decision: land unreviewed <sha>`
  waives missing review coverage for that head and its verified regenerations
  only while the diff is unprotected. The queue and recovery always require a
  passing review for [protected heads](review/protected-paths.md).

A deterministic merge or regeneration carries the replaced heads' findings
and decisions since the original pick. The watcher records these before
publishing the replacement, so a later enqueue cannot clear them.

A writer can push to the repository: an owner, or a member or collaborator
whose permission GitHub reports as write or higher. A bot is never one.

## This repository's queue

Each base has its own [queue](../CONTRIBUTING.md#pull-requests) and protected
`quest-queue/<base>/candidate`. Ordinary picks squash. Only same-repository
`quest-sync/main-to-stable` promotions onto stable and `quest-sync/stable-to-main`
back-syncs onto main land alone as merges, with the old base first.

On each candidate push, `queue.yml` calls main's `queue-build.yml`. Main's CLI
checks every pick's quest against its parent. Main candidates run `just gate`
against the base and select Windows by path. Stable candidates run the full
Linux and Windows `release-gate` regardless of the diff. The queue fast-forwards
the base only on success of `Queue build / Build`. Skipped and neutral checks
fail on candidates.

An admin
lands an emergency fix, such as one for a deploy that broke the queue, by
merging its PR past the ruleset after running `just ci` on its head:
`gh pr merge <pr> --squash --admin`. Admins bypass only through a pull request,
so the queue's fast-forward stays the only direct push to `main`, and the merge
deploys as any other does. Platform verification runs after pushes to `main`
and daily.
