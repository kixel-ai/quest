# Ingest endpoints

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
which `quest start`, `quest pr hold`, `quest pr handoff`, the session-start hook, and
`quest records flush` post, for repositories it serves. `v_hold_owners` reads each hold's newest
owner. Its `gone_at` is when that session's own host found its process gone;
null means unknown, not alive. Only the host that posted a session holding that
key may report `goneAt` (another host gets HTTP 422).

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

`quest review` posts to `POST /ingest/reviews` with the host's ingest token and
the repository's GitHub ID, `{"repositoryId", "runs", "outcomes"}`, as
`parseReviews` reads it. A run's `order`, when present, must be the ID of a
`quest review` status its sender set on its head. The newest ordered session a
person posts in a seat supersedes the open findings of their older ones there,
whichever arrives first, while a run with no order supersedes nothing beyond its
explicit outcomes. A maintainer's or orchestrator's acceptance has its own status's order, which places it after
the rounds it accepts without reordering them. An explicit outcome always outranks a supersession. Both a
moved-head acceptance and a moved-head clean replay on an identical diff can
include a `carried` run naming the original head and reason alongside the rounds
on the reviewed commit. Reviewed runs can also include the `askFirst` gates the
reviewers judged. The endpoint still accepts `diffDigest` and `rulesDigest` from
older clients, while PR state omits those digests; only local sessions can
supply a passing round to replay on an identical diff.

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

An alert receiver, the one [`quest land`](../merge-queue.md#alerts) and
[CI](../github-actions.md#alert-on-ci-failures) alert, posts what it did with each
alert to `POST /ingest/alerts` with an ingest token, up to 1,000 events from the
last 30 days at once. The App must admit every repository in the batch and the
token holder must have push access to each. A denial returns HTTP 422 and stores
no events, including resolutions.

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

The server limits live GitHub requests and PR-state repository checks per authenticated token.
Each route bucket allows a burst of 41 and refills at 41 per minute, based on two REST calls
per fresh writer check and GitHub's [5,000 requests per hour per installation](https://docs.github.com/rest/using-the-rest-api/rate-limits-for-the-rest-api#primary-rate-limit-for-github-app-installations).
`POST /ingest/pr-state`, `GET /ingest/github-token` and `GET /ingest/repositories`
have separate buckets. A PR-state batch reserves one check per distinct
repository before querying GitHub, while repository listing uses its request
budget because push grants are cached. HTTP 429 includes `Retry-After`.

With the same ingest bearer token, `GET /ingest/repositories` returns
`{"repositories":["owner/repo", ...]}` with the current lowercase names
covered by the Kixel Quest App that the token's holder can push to. On every
post to `/ingest/records`, `reviews`, `holds`, `merges` and, unless its sender is in
`QUEST_QUEUE_SENDER`, `queue`, including retries, the server checks the repository
ID and name, every review outcome's round, and that the holder can push to each
repository named. It stores no rows of a post it refuses, and answers HTTP 422,
which senders, unlike a 403, do not retry. When the post's
own repository is uncovered, closed to the holder, or its name and ID disagree, the 422
refuses it whole. The sender drops the refused group (except `/ingest/records`, which first checks
GitHub live and keeps the group queued if the repository was renamed or
transferred), reports it once, and
continues with other repositories. When only some review outcomes are on rounds of
such repositories, the 422 lists them as `{"error", "outcomes": [...]}`,
and `quest records flush` posts the run again without them and drops them.
The server keeps GitHub's answer for 15 minutes when the holder can push and one
minute when not. When GitHub does not answer, a post gets a 503, and the list
adds `"incomplete": true`, never naming what is missing. Either keeps the
records of those repositories queued and holds back no other's.

With the same ingest bearer token, `GET /ingest/prices` returns [the price
catalog](prices.md) as `token-max --prices-file` reads it, with the dated rates in
force and the aliases applied. Its strong `ETag` is the SHA-256 of the body, so it
changes with a deployed refresh or when a dated rate ends, and a request naming it
in `If-None-Match` gets an empty 304. It takes no OIDC, broker or query token,
reads neither ClickHouse nor GitHub, and spends no rate limit.

The Cache Worker reports anonymous and authenticated task-cache lookups to
`POST /ingest/task-cache` using `QUEST_TASK_CACHE_EVENTS_TOKEN_SHA256` (64 KiB
body limit, returning HTTP 204).

Opted-in hosts post gated command runs and agent admission waits to
`POST /ingest/host-metrics` with a host-scoped ingest token (10 MiB body limit),
as `{"host", "at", "gateRuns", "admitWaits"}` (every instant within the last
seven days). The server writes `host_gate_runs` and `host_admit_waits` under the
token's authenticated person and host, and refuses bodies with unknown or
retired fields (`spec`, `rollups`, `cacheSavings`, `cacheScrapes`) with HTTP 400
without storing any rows.

For `POST /ingest/ci` with a static ingest token (rate-limited to 512 posts/minute
per sender or run), the server looks up each repository by its posted name.
It refuses the whole post before storing any rows if the App
does not admit a repository or the token holder cannot push to it (422), or if
GitHub cannot confirm push access (503). A
[CI job using OIDC](../github-actions.md#post-ci-results) can post only its own
verified run attempt.
