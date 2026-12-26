# Telemetry

Use [`quest query`](#querying-telemetry) for warehouse analytics and `token-max sessions` for local spend.

## Session records

When an agent session's turn ends in a checkout that uses Quest, `quest`
sends Kixel Quest one record of it, rebuilt each time, so a resend replaces
the last and the store follows the session as it grows. The store keeps the
latest upload, since one flush at a time sends a session's uploads, in order. The type is
`SessionRecord`, exported from `@kixel-ai/quest-core/record` with `parseRecord` and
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
  `complete` is false when a request went unpriced, as when the catalog lacked a
  model's rates, and each model's `unpricedCodes` names why. `catalogRevision`
  identifies the price catalog and rules that priced it (both absent from
  token-max before 0.2.0). A flush also remembers a session whose record, or a
  sub-agent's, was incomplete, and resends it, rebuilt from its stop, once by
  the first pass after a different token-max package version or
  Quest [price catalog](#prices) is installed. Automatic repricing stops 90
  days after session start, when routing and waits may expire. token-max builds
  with unchanged version strings need a manual backfill.
  In a checkout of this repository, `bun scripts/records/backfill.ts reprice
  [--since YYYY-MM-DD]` backfills older records: it asks the ingest server's
  `/api/query` (with the query token `quest query` reads) for the incomplete
  records it stores, and resends each whose transcript is on this host as
  stored, with only these fields and `catalogRevision` priced afresh.
- `bun scripts/records/backfill.ts resend <owner/repo> --since YYYY-MM-DD`
  backfills sessions the store never received, as when a repository's hooks
  recognized no checkout. It asks `/api/query` which of this host's sessions are
  stored and queues the rest that belong to the repository for the next flush. One a
  stored review round names is sent as that PR's reviewer, and any other
  `quest review` turn, or one of the retired `quest advise`, as advising. It leaves and counts those
  whose repository, runner, or transcript it cannot tell, and routing and
  `rulesVersion` stay unknown. The store keeps one row per session, so running
  it twice adds nothing. `--dry-run` prints the counts and queues nothing.
- `role` is reviewing when `quest review` ran it as a reviewer, an earlier PR's
  `## Review` record names it so, or
  Codex marks it a review, else the one the session recorded for itself with
  [`quest records route --role`](routing.md#headless-agents): implementing,
  iterating, reviewing, planning, or coordinating, so a writer that also runs
  `/quest-review` keeps its own. Without one, a sub-agent takes its parent's role
  unless that is coordinating; one on a `quest-plan/`, `quest-recurring/`, or
  `quest-import/` branch is planning; one with a PR is implementing if its first
  request came before the PR opened, otherwise iterating; and one without is
  implementing on a `quest/` branch, coordinating when its sub-agents have PRs,
  and interactive elsewhere.
- `waits` holds each wait a tool timed: `gate-queue` and `gate-run` for an
  outermost `quest gate`, `pull` for `quest wait pr` with the first activity it
  printed as `until` (null on timeout), `merge-queue` for `quest wait land`
  and any `quest wait pr` that ended on `merged`, `removed_from_merge_queue`,
  `auto_merge_disabled`, or `auto-merge:moved`. A `person` wait, on an answer to
  a blocking question, appears only in records from an older `quest`.
  `quest gate` and `quest wait` log theirs under
  `$XDG_STATE_HOME/quest/waits` (`~/.local/state`), one file per day kept 90
  days, whenever `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, or `ANTIGRAVITY_CONVERSATION_ID` names the
  session; a Claude sub-agent's commands carry its parent's ID, so a wait goes
  to the one sub-agent of it running then in the wait's directory. Waits may
  overlap, as parallel gates do. `null` means they are unknown, as for a session
  on another host. Like token costs, waits count only
  those that ended since the window's start. A wait crossing the window's
  start counts from that instant.
- `turns`, each turn's start and end, and `emptyPolls`, the responses that only
  polled a background command and saw nothing new with their input tokens, come
  only from an older `quest`, which read them from the transcript. ClickHouse
  measures active time within the turns, excluding timed waits, and counts
  overlapping waits once in the total. Time between turns that no wait covers is
  `idle_ms`, and time before the first turn or after the last is `unknown_ms`, as
  is all of a session's time when it lists no turns, or the turns' own when
  `waits` is null.
- `gated` lists each outermost `quest gate` run: its `command`, when it
  asked to start, when it was `admitted` (null when it ended queued), when it
  ended, and `cpu`, null except in records from an older `quest`, which
  measured the command's. The gate logs
  each run as one line among the waits, and the record takes its
  `gate-queue` and `gate-run` waits from it.
- `shell` is null, as Quest samples no shell calls; records from an older
  `quest` list each call's `command` in
  groups of overlapping calls with the session's cgroup CPU. `gated` is null
  for a session on another host and counts the runs that ended since the
  window's start.
- A `command` is the name of the program the gate ran, such as `cargo` or
  `just`: never its path or arguments, since a command line can carry a secret
  and records leave the host. A name that could itself be data is `?`. An older
  `quest` also gave the subcommand, and each program a shell script ran, such as
  `cd; cargo build; tail`.
- `split` is always null.
- `rulesVersion` is the version of the `quest` that queued the session's stop,
  whose rules it ran under; a sub-agent takes its nearest queued ancestor's,
  and a session no stop recorded one for reads `unknown`.

Transcripts stay on this host. Session records omit prompt and reply text.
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

A flush checks `GET /ingest/repositories` before pricing sessions with token-max.
It drops groups that list leaves out and reports each once. A transient lookup failure
keeps records queued.

With `QUEST_INGEST_URL` and `QUEST_INGEST_TOKEN` both set, or `ingest.json`
naming the server and token, a flush posts
records, incidents, and heartbeats to that server's `/ingest/*`
with the ingest token, and uploads no transcripts. It posts queued review
runs to `/ingest/reviews`, and `quest-land` posts queue transitions and
snapshots to `/ingest/queue` asynchronously. Each post carries the repository's
GitHub ID and events. The server accepts snapshots only from a sender in
`QUEST_QUEUE_SENDER`. A snapshot lists eligible and testing PRs on one base.
The watcher refreshes unchanged and empty queues on its minute cadence so a
stalled queue can be distinguished from a missing watcher.

The server also takes the session behind each PR hold at `POST /ingest/holds`,
which `quest start`, `quest pr hold`, the session-start hook, and
`quest records flush` post, for repositories it serves. `v_hold_owners` reads each hold's newest
owner. Its `gone_at` is when that session's own host found its process gone;
null means unknown, not alive.

`POST /ingest/pr-state` answers, with the same ingest token, what Kixel Quest
knows of a batch of PRs. `packages/protocol/src/pr-state.ts` holds both parsers.
The body has up to 100 refs in each of `holds` (`{repositoryId, number, key}`) and
`pulls` (`{repositoryId, number}`), and names at least one PR and at most 25
repositories. The answer's
`holds`, and `writers` and `progress` (both for `pulls`), each match their refs
in order. A hold reads `ended` only when its recorded session is gone
and was posted by the asking token's own person. The server first asks GitHub
whether that person can push to every repository named. One it does not serve, or
they cannot push to, refuses the whole batch with HTTP 403, and an unanswered
check with 503. `quest pr status` and the commands that take a PR read whether its
hold ended there, `quest models --pr` its writers, and `quest review` its
review level and open findings. They need only the ingest token, never the query token.

Each `progress` entry's `attempts` are its runs, oldest first. One whose `ordered` is
false had no review status to order it, so it sorts last whatever ran after it.

Each entry's `replay` is the PR's latest passing review, for another
host to recognize the same change by. It holds the reviewed `head`, `mergeBase`,
`baseRef`, and `level`, a `diffDigest` and `rulesDigest`, and the `decisions` and
`askFirst` gates it recorded. `diffDigest` is the SHA-256 of the raw diff, and
`rulesDigest` of the review instructions and rules. It comes only from a run on a
writer's PR that was posted with both digests, `askFirst` (empty when no gate
tripped), a level, and a review status order, by someone who could push. It is
null when there is no such run, a later run had open findings, or a maintainer
ever accepted open findings on the PR, since an acceptance has no order. Review posts to `/ingest/reviews`
may send `diffDigest`, `rulesDigest`, and `askFirst` on a reviewed run. A carried
run repeats the source run's `decisions`; its `askFirst` gates remain on the
source reviewed run until the server-side carried-field deployment is complete.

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

An alert receiver, the one [`quest land`](merge-queue.md#alerts) and
[CI](github-actions.md#alert-on-ci-failures) alert, posts what it did with each
alert to `POST /ingest/alerts` with an ingest token, up to 1,000 events from the
last 30 days at once:

```json
{"events":[{"id":"ci:acme/app:Nightly:main:1","at":"2026-12-23T10:00:00Z","source":"ci","repository":"acme/app","key":"ci:acme/app:Nightly:main","title":"Nightly failure on acme/app main","action":"received"}]}
```

- `source`, `key` and `title` are the alert's own: `source` is `ci`, `queue`,
  `red_suite`, `landing_check`, or `host`. `repository` is its `repo` in lowercase.
- `id` is the `key`, a colon, and the receiver's own cycle ID. Every event from an
  alert's first post to its resolution shares one; the failure's next alert after
  that starts another.
- `action` is `received` for every alert post taken, followed by what was done with it:
  `started`, `deduped`, or `followed_up`. Later come `retried`, `pr_opened`, then
  `resolved_ops`, `pr_merged` or `filed_issue` (naming the issue in `reason`) once
  resolved, or `escalated` to a person.
  `fallback_discord` means the alert was only announced. Post `resolved_ops` once an
  escalated failure recovers too, or it stays active for 30 days unless its PR closes.
- `host` (the one the alert is about), `threadId`, `pr` (required by `pr_opened`
  and `pr_merged`), `model`, `durationMs`, and `reason` are left out when unknown.

A malformed event refuses the whole post, and reposting an event with the same
`id`, `action` and `at` replaces it. `v_alert_funnel` follows each cycle, and
`ui_alert_health` sums those opened in the last 1, 7 and 30 days by source and
repository, its row without either being the total. An alert counts as
auto-resolved when it was resolved and never escalated. MTTR runs from its first event to its first
resolution after any escalation.

With the same ingest bearer token, `GET /ingest/repositories` returns
`{"repositories":["owner/repo", ...]}` with the current lowercase names
covered by the Kixel Quest App that the token's holder can push to. On every
post to `/ingest/records`, `reviews`, `holds`, `merges` and, unless its sender is in
`QUEST_QUEUE_SENDER`, `queue`, including retries, the server checks the repository
ID and name, every review outcome's round, and that the holder can push to each
repository named. It stores no rows of a post it refuses, and answers HTTP 422,
which senders, unlike a 403, do not retry. When the post's
own repository is uncovered, closed to the holder, or its name and ID disagree, the 422
refuses it whole. The sender drops the refused group, reports it once, and
continues with other repositories. When only some review outcomes are on rounds of
such repositories, the 422 lists them as `{"error", "outcomes": [...]}`,
and `quest records flush` posts the run again without them and drops them.
The server keeps GitHub's answer for 15 minutes when the holder can push and one
minute when not. When GitHub does not answer, a post gets a 503, and the list
adds `"incomplete": true`, never naming what is missing. Either keeps the
records of those repositories queued and holds back no other's.

A timer reads its own environment, so give it
both variables too, or set neither anywhere and keep the server and token in
`$XDG_CONFIG_HOME/quest/ingest.json` (`{"url": "https://...", "token":
"..."}`), which every hook, `quest records flush`, `quest review`, `quest-land`, and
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
and `quest review` start `quest records flush`
in the background at low priority. Passes start at least 15 minutes apart, since
a pass runs token-max and reads GitHub. The background flush is the scheduler: one per user takes requests
from the others and waits out the interval. Run by hand or from a timer,
`quest records flush` makes at most one pass and never waits for the next: when one is
running or started less than 15 minutes ago, it says so, leaves its request for a later flush, and
exits 0. After a pass that failed, or left a repository backing off, it doesn't wait out the 15 minutes. Queued sending scans transcripts at most once per destination,
from its earliest eligible session start. A separate OS lock keeps passes from overlapping,
which a [backfill](#session-records) also waits for and holds. The scheduler exits once no stop queued since its
last pass, resend, or partly read transcript asks for another pass, so a queued
record waits at most 15 minutes with no other trigger. A resend or partly read
transcript from a pass run by hand or a timer waits for the next flush. The scheduler never stays to wait
out a failing group's backoff: the first flush a stop or timer starts after it
tries that group again.

```console
$ quest records flush
2026-12-11T10:00:01.000Z sent 3 records of acme/app to https://kixel.quest/ingest/records
2026-12-11T10:00:01.500Z sent a heartbeat naming 3 ended sessions to https://kixel.quest/ingest/heartbeats
```

When queued sessions name a repository, each pass also prunes stale Git
worktree metadata and runs `git maintenance run --auto` on its shared main
repository at most once per day. The three-month expiry preserves recently
moved or temporarily unavailable worktrees. Live worktree directories are
never removed. Maintenance failures are logged and do not fail the flush.

No service runs: a host with no agent running sends nothing until the next
session stops. Hosts that should report while idle, such as always-on servers,
run `quest records flush` from an hourly OS timer, in the foreground. It starts no
background process, which systemd would kill with the timer's service. A killed flush abandons only
its current pass, which the next one repeats without waiting out the interval. Each
request to Kixel Quest or GitHub is given up on after 30 seconds at most, so a stalled one never holds the
lock. A queued file that is not JSON, or a session stop missing its fields, moves to `corrupt/` beside it, which the next stop says. A flush that fails outside a pass,
as when it cannot take its lock, leaves the failure for the next stop to say.

A session whose routing was saved by `quest records route` or `quest review` is sent with its `routing`.
Other sessions carry `null`. A flush at least 45 minutes after the last
heartbeat posts `{"ended": [...]}` to Kixel Quest's `/ingest/heartbeats`, after its
records pass. The heartbeat names the sessions a flush found served since the
last heartbeat, even if a record upload failed. This lets the factory show when
a host goes quiet or a named record is missing. A failed heartbeat keeps its
sessions, stays due for the next flush, and is said by the next stop. A 401
stops records, reviews, and heartbeats until the ingest token changes.

With host metrics on (`quest setup --host-metrics`) and `QUEST_INGEST_URL` and
`QUEST_INGEST_TOKEN`, or `ingest.json`, naming an ingest server and this host's token for it, each
flush also posts the `host-runs/` entries (gated command runs and agent admission
waits) logged since the last to `/ingest/host-metrics`, as
`HostMetricsUpload` in `packages/core/src/host-metrics.ts` defines, with
only the `spec` fields Node reports on every OS and no rollups, cache scrapes, or
cache savings, which only an older `quest` sent. Each entry's `repository` is kept only when the
ingest server's `GET /ingest/repositories` lists it, read as each pass posts,
and nulled otherwise. While that list cannot be read, nothing is posted. The flush says how many malformed or
expired log lines it skipped.
`quest records flush` samples no OS or cache-server metrics.
Gate runs leave every resource null, since the gate measures none. Uploads stay queued under
`$XDG_STATE_HOME/quest/records/host-metrics` through an outage, an unreadable repository list, a 403, a 404, or a 5xx,
backing off from a minute to six hours, and entries older than a week are
dropped. A 401 stops uploads until the token changes, which sends what stayed queued.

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
Breakages are left to Kixel Quest, which reads each landed PR's `## Caused by`
from its body as it closed, whether GitHub merged it or the merge queue landed
and closed it. An edit after the landing changes nothing.
Each record is checked with the server's own parser before it is posted. A 2xx clears the
stops it sent. A session token-max does not list yet gets one more pass before its stop is dropped and said. If token-max skipped lines or reported deferred bytes (a line it had not yet
read when it scanned) in a session or its sub-agents, it keeps the stop for one more
pass so the next upload can replace the partial record. A fully read transcript with unknown
model pricing clears on the first successful upload. Hooks that fire during a
pass leave their own entries for the next pass. A 401 stops uploads
using that credential until it changes, which sends the stops still queued; until then a flush
drops only those older than 90 days. A 403, which a proxy before the server may answer, is retried
as any other failure is. A batch refused with 400 or 413
is split until each refused record is alone, so the rest are stored. A record refused alone, or
by the check before posting, moves to `$XDG_STATE_HOME/quest/records/quarantine/`
with the reason. The flush and the next stop say so. PR holds refused with 400, 413, or 422
are split and set aside the same way. Nothing sends or deletes a quarantined file, so remove it once read.
A 422 drops the repository's group of records.
Any other failure keeps them queued, and the next stop says so once. A failing
repository retries on the first flush after its backoff, which starts
at one minute and doubles up to six hours. A flush checks for a missing token-max again on the next pass.

The server still takes `POST /ingest/decisions` from an older `quest`, which
read each answered question and unasked `Agent:` choice from the transcript.
This one posts none.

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
reported again with `--pr`, or a landed fix names it on its culprit's
`## Caused by` line, as `(incident https://alerts.example/1)`, in its body as it
lands (for a fix already landed, report it with `--pr` instead): when Kixel
Quest indexes the landed fix, it records the fix's breakage under the incident's
ID, so it replaces the open one as one record holding the culprit, the fix, and
the incident. One fix closes several incidents of a
culprit with a line for each. `--found` is one of `check`, `reviewer`, `queue`,
`canary`, `person`, or `customer`, and `--at` sets when it was found, as
an ISO 8601 date and time with a `Z` or offset, by default now. Reverts and red default-branch runs are not reported here: the
store reads them from GitHub itself.

## Prices

Quest carries its own [models.dev](https://models.dev) catalog in
`packages/cli/assets/prices/` and passes it to every `token-max` run as
`--prices-file`, from `$XDG_CACHE_HOME/quest/prices/` (else `~/.cache`). A new model needs only a Quest
change:

- `just prices` refreshes `models.json`. A model the fetch drops keeps its last
  known rates in `retired.json`, marked deprecated. A fetch that drops a provider
  or over a tenth of the models, or zeroes a rate, fails unless `accepted.json`
  names the change, as `{"provider": "ai21", "change": "removed"}` or
  `{"provider": "baseten", "model": "some-model", "change": "zeroed"}`. An entry
  that matches no change fails too, so empty the list before the next refresh.
- `dated.json` holds rates that end on a known date, which replace a model's
  `models.json` rates until then. The date is compared with when Quest prices a
  session, not with each request, so a session priced after the date gets the new
  rates even for earlier requests
  ([kixel-ai/token-max#520](https://github.com/kixel-ai/token-max/issues/520)).
- The written catalog adds a known provider alias for Antigravity's
  `gemini-4-hydrogen-tiered` label, sharing the Google catalog row for
  `gemini-4-hydrogen`. ACP advertises the tiered label while `agy models` names
  the untiered model, so without the alias the same billable run prices to 0 as
  `missing_catalog_rate`. An explicit catalog row is left as written, and
  unknown tiered labels remain unpriced.

## Querying telemetry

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
`v_milestones` and `v_burndown`, `v_open_prs` (these three and `v_quests` leave out
archived repositories), `v_landed` (PRs merged on
GitHub or landed by the trusted merge queue, with the head the queue tested),
`v_pr_review_coverage` (which landed head a passing review names),
`v_pr_cost` (spend by role plus the spend of later `## Caused by` fixes),
`v_pr_benchmark` (tokens, observed CPU, measured, idle, and unknown time, and risk
for the current PR head), `v_pr_review_rounds` (individual reviewer rounds),
`v_review_scores` (weekly scores by seat, model and effort with distinct mature PRs
and 7-day escapes per score), `v_model_cells` (cost, review rounds, first-round findings, and 7-day
escaped-bug rate by size, role, model, and effort), `v_escaped_bugs`,
`v_host_health`, `v_sessions` (each session once: a resumed Claude Code session keeps
its latest snapshot, with the routing, experiments, and PRs of the earlier ones, whose
IDs and roles it lists in `snapshots` and `roles`), `v_pr_writers` (the one harness,
model, and effort that wrote most of each PR), `v_pr_rounds` (each PR's gating rounds and
first-round findings), `v_priced_sessions` (sessions with whether
their price is complete), `v_sized_sessions` (priced sessions with their routed
size, else their quest's size when they started, else their only PR's size),
and `v_session_pulls`. The dashboard's Models & Spend tab
reads one row per PR from `ui_writer_pulls` (the writer that ran, its A/B
assignments, lifetime cost with later fixes, and mature 7- and
28-day escapes), `ui_reviewer_pulls` (each reviewer seat's cost, finding
outcomes, unique catches, and missed escapes), and `ui_pr_coverage` (each
landed PR's sessions by host). A query may read the raw
tables too, which read deduplicated as well. Queries run as a read-only
ClickHouse user limited to 10 seconds, 1 GB of memory, and 100,000 result rows.

The server seeds each repository the App newly admits in the background, one at a time after every admission sweep (at startup, hourly, and on membership deliveries): the default branch's quest tree and root `flake.lock` pins, latest stable release, open issues, open PRs (including auto-merge and native queue membership), and upstream claim refs that did not land. A failed seed is logged and retried on the next sweep until it completes. Repositories with no branches still seed their issues, and the dashboard leaves the import count unknown until the seed completes. Enable Checks, Commit statuses, Contents, Issues and Pull requests read permissions and issue, pull request, review and release events on the App first. Seeded repositories are never seeded again automatically, including ones withdrawn or suspended and then readmitted: run `kixel-quest-sync-tree <owner/repo>` on the visibility server, with its GitHub App and ClickHouse environment, to reseed one.

## Engineering dashboard

Set both `CF_ACCESS_TEAM` and `CF_ACCESS_AUD` to serve the dashboard at `/`. Without them the
dashboard is disabled. Cloudflare Access protects the page, assets and named read-only reports.
The browser never needs a SQL token. Keep the Access policy separate from machine routes.

`GET /api/health` answers 503 while any of its checks degrades. `webhookRedelivery` degrades while a GitHub delivery has failed and no retry has succeeded (`unresolvedGuids`). One still failing after GitHub's three-day redelivery window is lost: it is logged, moves to `expiredCount`, and no longer degrades. `reviewSessions` lists the repositories whose review rounds of the last day name sessions the store lacks once the heartbeat staleness threshold has passed, and degrades when more than half of a repository's are missing, from more than one host. `workflowRedStreaks` never degrades: its `status` is `red` while it lists any streak. It lists each workflow of an admitted, unarchived repository whose latest completed `push` runs on the default branch, or `schedule` runs, concluded `failure`, `timed_out`, or `startup_failure` on GitHub, longest red first. A failed job its workflow tolerates does not count, and runs stored before their conclusion was recorded count by their jobs. Workflows are told apart by path. Two consecutive failures make a streak, or one for a workflow named for a release or deploy. Cancelled and skipped runs neither count nor end it, a green run or rerun does (of any event or branch for a failure that started no job, such as an invalid workflow file), and a workflow with no completed run in 30 days drops out. Each streak lists its repository's open `red/` quests, which may be about something else. `runawaySessions` never degrades: it lists the last hour's sessions costing at least both their role's p98 over the prior 28 days (`thresholds.roles`) and the p98 across roles over the prior 7 (`thresholds.costUsd`), whose higher is `thresholdUsd`. Coordinating sessions answer to the shared p98 alone, since their own is set by the runaway sessions it should catch. Below 50 sessions a `costUsd` is null and flags none: that role's (coordinating excepted), or every role's when it is the shared one. `unpricedModels` never degrades either: it counts the last 24 hours' sessions of each model the price catalog lacks, whose cost reads $0. Nor does `alertEscalations`: it counts the failures (`active`) whose alert was escalated to a person in the last 30 days and has not been resolved since, by that alert or a later one with its key, and whose PR (the one a `queue` alert names, else its fix) has not closed since, and lists the latest 50.

Callers share one evaluation of the checks for up to a minute, and the server renews it in the background, so `checkedAt` can trail the request. All queries in an evaluation share a five-second deadline. Slower informational checks can appear unavailable on the dashboard without degrading health. `webhookRedelivery` is always current, and an evaluation that could not read an alerting check is not reused. A `?stale=` other than the configured threshold has its own evaluation.

`GET /api/runaways` takes the same token and answers only the runaway sessions, as `{ "count", "sessions" }`, or 503 when they could not be read. `quest pr status` and `quest records flush` read it and fall back to `/api/health` if the server answers 404 or a login proxy redirects.

Overview (`#attention`) surfaces active regressions and alerts (sharing `/api/health`'s spend spike, runaway session, escape-rate, cache hit, unpriced model, alert escalation, and red workflow detectors alongside CI failures, queue stalls/drops, expected host outages, and telemetry gaps), a 6-panel Grafana-style trend grid (7D / 14D / 28D), and an actionable backlog strip/table of untriaged issues and open PRs.
Backlog (`#projects`) lists repositories by actionable untriaged issue and PR counts (with `#projects/owner/repo` trend drill-downs and lagging upstream releases). Drafts count first; Merging includes GitHub auto-merge, GitHub's native queue, and candidates in a fresh Quest poll; Ready covers the remaining open PRs. After the initial GraphQL seed, signed enqueue and dequeue deliveries update native membership without API calls.

Spend & Quality (`#models/spend`, `#models/quality`, `#models/health`; `#models/experiments` redirects to `#models/health`) tracks consolidated spend trends, active runaway sessions, highest-spend open PRs, escape-rate trends, each model's session durations, and A/B experiment readouts, ended ones included. System (`#system/ci`, `#system/alerts`, `#system/caches`, `#system/fleet`, `#system/sources`) tracks CI/queue trends and backlogs, red workflows, alert remediation and escalations, cache hit rates, host health and GitHub limits, and telemetry stream freshness.

While visible, the page refreshes every minute and pauses in an open detail drawer.
The dashboard migration removes the old database account. Coordinate the package upgrade with removal
of external dashboard provisioning and take a database backup before upgrading.

## Correcting indexed breakages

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
[`packages/server/src/main.ts`](../packages/server/src/main.ts) lists.
