# Read a pull request's state

`quest pr status` prints a GitHub PR's current state in one call, such as after
`quest wait` wakes. It accepts the same PR argument and authentication as
`quest wait`, and reports facts without deciding whether the PR is ready, except
that it counts only a review a writer's `quest review` run attested as a commit status:

```console
$ quest pr status 128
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
thread PRRT_kwDOUhuoys6tUUV2 current chatgpt-codex-connector https://github.com/kixel-ai/quest/pull/128#discussion_r4297708263 packages/cli/src/ci/gate.ts:115
hold quest:active LE_example 2026-10-16T17:57:16.000Z https://api.github.com/repos/kixel-ai/quest/issues/events/123456 1 hour ago
```

Given several PRs, `quest pr status 128 131 140` prints each in order, each
starting at its `url` line (`--json` prints one array), and reads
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
| `review-record` | Whether the review that counts still covers the head, and the head it reviewed: `current` when it is the head, `diff-identical` when `git diff <base>...<head>` prints the same as for it, or when the head only merged the base since, each merge the clean merge of its parents with quest conflicts resolved as `quest resolve` does, optional [deterministic quest cleanup](../merge-queue.md#quest-links), and, when the PR's author can push, any change to files the merged base commit's [`[land.generated]`](../merge-queue.md#regenerated-files) covers, `stale` otherwise, or `unknown` when they cannot be compared, such as a diff too large for the forge or a clone that cannot check the head's merges; then `local-review`, or `no-local-review` for an older run that passed a low-risk head with none. `-` when none counts. The review that counts is the newest passing [`quest review`](../review.md) commit status a user who can push set on a commit of the PR whose diff from the base is the head's, or that the head only cleanly merged the base since, the walk the land gate reads, so no edit of the PR body drops it: `current` when the status is on the head, `diff-identical` on another such commit, `stale` when only an older diff passed, and `unknown` when GitHub cannot compare the diffs or the clone at `--root` cannot check the head's merges of the base, fetching the commits it lacks from GitHub, which `--json` gives as `reviewUnread` and a warning explains. A later failing status on the head's diff, a non-writer's status, one bound to another base, or one on a commit a force-push dropped from the PR counts for none, each with a warning saying why when the walk reaches it. |
| `decisions` | Only with a review that counts: `pending` when the counted pass ends in `, decisions`, otherwise `clear`. `pending` holds automatic merge selection under `/quest-run` and `quest pr land --auto` only while flagged choices remain unsettled; a maintainer's pick still lands it. A Kixel Quest older than this line prints none, which reads as unknown. |
| `security-pass` | Only on a PR whose author cannot be shown to push (not `author <login> write`): `clear` or `failed` as a writer's `quest review` status on the head itself attests the security pass for the PR's current body, `stale-body` once the body changed since, `missing` when no such status names one, as one on another commit with the head's diff, or one set before statuses named the pass, or `exempt` for a bot's head in the base repository, which needs no pass (a bot's fork head does). `quest pr land` and `quest-land` read it live from GitHub and refuse all but `clear` or `exempt`. |
| `auto-merge` | Method, who enabled it, when, and the head it was enabled on. |
| `merge-queue` | Queue state, position, and when it was enqueued. |
| `landing-stopped` | The reason the latest merge-queue entry, auto-merge, or [`quest-land`](../merge-queue.md#the-watchers-own-queue) queue entry ended (such as `merge_conflict`, `failed_checks`, `unreviewed`, `manual`, `manually_disabled`, or `merged`), who ended it, and when; `-` once the PR has entered the merge queue or auto-merge again since. JSON also gives the head at the stop when GitHub's push activity names it and whether a required check or verified review passed after it. Comments and commit dates do not answer it. A `quest-land` comment counts only from someone who can push, Kixel Quest, or, on an open PR, the App the base's `quest land` check names; where it names none, a bot other than the PR's author that disabled the PR's auto-merge. |
| `checks` | `failure` if any check fails, else `pending` if any is running or queued, else `expected` if a requirement is unreported, else `success`, and `passed=`, `failing=`, `pending=` (plus `expected=` when nonzero) counts, all from the checks that count; `-` when the head has no checks and the base requires none. |
| `check` | `failing` or `pending`, `required` or `optional`, the result, details URL, and name; or `expected`, `required` or `optional`, details URL (or `-`), and name for a check or required workflow nothing reports yet (including checks awaiting startup and queue-only checks), followed by `(from app <id>)` when the requirement names an app, or the workflow's repository and path, as `owner/name:path`. |
| `review` | `current` or `stale` against the head, state, reviewer, time, and URL of each reviewer's latest review. |
| `checkpoint` | Each bot reviewer that approves or requests changes and that the base requires, as a `finding` signal's reviewer is, its round, and its review's URL, when that review is of the head and its latest verdict there, ignoring plain comments, is neither an approval nor a dismissal, at the end of its third, sixth, ... round, where `/quest-review` stops and hands the PR back for the user's decision. A round is one commit it reviewed; a dismissed review counts as one that approves or requests changes. Only printed when due. |
| `reacted:<content>` | Actor, time, and the PR or review reacted to, as `quest wait` names reactions. |
| `thread` | Node ID, `current` or `outdated`, last commenter, latest comment URL, and `path:line` of each unresolved thread. |
| `signal` | `finding` or `decision`, its URL, who posted it, and its text, for each [signal](../merge-queue.md#signals-that-hold-a-head) holding the head. |
| `fleet-runaway-sessions` | Plain output only, after the PR records: how many sessions of any agent, ended or updated in the last hour, cost at least the p98 across the coordinating, planning, implementing, and interactive roles over the prior 7 days and, except for coordinating, the p98 of their own role over the prior 28. A baseline with fewer than 50 sessions flags none. Only printed when nonzero. |
| `this-session-runaway` | Plain output only, after `fleet-runaway-sessions`: `rotate` when the invoking session is one of them, asking it to hand off to a fresh session. |
| `afk-unsure` | How many `AFK (unsure):` items `/quest-afk` left in the body's `## Decisions` (whatever markup the label wears, outside code fences), which `quest pr land` refuses, the queues hold, and the native-queue watcher dequeues and disarms (as `afk_unsure`) until `/quest-back` rewrites each to `Maintainer:`. Only printed when nonzero, and never through a Kixel Quest older than this line. |
| `hold` | Label, acquisition token, acquisition time, verified GitHub event API URL, and age; `hold -` when no label holds it. Unknown acquisition facts print as `-` and `unknown age`. |
| `idle` | Only on an open PR: what it waits on, when work last happened, and how long ago, as [`quest pr list`](../pull-requests.md#work-on-pull-requests-with-quest-pr) gives them. |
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
same facts as one array with an object per PR, whose fields `quest schema pr status` prints. `reviewUnread` says why the clone could not check
the head's merges of the base, when that leaves the review `unknown`; `idleReason` is null and `locked` (a review
checkpoint waits for the user) absent once closed; and `duplicates` is always empty, since quest v0.32.1 and older
require it. Ownership is read with each PR's state without changing labels, and event links match the opaque acquisition token against GitHub's event listing. Long lists are paged; reactions are the newest 100 per PR or review,
as in `quest wait`. Any PR state exits 0, invalid arguments exit 2, and other
failures exit 1.

GitHub keeps auto-merge enabled across a writer's push without saying which head
it was enabled on, so the `auto-merge` line reads it from the auto-merge commit
body's `Quest-Land-Head` pin when [`quest-land`](../merge-queue.md#the-watchers-own-queue)
queued the PR. Otherwise it is the last push or merge to the head branch before
auto-merge was enabled, from the head repository's activity; it prints `-`
until GitHub lists the current head's push, which takes seconds to minutes, and
when a push shares the second auto-merge was enabled. A head there that differs
from `head` means a push followed auto-merge: disable it, or land the new head.
