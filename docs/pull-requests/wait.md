# Wait for pull request activity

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
`quest wait pr` and single-repository `quest wait land` prefer a
repository-scoped read token ([GitHub credentials](github.md)) before falling
back to `GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`; multi-repository
`quest wait land` uses `GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`.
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
[record](../telemetry.md#session-records). A log it cannot write only
warns, keeping the exit code.
