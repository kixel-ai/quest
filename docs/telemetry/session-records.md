# Session records

When an agent session's turn ends in a checkout that uses Quest, `quest`
sends Kixel Quest one record of it, rebuilt each time, so a resend replaces
the last and the store follows the session as it grows. The store keeps the
latest upload, since one flush at a time sends a session's uploads, in order. The type is
`SessionRecord`, exported from `@kixel-ai/quest-core/record` with `parseRecord` and
`parseUpload`, which refuse a malformed record whole:

```json
{"harness":"claude","session":"7ef44bda-fb9b-436f-9ed8-9013d0f38d46","parent":null,"repository":"acme/app","branch":"quest/m0/login","quest":"quest/m0/login.md","pulls":[],"reachedBranches":[{"name":"quest/m0/login","first":"2026-11-14T00:06:12.270Z","last":"2026-11-14T00:31:40.120Z","headRepository":"acme/app","pull":null}],"role":"implementing","roleExplicit":false,"models":[{"model":"claude-opus-5-5","effort":"high","input":230,"cacheWrite":211500,"cacheRead":15800000,"output":88800,"cost":6.64,"complete":true}],"cost":6.64,"complete":true,"start":"2026-11-14T00:06:12.270Z","end":"2026-11-14T00:31:40.120Z","waits":[{"kind":"gate-queue","start":"2026-11-14T00:22:07.386Z","end":"2026-11-14T00:22:07.402Z","until":null},{"kind":"gate-run","start":"2026-11-14T00:22:07.402Z","end":"2026-11-14T00:24:51.020Z","until":null}],"gated":[{"command":"just test","start":"2026-11-14T00:22:07.386Z","admitted":"2026-11-14T00:22:07.402Z","end":"2026-11-14T00:24:51.020Z","cpu":null}],"shell":null,"split":null,"routing":null,"rulesVersion":"v0.37.0"}
```

- `pulls` holds only a PR this host knew: the one a `quest review` round
  recorded on. It is empty for every other session, and an older `quest` sent
  those it matched itself. Within a minute the server names the PRs of a session
  sent without any, from the branches it reached or its sub-agents' or parent's
  PRs, so one whose PR opens later needs no resend. `v_sessions` and every view
  over it read the result, and `sessions` keeps what was sent.
  Such a session's `quest` is null in `v_sessions`, since the one it sent is that of
  the branch it reached last. Join its PRs in `v_pulls` for theirs.
- `reachedBranches` lists each branch the session
  reached: its `name`, when it was `first` and `last` on it, the
  `headRepository` its checkout pushed to, and the `pull` it recorded taking on
  it, or null. The branch it started on is listed at the session's start. A
  checkout that pushes to two repositories lists each branch once
  for each, at the same times, and PRs from both name neither. A branch taken
  with another repository's PR is left out, and a session whose repository is
  unknown lists none. A review that recorded on no PR lists the branch it
  reviewed as its last, only where its checkout pushes, so a stranger fork's PR of
  the same name never counts. A record without the field, from an older `quest`,
  counts as having spent its whole time on `branch`, in its own repository.
- `models`, `cost`, and `complete` are token-max's price at API list rates;
  `complete` is false when a request went unpriced, as when the catalog lacked a
  model's rates, and each model's `unpricedCodes` names why. `catalogRevision`
  identifies the price catalog and rules that priced it (both absent from
  token-max before 0.2.0). A flush remembers a session whose record, or a
  sub-agent's, was incomplete, and resends it, rebuilt from its stop, once by
  the first pass after a different token-max package version or
  [price catalog](../telemetry.md#prices) is in use. Automatic repricing stops 90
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
- `role` is `reviewing` when `quest review` ran it as a reviewer or Codex marks
  it a review, else the one the session recorded for itself with
  [`quest records route --role`](../routing.md#headless-agents): implementing,
  iterating, reviewing, planning, or coordinating, so a writer that also runs
  `/quest-review` keeps its own. `roleExplicit` is true for these. It is false
  for any other, whose role the host only guesses, from its parent's or its
  branch, and the server guesses again as PRs open. A role without it stands.
  The server gives a sub-agent its parent's role
  unless that is coordinating. A session on a `quest-plan/` or `quest-import/`
  branch is planning. One with a PR is implementing if its first request came
  before the PR opened, otherwise iterating. One without a PR is implementing
  on a `quest/` branch, coordinating when its sub-agents have PRs, and
  interactive elsewhere.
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
	ended, and `cpu`, a lower-bound CPU measurement from Linux cgroup v2 scopes,
	null where the host could not read a scope. The gate logs
  each run as one line among the waits, and the record takes its
  `gate-queue` and `gate-run` waits from it.
- `shell` is null, as Quest samples no shell calls; records from an older
  `quest` list each call's `command` in
  groups of overlapping calls with the session's cgroup CPU. `gated` is null
  for a session on another host and counts the runs that ended since the
  window's start.
- A `command` is the program the gate ran plus its allowlisted subcommand when
  recognized, such as `cargo test` or `just test` — never its path or
  arguments, since a command line can carry a secret and records leave the host.
  A name that could itself be data is `?`. Older records may also contain
  semicolon-separated shell-script program lists such as `cd; cargo build; tail`.
- `split` is always null.
- `rulesVersion` is the version of the `quest` that queued the session's stop,
  whose rules it ran under; a sub-agent takes its nearest queued ancestor's,
  and a session no stop recorded one for reads `unknown`.

Transcripts stay on this host. Session records omit prompt and reply text.
Without an ingest token, hooks queue nothing. Each stop names its ingest
destination. A flush with no token or another destination leaves it queued.

No hook runs in a reviewer, so `quest review` queues each Claude Code, Codex, and Antigravity (`agy`) session it starts
the same way, each reviewer's, once the round's record names them, so reviewer spend reaches Kixel Quest
beside the writer's. A round that reuses its sessions runs no turn and queues nothing; each later round starts a
fresh CLI session and queues it. A failure to queue is said on stderr and never fails the round.
Each carries the PR the round recorded on, the branch it reviewed, and its role, reviewing, which a
flush takes over what it infers, so a session from the runner's review checkout or a detached one is sent on that PR, a
fork's included, and sent on the fork itself for a fork's own PR. The server gives a sub-agent it starts the same PR,
whichever checkout it runs in. A round that recorded on no PR counts toward a PR its branch heads in the repository the
checkout pushes to, never one on a stranger fork's of the same name.
