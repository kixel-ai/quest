# Send records

`quest setup` installs `Stop`, `SubagentStop`, and `SessionEnd` hooks for Claude
Code and Codex, plus a `Stop` hook for Antigravity (`agy`). They queue the session under `$XDG_STATE_HOME/quest/records`.
`SubagentStop` queues the parent in Claude Code so a flush also reads its
children. In Codex it queues the child. Claude Code also fires `SessionEnd`
for `claude mcp` commands, which have no session, so those queue nothing. Each hook that queues a record,
`quest review`, and `quest pr land` (for `/ingest/merges`) start `quest records flush`
in the background at low priority. Passes start at least 15 minutes apart, since
a pass runs token-max. The background flush is the scheduler: one per user takes requests
from the others and waits out the interval. Run by hand or from a timer,
`quest records flush` makes at most one pass and never waits for the next: when one is
running or started less than 15 minutes ago, it says so, leaves its request for a later flush, and
exits 0. After a pass that failed, or left a repository backing off, it doesn't wait out the 15 minutes. A separate OS lock keeps passes from overlapping,
which a [backfill](session-records.md) also waits for and holds. The scheduler exits once no stop queued since its
last pass, resend, or partly read transcript asks for another pass, so a queued
record waits at most 15 minutes with no other trigger. A resend or partly read
transcript from a pass run by hand or a timer waits for the next flush. The scheduler never stays to wait
out a failing group's backoff: the first flush a stop or timer starts after it
tries that group again. Heartbeats use an independent lock, so an hourly timer sends a due heartbeat even while a records pass holds the pass lock or waits out the 15-minute interval.

```console
$ quest records flush
2026-12-11T10:00:01.000Z sent 3 records of acme/app to https://kixel.quest/ingest/records
2026-12-11T10:00:01.500Z sent a heartbeat naming 3 ended sessions to https://kixel.quest/ingest/heartbeats
```

When queued sessions name a repository, each pass also prunes stale Git
worktree metadata and runs `git maintenance run --auto` on its shared main
repository at most once per day. The three-month expiry preserves recently
moved or temporarily unavailable worktrees. Live worktree directories are
never removed. Maintenance runs beside later passes and holds no flush lock, but
the flush exits only once it ends. Its failures are logged and do not fail the
flush. The same daily maintenance prunes routing, role, and started session
state older than its retention window and removes the deprecated
`$XDG_STATE_HOME/quest/cache-savings/` directory. Started-state cleanup also
runs in a detached process after a hook on a host without ingest configuration.
Those cleanup failures are logged and do not fail the flush.

No service runs: a host with no agent running sends nothing until the next
session stops. Hosts that should report while idle, such as always-on servers,
run `quest records flush` from an hourly OS timer, in the foreground. It starts no
background process, which systemd would kill with the timer's service. A killed flush abandons only
its current pass, which the next one repeats without waiting out the interval. Each
request to Kixel Quest or GitHub is given up on after 30 seconds at most, so a stalled one never holds the
lock. A queued or heartbeat file that is not JSON, or one missing its fields, moves to `corrupt/` beside it, which the next stop says. A flush that fails outside a pass,
as when it cannot take its lock, leaves the failure for the next stop to say.

A session whose routing was saved by `quest records route` or `quest review` is sent with its `routing`.
Other sessions carry `null`. A flush at least 45 minutes after the last
heartbeat posts `{"ended": [...]}` to Kixel Quest's `/ingest/heartbeats`, after its
records pass. The heartbeat names the sessions a flush found served since the
last heartbeat, even if a record upload failed. This lets the factory show when
a host goes quiet or a named record is missing. A failed heartbeat keeps its
sessions, stays due for the next flush, and is said by the next stop. A 401
stops records, reviews, and heartbeats until the ingest token changes.

With host metrics on (`quest setup --host-metrics`), each flush posts the gated
command runs and agent admission waits logged in `host-runs/` since the last pass
to `/ingest/host-metrics`. Set `QUEST_INGEST_URL` and `QUEST_INGEST_TOKEN` or use
`ingest.json` to specify the server and this host's token.
The upload contains only `host`, `at`, `gateRuns`, and `admitWaits`. A gate run
keeps its `repository` only when the server's `GET /ingest/repositories` lists it
at posting time. Otherwise the field is null. While that list cannot be read,
nothing is posted. The flush reports how many malformed, expired, or oversized log lines it skipped.
`quest records flush` samples no OS or cache-server metrics.
Linux cgroup v2 scopes report lower-bound CPU milliseconds and peak memory bytes for gate runs. Other platforms and hosts without a readable scope leave those fields null. Uploads stay queued under
`$XDG_STATE_HOME/quest/records/host-metrics` through an outage, an unreadable repository list, a 403, a 404, or a 5xx,
backing off from a minute to six hours, and entries older than a week are
dropped. A 401 stops uploads until the token changes, which sends what stayed queued.

Each pass sends fresh stops and their read retries first, then reprices historical
records. Each lane scans repository groups separately, starting with the newest
window. A group's window starts at its earliest eligible session in that lane.
The group gets an equal share of the remaining ten-minute scan budget among the
groups left in its lane. The last group can use all remaining time. If the budget
runs out, the flush requests another pass for work it hasn't started.

For each group, token-max reads sessions and their descendants by ID, then makes up to
four more targeted queries for missing ancestors and sessions named by the same waits.
Each ID is requested at most once per group in that lane. A full scan is needed only when a
session has a directory but no repository of its own and may need to borrow one from
another session in that directory after checkout deletion.
All these queries share the group's deadline. Each captures at most 1 GiB, forwards
interrupts, and reaps its complete process tree on POSIX and Windows. A timeout
backs off only that group in that lane. The group keeps its stops for retry.
After a successful scan, the flush posts `{"repositoryId": <id>, "records": [...], "breakages": []}`
with `Authorization: Bearer <token>`, one upload per group, each
queued session with its sub-agents. It lists no PRs: each record carries the
branches its session reached, and Kixel Quest [names the PRs](session-records.md)
they head, including one that opens later. `repositoryId` is the repository's GitHub ID
as a flush resolved its name, or for a review on a fork's own PR as `quest
review` found it, so a name another repository takes before the upload arrives
never moves its sessions. A fork review is sent under the name GitHub gives that
ID then, so a fork renamed while it waits keeps its own PR; one whose fork
GitHub no longer shows is dropped, and the next stop says so once.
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
A 422 checks GitHub live (except for fork reviews already resolved by ID): if the repository was renamed or transferred, the flush clears the cached served name and requests another pass instead of dropping the group; otherwise it drops the repository's group of records.
Any other failure keeps them queued, and the next stop says so once. A failing
repository retries on the first flush after its backoff, which starts
at one minute and doubles up to six hours. A flush checks for a missing token-max again on the next pass.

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
