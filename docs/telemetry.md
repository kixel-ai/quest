# Telemetry

Use [`quest query`](#querying-telemetry) for warehouse analytics and `token-max sessions` for local spend.

## Session records

When an agent session's turn ends in a checkout that uses Quest, `quest`
sends Kixel Quest one record of it, rebuilt each time, so a resend replaces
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
  `complete` is false when a request went unpriced, as when the catalog lacked a
  model's rates, and each model's `unpricedCodes` names why. `catalogRevision`
  identifies the price catalog and rules that priced it (both absent from
  token-max before 0.2.0). A flush also remembers a session whose record, or a
  sub-agent's, was incomplete, and resends it, rebuilt from its stop, once by
  the first pass after a different token-max package version or
  Quest [price catalog](#prices) is installed. Automatic repricing stops 90
  days after session start, when routing and waits may expire. token-max builds
  with unchanged version strings need a manual backfill.
  `quest records flush --reprice-incomplete [--since YYYY-MM-DD]` backfills
  older records as the first step of a flush pass: it asks the ingest server's
  `/api/query` (with the query token `quest query` reads) for the incomplete
  records it stores, and resends each whose transcript is on this host as
  stored, with only these fields and `catalogRevision` priced afresh.
- `quest records flush --resend-missing <owner/repo> --since YYYY-MM-DD`
  backfills sessions the store never received, as when a repository's hooks
  recognized no checkout. It asks `/api/query` which of this host's sessions are
  stored, queues the rest that belong to the repository, and flushes them. One a
  stored review round names is sent as that PR's reviewer, and any other
  `quest review` or `quest advise` turn as advising. It leaves and counts those
  whose repository, runner, or transcript it cannot tell, and routing and
  `rulesVersion` stay unknown. The store keeps one row per session, so running
  it twice adds nothing. `--dry-run` prints the counts and queues nothing.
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
- `turns` lists each turn's start and end, from Codex task events, Claude Code
  prompts and completed stop hooks, or Antigravity's steps. A turn with no
  recorded completion, as in a Claude sub-agent, a headless run, or a killed
  process, ends at its last recorded activity. ClickHouse measures active time within those intervals, excluding
  timed waits, and counts overlapping waits once in the total. Time between turns
  that no wait covers is `idle_ms`, and time before the first turn or after the
  last is `unknown_ms`, as is the turns' own time when `waits` is null, as for
  Antigravity, whose waits name no session. Rows from before `idle_ms` hold it null and count idle time as unknown.
- `emptyPolls` counts the responses that only polled a background command and
  saw nothing new, with their input tokens, cache reads included: a Codex
  `write_stdin` of no characters, or a Claude Code `Read`, `cat`, `head`, or
  `tail` of a running task's output file, slept before or not, that came back blank or
  unchanged.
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
verified 0-token `agy` quota rejections). On macOS an `agy` turn's transcript goes with its temporary home, so its
queue entry carries token-max's price, read before that home is removed. A flush sends it only where token-max lists no
transcript for the session, so none counts twice. The price token-max gave a session waiting for its PR is kept the same way,
so a later resend holds it once the transcript is pruned. With neither, the record holds the tokens the turn reported at zero cost,
marked incomplete, since only token-max prices a session. The flush keeps such a session until a PR opens on its branch.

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
which `quest start`, `quest iterate`, the session-start hook, and
`quest records flush` post, for repositories it serves. `v_hold_owners` reads each hold's newest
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
  `resolved_ops` or `pr_merged` once resolved, or `escalated` to a person.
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
`quest review` and `quest advise` start `quest records flush`
in the background at low priority. Passes start at least 15 minutes apart, since
a pass runs token-max and reads GitHub. The background flush is the scheduler: one per user takes requests
from the others and waits out the interval. Run by hand or from a timer,
`quest records flush` makes at most one pass and never waits for the next: when one is
running or started less than 15 minutes ago, it says so, leaves its request for a later flush, and
exits 0. Queued sending scans transcripts at most once per destination,
from its earliest eligible session start. A manual backfill scans separately. A separate OS lock keeps passes from overlapping.
A manual backfill waits only for an active pass, runs with the caller's settings,
then flushes queued records even if repricing failed. The scheduler exits once no stop queued since its
last pass, resend, or partly read transcript asks for another pass, so a queued
record waits at most 15 minutes with no other trigger. A resend or partly read
transcript from a pass run by hand or a timer waits for the next flush. The scheduler never stays to wait
out a failing group's backoff: the first flush a stop or timer starts after it
tries that group again:

```console
$ quest records flush
2026-12-11T10:00:01.000Z sent 3 records and 0 decisions of acme/app to https://kixel.quest/ingest/records
2026-12-11T10:00:01.500Z sent a heartbeat naming 3 ended sessions to https://kixel.quest/ingest/heartbeats
```

No service runs: a host with no agent running sends nothing until the next
session stops. Hosts that should report while idle, such as always-on servers,
run `quest records flush` from an hourly OS timer, in the foreground. It starts no
background process, which systemd would kill with the timer's service. A killed flush abandons only
its current pass, which the next one repeats. A flush that fails outside a pass,
as when it cannot take its lock, leaves the failure for the next stop to say.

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
which only an older `quest` sent. Only `quest test` logs cache savings, so a
host whose recipes run Cargo or Bun directly, as some do on Windows without
Nix, reports gate runs and no savings. Each entry's `repository` is kept only when the
ingest server's `GET /ingest/repositories` lists it, read as each pass posts,
and nulled otherwise, or for every entry when that list cannot be read. Cache savings include each unit’s cache lookup
time and SHA-256 key (which hashes keyed variables by value) and, for units
that ran, the batch finish time and whether they passed. Skipped units, units
without a lookup, and passes with malformed reports or changed inputs carry
no key. `quest records flush` samples no OS or cache-server metrics.
Run [`quest host-metrics`](host-metrics.md) separately for live snapshots. A gate run's line also keeps
`peakWorkingSetBytes`, the most a 500 ms sample saw its Linux scope hold less
clean file-backed page cache (`active_file + inactive_file - file_dirty - file_writeback`;
null for a run shorter than one sample or without a
scope), and `lane`, how the run was or waited to be admitted (`queue`, `quick`, `light`, or
`priority`; null when it failed before waiting), which stay on this host. Uploads stay queued under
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
harness, main model and effort, the question category (`DECISION_CATEGORIES` lists them; `v_decision_convergence`
counts a dialog that resumed sessions repeat once), and how the answer compared with the recommendation.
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

The server seeds each repository the App newly admits in the background, one at a time after every admission sweep (at startup, hourly, and on membership deliveries): the default branch's quest tree and root `flake.lock` pins, latest stable release, open issues, open PRs (including auto-merge and native queue membership), and upstream claim refs that did not land. A failed seed is logged and retried on the next sweep until it completes. Repositories with no branches still seed their issues, and the dashboard leaves the import count unknown until the seed completes. Enable Checks, Commit statuses, Contents, Issues and Pull requests read permissions and issue, pull request, review and release events on the App first. Seeded repositories are never seeded again automatically, including ones withdrawn or suspended and then readmitted: run `kixel-quest-sync-tree <owner/repo>` on the visibility server, with its GitHub App and ClickHouse environment, to reseed one.

## Engineering dashboard

Set both `CF_ACCESS_TEAM` and `CF_ACCESS_AUD` to serve the dashboard at `/`. Without them the
dashboard is disabled. Cloudflare Access protects the page, assets and named read-only reports.
The browser never needs a SQL token. Keep the Access policy separate from machine routes.

`GET /api/health` answers 503 while any of its checks degrades. `reviewSessions` lists the repositories whose review rounds of the last day name sessions the store lacks once the heartbeat staleness threshold has passed, and degrades when more than half of a repository's are missing, from more than one host. `workflowRedStreaks` never degrades: its `status` is `red` while it lists any streak. It lists each workflow of an admitted, unarchived repository whose latest completed `push` runs on the default branch, or `schedule` runs, concluded `failure`, `timed_out`, or `startup_failure` on GitHub, longest red first. A failed job its workflow tolerates does not count, and runs stored before their conclusion was recorded count by their jobs. Workflows are told apart by path. Two consecutive failures make a streak, or one for a workflow named for a release or deploy. Cancelled and skipped runs neither count nor end it, a green run or rerun does (of any event or branch for a failure that started no job, such as an invalid workflow file), and a workflow with no completed run in 30 days drops out. Each streak lists its repository's open `red/` quests, which may be about something else. `runawaySessions` never degrades: it lists the last hour's sessions costing at least both their role's p98 over the prior 28 days (`thresholds.roles`) and the p98 across roles over the prior 7 (`thresholds.costUsd`). `thresholdUsd` is the higher of the two. Below 50 sessions a `costUsd` is null and flags none: that role's, or every role's when it is the shared one. `unpricedModels` never degrades either: it counts the last 24 hours' sessions of each model the price catalog lacks, whose cost reads $0. Nor does `alertEscalations`: it counts the failures (`active`) whose alert was escalated to a person in the last 30 days and has not been resolved since, by that alert or a later one with its key, and whose PR (the one a `queue` alert names, else its fix) has not closed since, and lists the latest 50.

Overview (`#attention`) surfaces active regressions and alerts (sharing `/api/health`'s spend spike, runaway session, escape-rate, cache hit, unpriced model, alert escalation, and red workflow detectors alongside model throughput, CI failures, queue stalls/drops, expected host outages, and telemetry gaps), a 6-panel Grafana-style trend grid (7D / 14D / 28D), and an actionable backlog strip/table of untriaged issues and open PRs.
Backlog (`#projects`) lists repositories by actionable untriaged issue and PR counts (with `#projects/owner/repo` trend drill-downs and lagging upstream releases). Drafts count first; Merging includes GitHub auto-merge, GitHub's native queue, and candidates in a fresh Quest poll; Ready covers the remaining open PRs. After the initial GraphQL seed, signed enqueue and dequeue deliveries update native membership without API calls.

Spend & Quality (`#models/spend`, `#models/quality`, `#models/health`; `#models/experiments` redirects to `#models/health`) tracks consolidated spend trends, active runaway sessions, highest-spend open PRs, escape-rate trends, model throughput, and A/B experiment readouts, ended ones included. System (`#system/ci`, `#system/alerts`, `#system/caches`, `#system/fleet`, `#system/sources`) tracks CI/queue trends and backlogs, red workflows, alert remediation and escalations, cache hit rates, host health and GitHub limits, and telemetry stream freshness.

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
