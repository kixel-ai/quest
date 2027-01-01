# Gate CPU-heavy commands

`quest gate [--cpus <count>] [--memory <size>] [--timeout <duration>] [--tail <lines>] <command> [args...]` holds a CPU-heavy command until the host has room for it,
across all of a user's repositories and worktrees (`quest gate status` prints
the host snapshot below):

```sh
quest gate bun run test
quest gate cargo build --release
quest gate --timeout 90m cargo test --workspace
quest gate --cpus 12 --memory 20G lake build
```

Gate a command by the CPU it may use, not by how long it runs. Leave model
calls, such as `quest review`, long-running servers, and quick tools such as
formatters out of the gate: the first two wait rather than compute, a server
would hold its CPUs for its lifetime, and a quick tool would only wait for room
it barely uses. Unless given `--cpus` or `--memory`, `quest gate` runs
`quest review`, `quest check`, and `quest wait` at once and says so on stderr,
with no reservation, log entry, or repeated-failure notice; the deadline,
`--tail`, cancellation, and cleanup below still apply.

Arguments, working directory, environment, terminal streams, and the exit
status pass through. Quest never loads the working directory's `.env` files, as
Bun otherwise would, so a repository's `.env.development` cannot override the
variables a gated build was given. [`quest test`](ci.md) gates each of its tasks
itself, so `just check` and `just test` need no gate around them.

A nested gate, inside an already admitted command, runs on that command's
reservation, at once, one at a time. Any beside it, such as the tasks of a
`quest test` in the pre-push hook of a gated `git push`, waits for room of its
own, or until the one before it ends, so a full host still makes progress. A
nested command that declares more than the one around it raises that reservation
while it runs.

`--tail <lines>` holds the command's output and prints its last lines once it
exits, keeping its status, which `| tail` would lose.

Over SSH, gate the remote command on its own non-pty connection. In a POSIX
shell, use `exec` so the gate replaces the shell as the last command:

```sh
ssh -S none host 'cd <dir> && exec quest gate cargo test'
```

With cmd.exe or PowerShell, run plain `quest gate` as the session's last
command. The local SSH client runs outside the gate. If the SSH server leaves
the gate's parent running after disconnect, the deadline still bounds the
remote command.

## Reservations

Each command reserves CPUs and memory from its start to its end. The defaults
are 4 CPUs and the smaller of 4 GiB or a quarter of the host's memory. Learned
peaks can raise either reservation. Use these options to set them explicitly.

- `--cpus <count>` sets the CPUs. It does not limit what the command may use.
- `--memory <size>` sets the most memory it will use, with a unit: `K`, `M`, `G`,
  and `T`, or `KiB` to `TiB`, are powers of 1024, and `KB` to `TB` of 1000. A
  command that declares at most 1 GiB defaults to 1 CPU and qualifies as
  light within the CPU limits below.

In [`quest test`](ci.md), a task's `cpus` and `memory` do the same.
Declared `cpus` also sets its automatic `QUEST_WORKERS`, even above the JS
cap of 24. On Linux, automatic Bun commands use that cap, including
non-workspace script tasks. This count respects host and caller CPU limits and
scales down proportionally on overcommit. A
`phase = "fast"` test, or a small JavaScript suite with at most 16 test files, is
light without declaring anything, unless it is a Cargo workspace task or uses the
`mbx` cache.

A command that declares more than the host has says so and reserves all of it.

### Local peak CPU

An explicit `--cpus` or `quest.toml` `cpus` always wins. Otherwise, on Linux
with a systemd scope, Quest samples the process tree's cgroup v2 `cpu.stat`
about once a second. It divides CPU time used by wall time over sliding
five-second windows, taking the highest result rounded up to whole cores.
Late polls can stretch a window to ten seconds. Short runs count their
observed CPU time over five seconds, treating the remaining time as idle.

Quest reserves the 90th percentile of the last 20 measured peaks, at least
the default and at most the host CPU budget. Each sample expires after 14
days, so a weekly task can use its previous peak and an idle one starts fresh.
Without measurements the defaults stand. The gate and `quest admit` count
these reservations even before CPU pressure rises.

Successful runs, deadlines and failures above the default contribute peaks.
Quest skips explicit CPU reservations and runs where `quest test` granted more
`QUEST_WORKERS` than the original default, even if the learned reservation was
higher. Learned CPUs are reserved before dividing spare workers and do
not raise the starting worker count. This keeps spare workers from turning
into permanent reservations.

Learning never qualifies a task to pass others in line. A light task can
still pass with a learned peak of 2 CPUs, allowing for a fraction of a core
beside one worker. A higher peak, or an explicit declaration above 1 CPU,
takes away that privilege.

### Local peak memory

An explicit `--memory` or `quest.toml` `memory` always wins. Otherwise Quest
reserves at least the default above (1 GiB for a light task) or the 90th
percentile of the last 20 measured peaks plus 10%, whichever is greater. It
rounds up to whole bytes and caps the reservation at the host's usable memory,
including Linux cgroup limits. Even one sample counts. A light task whose
prediction grows past 1 GiB loses the privilege of passing others in line.

On Linux, Quest samples the command's systemd scope. It keeps the most memory in
use minus active and inactive file cache, plus swap. Short spikes between samples can be missed. On Windows the Job
Object supplies the peak committed memory of the whole job. On macOS and Linux
without scopes, Quest uses declarations and defaults. A single process's peak
would miss parallel workers.

Successful runs, exit 137 and other failures above the default memory
reservation contribute samples.

### Oversized declarations

A reservation far above what a command uses keeps others waiting for room that
sits idle. After a successful run, the outermost gate prints one notice when an
explicit `--cpus` or `--memory`, or the `quest.toml` equivalent, was at least
three times the measured peak:

```text
quest gate: this command reserved 32 GiB of memory and 16 CPUs but its processes peaked at 100 MiB (at most 200 MiB in its last 3 runs) and 1 CPU. Omit --memory and --cpus to let Quest learn what it needs, unless a cold run needs more.
```

It only advises: an explicit reservation still always wins, however small the
learned peaks are. The notice needs all of these:

- The command itself ran for at least five seconds, the window a CPU peak is
  averaged over, and exited 0. Cancelled runs, CI, and `quest-land`
  print nothing.
- It held more than the default: 4 CPUs, or the smaller of 4 GiB or a quarter of
  the host's memory. Quest judges what the command held, after cutting a
  declaration to what the host has.
- For memory, at least three runs are in its [profile](#local-profiles), and the
  reservation is three times the highest of them. A cold build therefore
  keeps warm ones quiet until 20 more runs have passed.
- For CPUs, `quest test` gave the task at least as many `QUEST_WORKERS` as it
  reserved.
- It is not a workspace task, which declares once for units of every size.

Only the command's own processes count. Work it hands to a daemon, such as the
Nix daemon or a container engine, does not show, so keep a declaration made for
that work.

A command that runs other gates has no profile, so one run decides, measured
across its whole process tree on Linux. Gates that run for under a second may
be missed, so that peak is a lower bound. The notice then suggests trimming the
declaration, since omitting it would teach Quest nothing. For a `quest.toml` task
it suggests lowering `memory` or `cpus` toward what the task's heaviest run
needs. Nothing is printed where the peak is not measured: CPUs off Linux, and on
Windows the memory of a command that runs other gates.

### Local profiles

For both resources, external cancellations and nested standalone
gates contribute none. Neither does a run in which a nested gate ran, such as
`git push` with a gated hook or `just test`: the nested commands may hold
reservations of their own, which a peak learned from the whole tree would count
twice. Such a wrapper keeps its default or declared reservation.

Profiles stay on this host under `$XDG_STATE_HOME/quest/gate`, separate from
leases. Memory uses `profiles-v1-<host>.sqlite` and CPU uses
`cpu-profiles-v1-<host>.sqlite`. To reset CPU history immediately, remove
the CPU database and its `-wal` and `-shm` files while no gates are running.
They work without telemetry consent and are never uploaded. Sibling worktrees
and PID namespaces sharing that directory reuse the same profiles. Quest
identifies a repository by its origin's `owner/repo`, then by its common Git
directory, or by the working directory outside Git. It keys a test by task and,
for a single workspace unit, member name. A standalone gate stores only a
SHA-256 digest of the command arguments after removing wrappers. The CPU
database hashes both the repository and command keys.

## Admission

Commands start first come, first served, once all hold:

- **Its CPUs are free**: those it reserves, on top of those of the commands
  running and waiting ahead, are at most the host's logical CPUs, or 4 on a smaller
  host.
- **Its memory is available**, on top of that of each command waiting ahead and
  what each one running reserved but does not hold yet, since a build may stay
  small for minutes before it grows. What a command holds is read from its Linux
  systemd scope and those nested in it every 5 seconds; elsewhere, its whole
  reservation counts until it ends. On Linux no command starts while some
  task stalls for memory for 25% of the last 10 seconds, or 15% of both the last
  10 and 60, half or less of what makes systemd-oomd kill by default. That is PSI
  `some` in the `memory.pressure` of the cgroup gated commands run in, or
  without one, in `/proc/pressure/memory`.
- **The CPUs are not saturated**, whatever saturates them, such as builds inside
  the Nix daemon or a CI guest. On Linux that is some task waiting for a CPU for
  40% of the last 10 seconds, or 15% of both the last 10 and 60 (PSI `some` in
  `/proc/pressure/cpu`). On macOS it is a load average per CPU of 2 over the last
  minute, or 1.5 over both the last one and five. Windows, and Linux without PSI,
  skip this check. Once pressure eases, waiting commands start in order, 10
  seconds apart, until the longer average is below its level too.

A command with none running or waiting ahead needs neither free CPUs nor calm
ones, and only the memory one reserves by default, whatever it declares, so a
host busy with other work still runs one at a time. On macOS it needs no free
memory at all, since macOS keeps little free and compresses or swaps instead.

Up to two light commands at a time may start ahead of heavier ones that wait,
once their own CPUs and memory are free. They stop as soon as the first of those
waiting would fit without them, so a stream of light commands never holds back a
heavy one for longer than those already running take.

Available memory is Linux's `MemAvailable`, macOS's `vm_stat` with file cache
and purgeable memory counted as free, as Activity Monitor does, or what Windows
reports. On Linux it is also bounded by the memory caps on the user manager's
`background.slice`, where gated commands run, or in a container without a user
manager, on the caller's own cgroup, and on every cgroup above either. What those
hold in swap counts as used. While at least 80% of the host's swap is used and at
most the smaller of 20% of memory or 10% plus 8 GiB is available, near where
systemd-oomd kills, none counts as available.

A waiting gate prints why and its place, then backs off from 250 milliseconds at
the head of the line to at most 2 seconds deeper in the queue, with jitter. It
waits without a deadline, checking again after each backoff.

Each gate holds a lease in a SQLite database under `$XDG_STATE_HOME/quest/gate`
(`~/.local/state` by default) named for its layout's version and the host. A gate
judges whether another still runs by its process ID, so on Linux each PID
namespace, such as a sandbox's, has a ledger of its own that does not count the
host's. Callers whose sandbox forbids writing there share one under the temporary
directory instead, and warn that it does not count the host's; any other error,
such as a full disk, fails the gate. A lease ends once its gate exits, however it
died; on macOS and Windows, which offer no cheap way to tell a reused process ID,
within a minute. When a gate died before its command's systemd scope, the next
one stops that scope, and the reservation stands until it has. A damaged ledger is
renamed with a `.corrupt` suffix, and a new one made.

With `QUEST_GATE_PRIORITY=1`, set where a check that lands PRs starts, such as a
merge queue build's workflow, a gate passes the others and the CPU checks, waiting only
for memory beside the commands running and the priority gates ahead of it, and no light command passes it. Its command gets
`MBX_SCHEDULER_PRIORITY=normal` unless it sets its own, so
[mbx](https://github.com/jdx/mr-boxington), where installed, schedules its
compiles ahead of lower-priority builds.

## Deadline

A command gets 55 minutes from admission, or what `--timeout` allows; a nested
gate has a deadline only when given one. Gate exits 124 once it expires, and
also passes through a 124 the command returns. At expiry, or when the gate's
parent exits, the gate asks the command to stop and kills what remains two
seconds later. Windows ends the job at once.

## Repeated failures

When the same command fails again in the same directory, an outermost gate, or
the gate of any `quest test` task, may print a notice on stderr advising to rethink the approach: on every repeat
with no change to the Git checkout, untracked files included, and otherwise on
every third failure in a row with the same exit status. Exit status 137, a
SIGKILL most likely sent for lack of memory, has a notice of its own from the
second in a row: wait for memory, or reduce concurrency. A success or CI prints
none, and the notice never changes the exit status or blocks a run. The
counts live in `$XDG_STATE_HOME/quest/gate/failures.json`, keyed by a hash of
the directory, command, and `quest test` unit, so they outlast a session's
compaction. A caller that cannot write there uses the temporary directory, as
for leases.

## Cancellation and descendants

Once the command exits, the gate kills any descendant still running, so a build
or test run leaves nothing behind. On Linux and macOS, if the gate cannot
confirm within ten seconds that its systemd scope or process groups emptied, it
exits 1, naming the command's own status.

Cancelling the gate with SIGINT, SIGTERM, or SIGHUP delivers that signal once to
every process of the command's session. Each runs its own handling, even behind
wrappers that would not pass the signal on: a Bash script blocked on its
foreground command, GNU `time`, which dies without forwarding it, or Just. A
nested gate among them passes it on to its own command. The gate then waits until
each has exited, so a phase that outlives the wrappers around it still finishes
its cleanup, and only then kills whatever is left; after a Ctrl-C it waits two
seconds, since a shell's `&` jobs ignore that. A second signal kills everything
at once. A cancelled gate exits with 128 plus the signal's number.

The command leads a session of its own, without a controlling terminal: it keeps
the terminal as its streams, but cannot open `/dev/tty`, and Ctrl-Z suspends only
Quest. How far ownership reaches depends on the host:

- Linux 5.14+ with a systemd 254+ user manager, whose cgroups the gate can
  write, runs the command in a systemd user scope (`systemd-run --user --scope`)
  in `background.slice`, whose low CPU weight keeps the desktop session ahead of
  gated work. The scope holds every descendant, including ones that start their
  own session; only a process that asks another service manager to start it
  escapes. A nested gate's scope ends with the enclosing one. A gate that is
  killed outright leaves its scope running until the next gate reads the ledger or,
  at the latest, a minute past the deadline. One around an ungated `quest`
  subcommand, which the ledger never holds, ends only by the latter.
- macOS, and Linux without such a user manager (as in most containers and on
  Ubuntu 22.04), run the command under `nice -n 10` and own its process group,
  those of a nested gate, and any other group a member's descendants started,
  unless their parent already exited. A gate that is killed outright leaves the command
  running.
- Windows runs the command under a small Bun stub in a Job Object that kills every
  process left in it once the stub exits, and lets none break away. The stub runs
  at below-normal priority, which everything it starts inherits. Ctrl-C reaches
  every process on the console, and killing the gate ends the job.

Just forwards SIGTERM to the command it runs, so a SIGTERM to Just's process
group reaches that command twice. A gate that Just runs therefore takes one more
SIGTERM after a first one as Just's copy, not as a second signal. A repeated
SIGTERM still kills, though when sent to Just or the gate alone, or when the two
copies arrive together, it takes a third; a repeated Ctrl-C, which Just does not
forward, kills at the second.

## Logs

In an agent session, where `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`,
or `ANTIGRAVITY_CONVERSATION_ID` is set,
an outermost gate adds a line to the waits log (`$XDG_STATE_HOME/quest/waits`),
and one it cannot write fails the gate. The line names the command by its program
and known subcommand alone, and records when it was queued, admitted, and done, and
	`waited`, the milliseconds it waited for free CPUs (`queue`), for `memory`, and for CPU
	pressure to ease (`load`). With host metrics enabled, the gate also uploads the run (see
	[telemetry](telemetry.md)). Linux cgroup v2 scopes add lower-bound CPU and peak-memory
	measurements, while other platforms and hosts without a readable scope leave them null.

## Admit agents

`quest admit --probe` prints a JSON snapshot without reserving capacity or
waiting for room. It records consecutive load and queue observations in the
lease ledger and reports their age as `busyForMs` during that episode. Older
hosts omit the age. It reports `os`, `arch`, `nix` (on PATH outside Windows),
`pending` agents and `memory` in bytes (`total` usable, `available`, per-agent
`need`, and `headroom`, which is `available` minus pending agent shares,
queued commands’ reservations and the part of running commands’ reservations
they have yet to use). The `cpu` object includes the command counts `running` and `queued`, the CPUs they
reserve, `runningCpu` and `queuedCpu`, the `budget` those are
held to, `backlog` (true when `runningCpu`, `queuedCpu`, and pending agents'
decaying CPU reservations reach `budget`, or any command has waited in the queue
for at least 10 seconds), and `pressure`: Linux's stall percentages
`avg10` and `avg60`, macOS's load averages per CPU `load1` and `load5`, or null
where neither exists.

`printLease: true` advertises support for `--print-lease`. Omit that flag
when the field is missing, as on older hosts.

A busy probe still exits zero with `ready: false`. Its `reason` is `memory` for
too little headroom or memory stalls, `load` for CPU pressure, or `queue` for
a backlog, in that order. A ready probe reports `reason: null`.

On Linux, `load` requires both `avg10` and `avg60` at least 15%, so a brief
spike alone does not delay an agent. On macOS, it requires `load1` at least 2
or both `load1` and `load5` at least 1.5. While the gate spaces queued commands
10 seconds apart to let CPU pressure settle, `avg60` at least 15% or `load5`
at least 1.5 keeps `reason` at `load` even if the shorter average dips.

`quest gate status` prints the same snapshot, whose fields
`quest schema gate status` prints.

`reviewers` says whether each reviewing CLI (`claude`, `codex`, `agy`) can run
there, by the checks a round makes before its first turn, with no model call: a
`state` of `ready`, `missing`, `logged-out`, `unsupported` (this host cannot
confine it, such as when Codex's sandbox starts no command), or `unavailable`,
with an `error` for all but `ready`. `reviews` holds the ladders `quest review` seats there by size, that
host's [`models.json`](routing.md#configure-a-hosts-models) included, and an invalid one fails the probe. A check is reused for five minutes, kept
under `$XDG_STATE_HOME/quest/readiness` by the environment that decides it, so an
SSH session and a desktop one never answer for each other. A CLI that does not
answer within 15 seconds is `unavailable`, which is never kept. Delete that directory to
check again at once.

When fresh local provider quota readings exist, `--probe` also includes an
optional `quota` map keyed by harness (`claude`, `codex`, `agy`) with
`remainingPercent` (`0`–`100`), optional `headroomPerDay` (`>= 0`, usable
remaining percentage per remaining day of the active quota window), optional
`resetsAt`, optional `account` (non-empty string identifying a shared provider
account across hosts), optional per-model `models` entries
(`{ remainingPercent, headroomPerDay?, resetsAt? }`), and `updatedAt`. `ready`
stays scoped to host compute capacity so an exhausted `agy` account still
accepts Codex and Claude tasks. External host tooling writes
`$XDG_STATE_HOME/quest/provider-quota.json` (overridable via
`QUEST_PROVIDER_QUOTA_PATH`) atomically with
`{ "updatedAt": "<ISO>", "providers": { "<harness>": { "remainingPercent": <0-100>, "headroomPerDay"?: <>=0>, "resetsAt"?: "<ISO>", "account"?: "<id>", "models"?: { "<model>": { "remainingPercent": <0-100>, "headroomPerDay"?: <>=0>, "resetsAt"?: "<ISO>" } } } } }`.
Missing, unreadable, malformed, or stale (`updatedAt` older than 30 minutes)
snapshots are omitted. An expired provider (`resetsAt` in the past) is omitted
unless it still has unexpired per-model entries, in which case it stays with
`remainingPercent` set to the maximum of those models' readings (and
`headroomPerDay` set to their maximum when every surviving model provides one).

`quest admit --rank <file>`, or `-` for stdin, ranks probes you gathered as
[`quest next --hosts`](pull-requests/next.md#choose-a-host) does, for a dispatch that
command did not list. It reads this JSON and prints that `fleet`:

```json
{
  "hosts": [{ "host": "builder", "probe": { "ready": true, "...": "..." } },
            { "host": "mac", "probe": null, "error": "timed out" }],
  "work": { "action": "dispatch_review", "size": "M", "models": [
    { "harness": "claude", "model": "claude-opus-5-6", "effort": "medium" }
  ] }
}
```

`models` is `quest models <size> --json`'s list, `hosts` a quest's as
`quest unblocked --json` prints it, and `action` is `dispatch_start`,
`dispatch_review` or `dispatch_iterate`. `hosts`, `arm`, `cohort`, `needsEdits`, `twoSeats`, and each host's `error` are
optional. Copy `twoSeats` from the action `quest next --json` prints, since without it
a guarded base's or contributor's PR can rank a host that seats one reviewer. Extra fields (such as `routeCommand`) are ignored. A top-level
`"readOnlyReview": true` ranks a `dispatch_review` for
[read-only review](pull-requests/next.md#send-reviews-to-other-hosts) on every host. It refuses a
review whose `needsEdits` is true.
Pass optional top-level `waitedMs` since the target's first spillover hold
to bound its wait across pressure blips. On `fleet.retryAfterMs`, [rank
again with fresh probes](pull-requests/next.md#choose-a-host) by that deadline
even when a background admission is still waiting.

Before an ad-hoc dispatch, run `quest admit --try` on the target host. A `quest next --apply` dispatch is already admitted and carries its lease. On busy
(exit 3), leave one `quest admit` waiting in the background there while
other work continues. Each success admits one dispatch, which stays `pending` for
five minutes, about as long as an agent takes to start its first build, and
reserves one command's memory and 4 CPUs that shrink linearly to
nothing over them. Admission waits for the CPUs not to be saturated, free CPUs
on top of those reservations, no command queued for 10 seconds, and one
command's memory beyond pending shares and command reservations. On
macOS it skips the memory check only when no agent is pending and no command
is running or queued. Running agents continue
and their builds queue independently. Use `quest gate -- status` to run an
executable named `status`.

`--print-lease` prints the claimed lease's ID. Set it as `QUEST_GATE_ADMIT_LEASE`
in the agent's environment, and the first gate the agent runs there takes the
claim over, in its place in line, instead of counting beside it. Any later gate,
or one after the five minutes, holds a lease of its own.
