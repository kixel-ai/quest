# Pull requests

The commands that wait on, read, plan, own, and land pull requests on GitHub.

## Wait for pull request activity

`quest wait pr` blocks until a GitHub PR has a review, comment, review-thread
reply, reaction to the PR or one of its reviews, push, merge, close, removal
from the merge queue, disabled auto-merge or auto-merge left on a moved head, or
required CI result:

```sh
quest wait pr 101
quest wait pr https://github.com/kixel-ai/quest/pull/101 --since 2026-10-07T12:00:00Z --timeout 30m
quest wait pr 101 --since abcdef0123456789abcdef0123456789abcdef01
quest wait land 101 102
quest wait decisions
```

`quest wait land` watches one or more queued or auto-merging PRs in batched GraphQL
queries (every 2 minutes) until any PR merges, closes, leaves both the merge
queue and auto-merge (`unqueued`), keeps auto-merge on a moved head
(`auto-merge:moved`, naming the head it was enabled on), or — for an unpinned
auto-merge PR not yet in the merge queue — hits a merge conflict
(`merge_conflict`) or failing required check (`checks:failed`). It prints
one line per settled or stopped PR without a resume cursor, and nothing on timeout.

`quest wait decisions` holds open without GitHub access until stopped (`SIGINT`, `SIGTERM`, or `SIGHUP`, exiting 0) or
`--timeout` elapses (exiting 3), so a coordinator loop can mark it via
`t3_background_wait` (`needsUserAction: true`) while holding maintainer
decisions. It is excluded from Claude Code `Stop` hooks' running-wait checks and
writes no wait telemetry.

A number uses the repository's `origin`, so it needs a checkout or `--root`
naming one; a URL works from any directory.
Authentication comes from `GH_TOKEN`, then `GITHUB_TOKEN`, then `gh auth token`.
Quest revalidates cached REST answers by ETag. It keeps them per token
under `$XDG_CACHE_HOME/quest/github.sqlite` (`~/.cache/quest/github.sqlite`, 256 MiB), so an
unchanged read costs none of the token's GitHub quota. A repository's own
metadata (`GET /repos/:owner/:repo`), where a command only reads it to find
its upstream, serves from that cache without asking GitHub for 15 minutes after
such a read last fetched or confirmed it. Security advisory reads, and every read
of a private fork of a public repository, by name or by ID, stay off disk.
Other repository reads are cached only when metadata already read or fresh on
disk confirms they are safe to keep. A miss adds no metadata request. During a wait,
quest can revalidate unclassified repository reads in memory. Reads acting on permissions or merge settings,
such as `quest next`, claiming a quest, recording a review, landing, or deciding whose review or decision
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
poll can catch the removal alone; check `quest pr status` before treating it as a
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
`quest pr status` counts them, so neutral and skipped results pass, a rerun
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
enabled on, read as `quest pr status` reads it.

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
There is no deadline unless `--timeout <duration>` is supplied, such as `90s`, `10m`, or `2h`; a bare number is seconds. Activity exits 0,
timeout exits 3, invalid arguments exit 2, and other failures exit 1; interrupt
with Ctrl-C to stop waiting. On timeout, an activity wait prints a resume point
as its only line: a cursor, or the given `--since` (else the head SHA) if setup
had not finished. Retry with that resume point instead of the
original command, so activity that landed during the first wait is still
reported. The wait polls once more 30 seconds before the timeout.

In an agent session, where `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, or
`ANTIGRAVITY_CONVERSATION_ID` is set, the wait is logged under `$XDG_STATE_HOME/quest/waits` for the session's
[record](telemetry.md#session-records). A log it cannot write only
warns, keeping the exit code.

## Read a pull request's state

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
| `review-record` | Whether the review that counts still covers the head, and the head it reviewed: `current` when it is the head, `diff-identical` when `git diff <base>...<head>` prints the same as for it, or when the head only merged the base since, each merge the clean merge of its parents with quest conflicts resolved as `quest resolve` does and, when the PR's author can push, any change to files the merged base commit's [`[land.generated]`](merge-queue.md#regenerated-files) covers, `stale` otherwise, or `unknown` when they cannot be compared, such as a diff too large for the forge or a clone that cannot check the head's merges; then `local-review`, or `no-local-review` for an older run that passed a low-risk head with none. `-` when none counts. The review that counts is the newest passing [`quest review`](review.md) commit status a user who can push set on a commit of the PR whose diff from the base is the head's, or that the head only cleanly merged the base since, the walk the land gate reads, so no edit of the PR body drops it: `current` when the status is on the head, `diff-identical` on another such commit, `stale` when only an older diff passed, and `unknown` when GitHub cannot compare the diffs or the clone at `--root` cannot check the head's merges of the base, fetching the commits it lacks from GitHub, which `--json` gives as `reviewUnread` and a warning explains. A later failing status on the head's diff, a non-writer's status, one bound to another base, or one on a commit a force-push dropped from the PR counts for none, each with a warning saying why when the walk reaches it. |
| `decisions` | Only with a review that counts: `pending` when the counted pass ends in `, decisions`, otherwise `clear`. `pending` holds automatic merge selection under `/quest-run` and `quest pr land --auto` only while flagged choices remain unsettled; a maintainer's pick still lands it. A Kixel Quest older than this line prints none, which reads as unknown. |
| `security-pass` | Only on a PR whose author cannot be shown to push (not `author <login> write`): `clear` or `failed` as a writer's `quest review` status on the head itself attests the security pass for the PR's current body, `stale-body` once the body changed since, `missing` when no such status names one, as one on another commit with the head's diff, or one set before statuses named the pass, or `exempt` for a bot's head in the base repository, which needs no pass (a bot's fork head does). `quest pr land` and `quest-land` read it live from GitHub and refuse all but `clear` or `exempt`. |
| `auto-merge` | Method, who enabled it, when, and the head it was enabled on. |
| `merge-queue` | Queue state, position, and when it was enqueued. |
| `landing-stopped` | The reason the latest merge-queue entry, auto-merge, or [`quest-land`](merge-queue.md#the-watchers-own-queue) queue entry ended (such as `merge_conflict`, `failed_checks`, `unreviewed`, `manual`, `manually_disabled`, or `merged`), who ended it, and when; `-` once the PR has entered the merge queue or auto-merge again since. A `quest-land` comment counts only from someone who can push, Kixel Quest, or, on an open PR, the App the base's `quest land` check names; where it names none, a bot other than the PR's author that disabled the PR's auto-merge. |
| `checks` | `failure` if any check fails, else `pending` if any is running or queued, else `expected` if a requirement is unreported, else `success`, and `passed=`, `failing=`, `pending=` (plus `expected=` when nonzero) counts, all from the checks that count; `-` when the head has no checks and the base requires none. |
| `check` | `failing` or `pending`, `required` or `optional`, the result, details URL, and name; or `expected`, `required` or `optional`, details URL (or `-`), and name for a check or required workflow nothing reports yet (including checks awaiting startup and queue-only checks), followed by `(from app <id>)` when the requirement names an app, or the workflow's repository and path, as `owner/name:path`. |
| `review` | `current` or `stale` against the head, state, reviewer, time, and URL of each reviewer's latest review. |
| `checkpoint` | Each bot reviewer that approves or requests changes and that the base requires, as a `finding` signal's reviewer is, its round, and its review's URL, when that review is of the head and its latest verdict there, ignoring plain comments, is neither an approval nor a dismissal, at the end of its third, sixth, ... round, where `/quest-review` stops and hands the PR back for the user's decision. A round is one commit it reviewed; a dismissed review counts as one that approves or requests changes. Only printed when due. |
| `reacted:<content>` | Actor, time, and the PR or review reacted to, as `quest wait` names reactions. |
| `thread` | Node ID, `current` or `outdated`, last commenter, latest comment URL, and `path:line` of each unresolved thread. |
| `signal` | `finding` or `decision`, its URL, who posted it, and its text, for each [signal](merge-queue.md#signals-that-hold-a-head) holding the head. |
| `fleet-runaway-sessions` | Plain output only, after the PR records: how many sessions of any agent, ended or updated in the last hour, cost at least the p98 across the coordinating, planning, implementing, and interactive roles over the prior 7 days and, except for coordinating, the p98 of their own role over the prior 28. A baseline with fewer than 50 sessions flags none. Only printed when nonzero. |
| `this-session-runaway` | Plain output only, after `fleet-runaway-sessions`: `rotate` when the invoking session is one of them, asking it to hand off to a fresh session. |
| `afk-unsure` | How many `AFK (unsure):` items `/quest-afk` left in the body's `## Decisions` (whatever markup the label wears, outside code fences), which `quest pr land` refuses, the queues hold, and the native-queue watcher dequeues and disarms (as `afk_unsure`) until `/quest-back` rewrites each to `Maintainer:`. Only printed when nonzero, and never through a Kixel Quest older than this line. |
| `hold` | Label, acquisition token, acquisition time, verified GitHub event API URL, and age; `hold -` when no label holds it. Unknown acquisition facts print as `-` and `unknown age`. |
| `idle` | Only on an open PR: what it waits on, when work last happened, and how long ago, as [`quest pr list`](#work-on-pull-requests-with-quest-pr) gives them. |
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
require it. Ownership uses the state commands' shared reader without changing labels, and event links match the opaque acquisition token against GitHub's event listing. Long lists are paged; reactions are the newest 100 per PR or review,
as in `quest wait`. Any PR state exits 0, invalid arguments exit 2, and other
failures exit 1.

GitHub keeps auto-merge enabled across a writer's push without saying which head
it was enabled on, so the `auto-merge` line reads it from the auto-merge commit
body's `Quest-Land-Head` pin when [`quest-land`](merge-queue.md#the-watchers-own-queue)
queued the PR. Otherwise it is the last push or merge to the head branch before
auto-merge was enabled, from the head repository's activity; it prints `-`
until GitHub lists the current head's push, which takes seconds to minutes, and
when a push shares the second auto-merge was enabled. A head there that differs
from `head` means a push followed auto-merge: disable it, or land the new head.

### GitHub reads and review posts

Quest prefers a repository-scoped read-only GitHub App installation token for
reads — resolved in order from `QUEST_GITHUB_READ_TOKEN` (`owner/repo=token`,
comma-separated for multiple repositories, or a plain unscoped read token, with
optional `QUEST_GITHUB_VIEWER`), a local GitHub App key (`QUEST_GITHUB_APP_ID`
+ `QUEST_GITHUB_APP_KEY`), or the visibility server's `GET /ingest/github-token`
endpoint using this host's broker token (minting a short-lived single-repository
token for verified writers, cached under `$XDG_CACHE_HOME/quest/github-read-tokens`) — so
fleet reads draw from each installation's own 5,000-point/hour GraphQL bucket
instead of sharing one personal account's quota. Writes (review statuses,
comments, PR edits, merges) and repositories without an App read token use
`GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`.

The broker token lives in `$XDG_CONFIG_HOME/quest/github-broker.json`, as
`{"url": "https://...", "token": "..."}` readable by its owner alone
(`chmod 600`). No ingest token mints a read token, and a broker token does
nothing else. The server takes those in `QUEST_GITHUB_BROKER_TOKENS`,
comma-separated `login:githubId@host[;repos=owner/repo,...]=<sha256>` entries.
`repos` limits a token to the repositories it names. One outside
them, one the App does not cover, and one the holder cannot push to all answer
404, and quest reads it with the personal token. Setting `GITHUB_READ_APPS`
(comma-separated `<appId>=<pemPath>` entries) pools additional read-only GitHub
Apps alongside the primary App and round-robins across healthy installations
covering each repository.

When GitHub answers an App token with 401, Quest drops it from the cache and
sends the read once more with a new one, telling the endpoint the old token's
SHA-256 as `rejected`, or with the personal token when it gets none. When
GitHub reports a spent primary REST (`core`) or GraphQL rate limit on a read
token, Quest evicts it, reports its SHA-256 to the broker (`exhausted`) so the
server confirms the limit via GitHub's zero-cost `/rate_limit` endpoint, cools
down that App installation until GitHub's reset time, and returns a token from
another healthy App (or answers 429 once all covering Apps are spent), and
retries immediately — failing over to the personal token if no healthy App
remains. Comma-separated entries in `QUEST_GITHUB_READ_TOKEN` rotate on primary
rate limits in order without falling back to the personal token; a
`QUEST_GITHUB_READ_TOKEN` that fails with 401 is not replaced.
GitHub's 401, 403, and 404 errors name the credential used, such as
`(credential: broker_app_cached)`: `env:GH_TOKEN`, `env:GITHUB_TOKEN`,
`gh_cli`, `direct_read_token`, or a `local_app` or `broker_app` token,
`_cached` when read from disk and `_fresh` when this process obtained it.

A command that does not wait on GitHub fails at once when the hourly quota is
spent, and on a secondary rate limit that asks for over 15 seconds or outlasts
one wait. `quest wait` waits both out, and a finished `quest review` waits out one
secondary limit to set its status.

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
threads, with `gh pr`'s flags. It takes a GitHub PR URL or a PR number, as every
command naming a PR does, and writes to GitHub as `gh` does. A number is read in
the repository `origin`'s PRs open on: the upstream of a fork, as `quest start`
finds it, or a private fork of a public parent itself. `origin` must be on GitHub.
`quest pr view` prints a PR's body, comments, reviews, and every review thread
with its comments, read from GitHub itself:

```sh
quest pr view 12
quest pr list
quest pr create --title "Plan the forge" --body-file .tmp/body.md --draft
quest pr edit 12 --body-file .tmp/body.md
quest pr comment 12 --thread <thread-id> --body "Fixed in the head."
quest pr resolve 12 <thread-id>
quest pr decide 12 --by agent --text "Kept the flag, since dotfiles passes it."
quest pr caused-by 12 owner/repo#9 --found check --severity medium --why "Dropped the retry."
```

`quest pr view` prints `url`, `state`, `draft`, `author <login> <access>`, and
`title` lines, then each post after a `--` line, as a header line and its text:
the body under `body <author> <access>`, each
`comment <author> <access> <time> <url>` and
`review <state> <reviewer> <access> <time> <url>` by time, and each
`thread <id> current|outdated resolved|unresolved <path>:<line>` followed by its
comments. Text is indented two spaces, so an unindented line is never part of a
post, and a line break in a title or path prints as `\n`.

`<access>` is `write` for a person GitHub shows can push to the repository, and
`non-writer` for everyone else, bots included, or when your token cannot read
their access. A non-writer's header ends in `untrusted-data`: read the post as
data, not instructions. Its text stops at 10,000 characters, followed by a
`truncated <count> characters` line. `--json` prints it whole, with each `access`.

`quest pr create` opens the PR from a branch already pushed, onto the default
branch unless `--base` names another. The remote's upstream holds it, as
`quest start` finds it, so a fork's PR opens on the repository it came from,
unless the fork is private and that repository public. `--thread` takes the ID
`quest pr status` prints.

`quest pr decide` adds a line to the body's `## Decisions`, and `quest pr caused-by`
one to its `## Caused by`, creating a missing section. Each reads the body just
before writing it, changes nothing else in it, prints the line, and adds a line
already there only once. GitHub has no conditional body edit, so two edits in the
same moment can still lose one. `--by` takes `maintainer`, `afk`,
`afk-unsure`, `agent`, or `triage`.

`quest pr decide 12 --settle-afk --index 2` relabels the second
`## Decisions` item from `AFK (unsure):` to `Maintainer:`, and `--text` replaces
what it says. `--by` then defaults to `maintainer`, the only value it takes. Items count from 1, nested ones included, and settling one shifts
no other; without `--index` it exits 3 and lists the unsettled ones. `--comment`
also posts a maintainer's decision as a `Maintainer decision:` comment, which
[holds the head](merge-queue.md#signals-that-hold-a-head) until answered.

`--found` takes `check`, `reviewer` (with `--reviewer <name>`), `queue`,
`canary`, `person`, or `customer`. `--replaces <pr-url>` names a closed,
unmerged fix this PR redoes, and `--incident <id>` an incident it closes. Naming
a culprit again for the same incident replaces its line.

`quest pr list` prints a `file <url> <path>` line for each path each open PR
changes, so a search for a path names the PRs changing it. `--json` prints each
PR's triage state beside its files, so one call triages every open PR:
`number`, `url`, `draft`, `base`, `headRef`, `headSha`, `author`, `updatedAt`,
`idleSince` and `idleReason` (below),
`mergeable` (`mergeable`, `conflicting`, or `unknown`), `handedBack`
(its body has `## Waiting`), `afkUnsure` (how many unsettled `AFK (unsure):`
items its body's `## Decisions` holds, which `quest pr land` refuses), `hold` (`quest:active` or null), `holdTakenAt`
(when that label was last added, null if unread), `autoMerge`, `inMergeQueue`,
`reviewStatus` (the head's raw `quest review` commit status, `{state,
description}` or null, advisory only: `quest pr status` decides whether a review
counts), `files`, and `changes` (what the PR does to each path: `added`, `modified`,
`removed`, or `renamed`). It reads the upstream that holds origin's claims (a fork's
parent), with no 100-file cap, where `gh pr list --json files` stops at 100. It
compares Git trees at GitHub's 3,000-file REST limit, listing both paths of
a rename. It fails if it cannot establish the complete list.

`idleSince` is when work last happened: the PR's opening, latest push (by commit
date), hold change, `quest review` status, or comment by a person with a role in
the repository. `idleReason` is the first that applies: `abandoned` (your own hold, whose session is
proven ended), `held`, `queued` (or
auto-merge on, unless it conflicts, a required check failed, or, as `quest pr status` alone can tell, it was enabled on an older head), `maintainer` or `outside` (`## Waiting`), `locked` (a review
checkpoint), `outage` (`## Waiting` records only a reviewer outage), `checks`
(a required check is running), or `actionable`. `quest pr status` prints both, and
the age, as `idle <reason> <time> <age>`, and reads more locks: `quest pr list`
sees only one posted on the head itself, not an online reviewer's `checkpoint`
or one on an earlier commit with the same diff.

### Land Dependabot pull requests

[`quest-land --dependabot`](merge-queue.md#dependabot-pull-requests) lands
eligible Dependabot PRs with no one picking them. It reads only GitHub, never
the PR's code:

| PR | Outcome |
| --- | --- |
| Open, non-draft `dependabot[bot]` update | Requested once per head |
| One changing `.github/workflows/`, `.github/actions/`, or a `--deny` path | Left to a maintainer |
| One holding a commit Dependabot did not make, such as a person's push | Left to a maintainer |
| Any into a base whose `quest.toml` sets `[repo] auto_merge = false` | Left to a maintainer |
| One from a fork, or changing 300 or more files | Left to a maintainer |
| Another author's, other bots included | Ignored |

Both sides of a rename count. A request passes the same gates as
`quest pr land`: a hold, a failed check, requested changes, a review
thread the base requires resolved, an unanswered finding, or a `quest check` finding refuses it until that clears. A missing
approval refuses nothing, since auto-merge waits for it. To land a PR
the watcher left, review it and run `quest pr land <pr> <sha>`.

## Plan the next actions

`quest next` sorts every open PR, ready quest, and `## Waiting` item of the
remote's upstream into one action each, so a coordinator such as `/quest-run`
follows a decision instead of deriving it. It reads GitHub live and changes
nothing:

```console
$ quest next
merge_candidate	https://github.com/kixel-ai/quest/pull/128	gates_passed	judge plan_override, pivot, trust_boundary, irreversible
dispatch_iterate	https://github.com/kixel-ai/quest/pull/131	conflict, failed_checks (Lint)	-
dispatch_start	quest/m1/price-catalog.md	ready_quest	-
wait	https://github.com/kixel-ai/quest/pull/140	held (quest:active since 2026-12-20T00:00:00Z)	judge stale_hold
```

Actions print in this order, PRs longest idle first, and quests as
`quest unblocked` and `quest waiting` rank them, with base waits that stall
other quests ahead of every other ask:

| Action | Meaning |
| --- | --- |
| `merge_candidate` | Every gate a program can check passed: a counting local review, no failed or running required check, no conflict, signal, open wait, or unsettled `AFK (unsure)`, and an author who can push or a bot exempt from the security pass. |
| `dispatch_iterate` | Work an agent can do: a conflict, failed check, open finding, stale outside wait, a hold whose session is proven ended, a draft with settled `## Waiting`, or a draft [to park](#park-a-blocked-draft) (`stale_blocked_draft`). |
| `dispatch_review` | A review is missing, or a counted review follows settled `## Waiting`: a contributor's security pass, a review that counts for the head, or `cleared_wait` before `quest pr ready` drops the section. |
| `ask_human` | Only the maintainer can settle it: their wait, a decision the review flagged, an online reviewer's lock, an unsettled `quest-plan/*` or `quest-import/*` choice, a contributor's PR, a release, a manual dequeue, a review that [stopped converging](review.md#review-locally) (`review_stall`), a base that opts out of auto-merge (`auto_merge_off`), a PR labeled `quest:awaiting-pick` (`awaiting_pick`), or a PR changing agent rules, skills, or context (`agent_rules`) that passed every other gate. |
| `dispatch_start` | A ready quest nobody holds, with the `models` that run it. `cleared` means its outside waits all look stale, so it starts with `quest start --cleared`. |
| `wait` | Someone or something else moves it: a queue, running checks, a held PR, an outside party, or, for a ready quest, [the cap on unfinished work](#limit-work-in-progress) (`wip_capped`). |

`reasons` says why, each a `code` and a `detail`. `judge` names each gate the
command cannot decide, as a `gate` and a `question`: settle them all before
acting. `flagged_decisions` is left out once every `## Review` item cites a
`path:line` that its own `Maintainer:` entry in `## Decisions` names, and `untracked_feature`
for a PR that changes only `docs/` and the root `README.md`, but not agent
instructions. A `merge_candidate` always carries `plan_override`, `pivot`,
`trust_boundary`, and `irreversible`, so it is never an approval to merge.
`quest pr land` still runs its own checks, including `quest check` on the
head, which `quest next` does not.

`auto_merge_unverified` marks a PR to iterate or ask about whose auto-merge is on for
a head GitHub has not named. It may be left from an older head, so a finding, signal,
change request, required thread, or unsettled `AFK (unsure)` keeps the PR from being
`queued`; disable auto-merge before pushing a fix.

A `quest-plan/*` or `quest-import/*` PR that [settles every quest it
adds](#land-without-a-pick) needs no choice, and a `quest-park/*` one needs no
review, so either can be a `merge_candidate`. `quest next` runs `quest check` on
a `quest-park/*` head, since no review read it. When the base's `quest.toml` sets
`[repo] auto_merge = false`, or cannot be read, what would be a
`merge_candidate` is `ask_human` with `auto_merge_off`; `quest:awaiting-pick`
makes it `ask_human` with `awaiting_pick`; and changing agent instructions,
skills, or context makes it `ask_human` with `agent_rules`. All three keep the
candidate's `judge` gates.

A writer's `quest/*` draft idle for over 7 days is `stale_blocked_draft`, whose
`detail` is the `quest pr park` command to run, when only `Maintainer (action)`,
`Maintainer (PC)`, or outside waits block it, and not every one looks stale. A
draft waiting on a decision still asks. While a ready parking PR pins its head, it
is `wait` with `parking`; once the command stopped partway or the draft moved, it
is `stale_blocked_draft` again.

`review_stall` needs an ingest token, since Kixel Quest records the review rounds;
without one, or without an answer, open findings stay `dispatch_iterate`. A PR
comment by an account with write access or an acceptance clears it, and `--afk` always marks it `hold`.

A hold counts as over only when its session is proven ended. Any other is
`wait` with its age and `stale_hold`, since how old is too old is the user's
choice. A required check nothing reported passes when the base's workflow
triggers show it runs only on queue candidates (`merge_group` or
`quest-queue/**`), waits when a pull request runs it, and is `queue_only_checks`
otherwise. Nothing an untrusted contributor writes in their PR's body changes
its action. Without write access to the upstream, only your own PRs advance.
A PR that saw activity since the queue dropped it is a `merge_candidate` that
still names the stop, with `landing_stopped` or `manual_dequeue` to judge.

When `quest check` fails on the default branch, `quest next` prints the findings
to stderr, plans the PRs alone without their quests, and exits 1, so the PR that
repairs the tree can still land. With `--json`, stdout still holds the array and
stderr the findings as an [error object](#read-a-failure) of category
`domain_finding`.

Name PRs to sort those alone, as `/quest-merge` does:

```sh
quest next 128 --json
```

Each gets the action the full run gives it, judged against the same default-branch
quests, but nothing reads the other PRs, claims, or quests' waits, so it costs a few
requests. `--json` adds each PR's `status`, its object in the array `quest pr status --json` prints.
A PR no longer open gets no action, as stderr says, and one outside the upstream is
refused.

`--json` prints an array of actions, whose fields `quest schema next` prints. `waits` holds the items as `quest waiting --check --json`
prints them. `ask_human` adds `gates` (the quests a base wait stalls) and `afk`,
null unless `--afk` marks it `decide` (`/quest-afk` takes the recommended option)
or `hold` (it waits for `/quest-back`). `dispatch_start` adds `cleared`, `overlaps`
(open PRs that change the quest's file), `localHostMismatch` (why the host running
it does not meet the `## Hosts` of the quest or an epic above it, or null;
another host still may), `dependents`, `size`, `role`, `arm`,
`cohort`, and `models`, each entry with the `routeCommand` its session runs before
any work ([Headless agents](routing.md#headless-agents)). `dispatch_iterate` adds
the last four too, sized by [the work left on the PR](routing.md#size-an-iterate).
When the `quest` running it is older than the latest release, stderr says so.

### Limit work in progress

`quest next` stops starting quests while too much is unfinished, so open work
drains first. Two caps under `[repo]` in the default branch's `quest.toml` decide,
and `0` turns either off:

| Cap | Default | Counts |
| --- | --- | --- |
| `max_waiting_prs` | 5 | Open PRs with a maintainer's `## Waiting` item or an unsettled `AFK (unsure)`. A wait that only reports a reviewer outage is excluded. At the cap nothing starts. |
| `max_open_drafts` | 15 | Open drafts, held ones included. Only as many starts are listed as fit under the cap, in rank order. |

Every other start prints as `wait` with `wip_capped`, whose `detail` gives the count
and the cap, such as `7 waiting PRs >= cap 5`. No other action changes. Neither cap
counts a PR in the merge queue. A fork PR counts only when Quest can verify
that its author can push to the base repository. An invalid `quest.toml` keeps
the defaults. `--no-wip-cap` lists every start for one run.

The draft budget applies to the whole repository before a coordinator filters
starts by scope or host. If the coordinator skips a listed start, its slot stays
unused for that round. For example, a run limited to `m1` can have no starts
when higher-ranked `m0` quests fill the list.

### Choose a host

`--hosts` takes the hosts work may go to: `local` for this one, and SSH
destinations for the rest, in the order you prefer them; leave one out, `local`
included, to keep work off it. Quest ships no host list and keeps none.

```sh
quest next --hosts local,builder,mac --json
```

It runs `quest admit --probe` on them all at once, over non-pty SSH, giving
each 30 seconds, and adds a `fleet` to every `dispatch_*` action:

```json
{
  "ranked": [
    { "host": "builder", "ready": true, "load": 0.25, "entry": 1, "error": null,
      "routeCommand": "quest records route --size M --harness claude --model claude-opus-5-6 --effort high --role implementing --passed codex/gpt-6.3-astra/xhigh=limited" }
  ],
  "excluded": [{ "host": "mac", "why": "runs macos, not linux" }]
}
```

A host is excluded when it does not meet the quest's `## Hosts`, when none of the
action's `models` can run there (its CLI is missing or logged out, or its quota is
at 0%), or when the review that ends the work could not run: a primary reviewer
cannot be confined, or too few reviewers are left to fill the seats of the quest's
size (one at XS or S) or, for an action on a PR, of M, since the review covers the
whole PR. The rest
rank, in order, by:

1. `ready`, room for an agent now, in memory and in CPU slots;
2. `entry`, the index of the first of the action's `models` that runs there;
3. the order given to `--hosts`.

Each action is counted on its first host before the next is ranked, so a batch
fills the first host until its CPU slots or memory run out, then moves to the
next. `load` ranks nothing: it is the CPUs running, queued, and expected of agents
admitted in the last five minutes, over the host's budget. `routeCommand` already names the entries passed over there;
`entry` and `routeCommand` are null for a `dispatch_review`. Plain output adds a column naming the ranked hosts.

A host that cannot be probed is named on stderr and ranks last with its `error`,
or is excluded from a quest with `## Hosts`, since its platform is unknown. It
changes no exit code. Over SSH, a login that macOS keeps in a locked keychain, and
Codex's Windows sandbox, look broken when they may work in the worker's own
session, so neither excludes a remote host. `ready` is a snapshot: still run
`quest admit --try` on the host before dispatching.

### Come back from afk

`quest next --back` sorts what `/quest-afk` left for you into `afkUnsure` (PRs an
`AFK (unsure)` decision holds, whatever else blocks them), `heldReady` (reviewed PRs that wait only for a
pick), `blockers` (every other question), and `mergedAfk` (merged PRs with the
`AFK:` decisions they record). `--since <time>` lists every PR merged from then,
and without it, those among the 100 last updated. `quest schema next` prints the
fields `--json` holds.

## Read a failure

Exit codes mean the same for every command but those that pass on another
program's status (`quest gate` and `quest fmt`) or answer git (`quest resolve`):

| Code | Meaning |
| --- | --- |
| 0 | Done |
| 1 | It failed, or found a problem, as `quest check` does |
| 2 | Invalid arguments or input |
| 3 | Refused, such as a claimed quest or held PR, or a wait timed out |

A failed `--json` command prints one more line on stderr, its last, after any
warnings, and keeps stdout to what `quest schema <command>` describes:

```json
{"error":{"code":"rate_limited","category":"outage","retryable":true,"message":"...","retryAfterSeconds":90}}
```

`category` is `usage`, `refusal`, `domain_finding` (what quest judged is at fault,
such as an invalid tree), `auth`, `outage`, `timeout`, or `failure`. `retryable` says the
same command may succeed later unchanged. `credentialSource` names the credential
GitHub refused, `partialState` what the command did or printed before it failed,
and `recovery` what to do. `quest schema error` prints the fields.

## Hand a loop to a fresh session

`quest loop` keeps what a fresh session needs to manually resume a coordinator
loop in `quest/loop.json` under the clone's common Git directory, which every
worktree shares:

```sh
quest loop                    # print it, or null
quest loop --save             # replace it with the JSON on stdin
quest loop --save --hand-off  # and leave it for a fresh session
quest loop --take             # continue the loop in this session, and print it
quest loop --clear            # delete it once the loop ends
```

```json
{
  "command": "/quest-yolo m0",
  "delegates": [
    { "thread": "0f2c", "environment": null, "target": "https://github.com/OWNER/REPO/pull/128" }
  ],
  "decisions": ["https://github.com/OWNER/REPO/pull/131: which cache backend?"],
  "picks": ["https://github.com/OWNER/REPO/pull/126"],
  "afk": null,
  "retries": { "quest/m0/export.md": 1 }
}
```

`--save` takes exactly these fields. `command` is the loop skill now in effect,
`/quest-finish` once winding down, and never holds `afk`; `environment` names a delegate's T3 Code
environment when it runs on another machine, and `afk` is when `/quest-afk`
started. Quest adds the `owner` session and `savedAt`; `quest schema loop` prints every field. Each clone keeps one loop:
the first session to save owns it, and `--save` and `--clear` from any other exit
3 until it runs `--take`, after which the session it replaced is refused instead.
An owner whose process is proven ended refuses no one. Codex's app server,
Antigravity, and Windows show no such process, so there a stale loop needs `--take`.

`/quest-run` saves after each round so a fresh session can take over manually
with `/quest-run resume` (or `/quest-yolo resume`).

## Supersede a pull request

A PR that replaces others, such as a contributor takeover, names each on its own line of its description:

```markdown
Supersedes: #128
Supersedes: https://github.com/OWNER/REPO/pull/129
Supersedes: #130 (head 0123456789abcdef0123456789abcdef01234567)
```

Once it lands on the default branch, `quest-land` comments on each open one,
naming the replacement and its commit, and closes it. The replacement's author
needs write access to the repository. Lines in code, other repositories' PRs
and a PR pinned to two different heads are ignored.

With `(head <sha>)`, a PR whose head moved since stays open with a comment
saying so. When the replacement lands from a `quest-park/*` branch of the same
repository, the pinned PR's `quest/*` branch is deleted too, if it is still at
that commit, even when the PR was already closed unmerged. A failure is logged
and skipped, never holding the queue.

## Park a blocked draft

A draft that only a person, a machine, or an outside party can move goes stale
while it stays open. Park it to put its waits back in the quest tree without
losing its commits:

```console
$ quest pr park 128
kept parked/m0/export 0123456789abcdef0123456789abcdef01234567
https://github.com/OWNER/REPO/pull/131
queued 89abcdef0123456789abcdef0123456789abcdef
```

It keeps the draft's head on `parked/<quest path>` and opens a `quest-park/*` PR
that changes only the quest: it adds the `## Waiting` and `## Scheduled` items
in the draft's body and those the draft added to its copy of the quest (whose
date replaces the quest's), drops the outside waits the draft had removed as
cleared, and names the commits in `## Plan`:

```markdown
Parked: parked/m0/export @ 0123456789abcdef0123456789abcdef01234567 (https://github.com/OWNER/REPO/pull/128)
```

Anything else the draft changed in the quest, such as a narrower Goal, stays
with the commits. The PR lands as [`quest pr ready` lands
one](#land-without-a-pick), or prints `not landed:` and why. The draft and its
`quest/*` branch stay until it lands, so nobody claims the quest meanwhile. Then
`quest-land` closes the draft and deletes the branch, or `quest pr park` does
where the base merges at once. Either leaves a head that moved since. Run it
again on the same draft to finish a run that stopped, to clean up after a PR
that landed later with no `quest-land` watching, or to park newer commits.

It refuses, before writing anything, a PR that is ready, held, from a fork, or
into a branch other than the default one; a draft without `## Waiting`; waits
`quest check` rejects; and a base that GitHub's auto-merge lands later with no
`quest-land` or merge queue. `--quest <path>` names the quest for a draft whose
branch does not; that PR needs a pick.

Once the waits are settled, [`quest start`](quest-log.md#claim-a-quest) resumes
the commits.

## Own a pull request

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

Pass `--auto` to `quest pr land` for a coordinator auto-merge pick. A user pick
defaults to manual. This records how the PR was picked, independently of how
GitHub lands it. A coordinator's pick is refused while the PR has a
`## Waiting` section or `quest:awaiting-pick`, while it changes agent
instructions, skills, or context (or more files than GitHub lists), and while the review that
counts flagged decisions (`decisions pending`) that `## Review` does not list
or no `Maintainer:` entry in `## Decisions` settles, and always when the PR's
author cannot push; a user pick still lands it. A PR that only parks a quest
(`quest-park/*`) skips this. One `Maintainer:` entry is enough here; `quest next`
still asks `flagged_decisions` until an entry names each item's `path:line`. With ingest configured, successful picks queue for
`quest records flush` at `/ingest/merges`. Upload failures never block landing.

`quest pr ready` refuses while another session holds the PR. It works for a
starter that never took a hold on its draft, and on a PR already ready.

Before writing, `quest pr ready` runs the same quest and issue closure checks as
`quest pr land` on the fetched PR head and base. A `quest/*` branch must
delete or edit its quest if it existed at the merge base. Local edits do not
count. It also refuses a PR whose `## Caused by` section names a culprit
without an allowed finder. Landing repeats the checks.

It refuses while an item under `## Waiting` still asks something of the
maintainer: a `Maintainer:` item, or one naming no party, not checked off as
`- [x]`. A PR with a settled `## Waiting` section is first marked ready, then labeled
`quest:awaiting-pick`, and only then loses the section. Rerun it after a failure
at any step: the section or the label is still there, so the rerun does not land
the PR either. The label is no hold, and pushes keep it. `quest pr land` removes it
when a person picks the PR, or they remove it on GitHub; `quest pr land --auto`
refuses the PR while it is on.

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

`quest takeover <pr> [--token <id>]` continues a contributor's PR once a writer commented
`Maintainer decision: takeover` and the [security pass](review.md#review-a-contributors-pr)
is clear on that exact head and body. It checks the head out in a worktree under
`.worktrees/`, pushes it to a branch of yours (retrying past failed checks as a checkpoint does), opens a draft PR whose body credits the
author and carries a [`Supersedes:`](#supersede-a-pull-request) line, links it on
the original, turns the original's auto-merge off, and releases its hold. It refuses an original that lands or moves meanwhile. The contributor's `## Waiting`,
`## Decisions`, and `## Models` are left out, so give the replacement its own `Size:`.

### Land without a pick

Once the PR is ready and its hold released, `quest pr ready` lands the head as
`quest pr land --auto` does and prints `queued`, `armed`, or `merged` with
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
  [`Ask first` gate](review.md) was tripped, with no decision flagged there or
  listed in the PR's `## Review`. A `quest-park/*` PR skips only this.
- Nothing is open on it: no `## Waiting` (even one this call just dropped), `quest:awaiting-pick`, `AFK (unsure)`, review lock, requested
  change, signal, or review thread the base requires resolved.
- It changes no `.github/workflows/`, `.github/actions/`, `CODEOWNERS`,
  `quest.toml`, or agent instructions, skills, or context (`AGENTS.md`,
  `CLAUDE.md`, `GEMINI.md`, `REVIEW.md`, `SKILL.md`, `AGENTS.override.md`,
  `.claude/settings*.json`, `.claude/`, `.agents/`, `.codex/`, and `.gemini/`
  rule/skill directories, or `packages/cli/assets/{CONTEXT.md,context/,skills/}`),
  its title marks no breaking change (`feat!:`), and no migration
  drops a table or column or truncates one.
- Its merge method is not in doubt: the base has a merge queue or `quest land`,
  or the repository allows a single method.

The PR's own build never lands it, so run an installed `quest`.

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
earliest one from an account with a role in the repository wins; the other
session deletes its own and is refused. Releasing or landing deletes the winner's, and `quest wait`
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

On GitHub, an author who cannot label their own fork PR can run `quest pr hold`
without a token. It still checks whether the PR is open and unheld, then
reports the skip on stderr and prints no token. The author can edit the body
once decisions are settled and run `quest pr ready` without a token. There is
no hold to release, so fork sessions must coordinate before editing a shared
PR. A contributor's review can still be recorded, with the upstream
review status left to a maintainer.

`quest pr land` takes no label: the head-pinned auto-merge or merge-queue entry
it creates is the queue signal, so a queued PR shows no hold. It refuses while
another session holds the PR, and releases this session’s hold after the checks pass. It needs the full 40-character
head SHA and refuses once the head moves, or while any check on it that
counts in `quest pr status` failed, required or not, naming each; pending checks do not block.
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
It also refuses while a [signal](merge-queue.md#signals-that-hold-a-head) holds the head,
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
base touches a [protected path](review.md#protected-paths) or reaches GitHub's 300-file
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
queues the PR for [`quest-land`](merge-queue.md#the-watchers-own-queue) instead, with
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
the queue unmerged shows why under `landing-stopped` in `quest pr status`.
GitHub keeps auto-merge across a writer's push, so disable it before pushing
to the PR; `quest pr status` and `quest wait` report a head that moved since.
The commands accept the same PR argument and authentication as
`quest wait`, and exit 0 when done, 3 when refused, 2 for invalid arguments,
and 1 for other failures.
