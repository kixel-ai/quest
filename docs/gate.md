# Gate CPU-heavy commands

`quest gate [--timeout <duration>] [--tmpfs <size>] <command> [args...]` holds a CPU-heavy command until the host has
room for it, across all of a user's repositories and worktrees:

```sh
quest gate bun run test
quest gate cargo build --release
quest gate --timeout 90m cargo test --workspace
```

Gate a command by the CPU it may use, not by how long it runs. Leave model
calls, such as `quest review`, long-running servers, and quick tools such as
formatters out of the gate: the first two wait rather than compute, a server
would hold its admission for its lifetime, and a quick tool would
only wait for room it barely uses.

The default deadline is 55 minutes from admission, or twice the command's
longest successful run among its last 8 within a week, up to 4 hours, when
that is longer; failed, cancelled, and expired runs never lengthen it. Time
spent queued for resources is outside that budget. Pass `--timeout` to override it. A nested
gate runs immediately and has a deadline only when given `--timeout`.
Gate exits 124 if the deadline expires and also passes through 124 if the
command returns it. At expiry or when the gate's parent exits, gate asks the
command to stop and forcibly stops remaining processes after a short grace
period. Windows terminates the job immediately.

Over SSH, gate the remote command on its own non-pty connection. In a POSIX
shell, use `exec` so the gate replaces the shell as the last command:

```sh
ssh -S none host 'cd <dir> && exec quest gate cargo test'
```

With cmd.exe or PowerShell, run plain `quest gate` as the session's last
command. The local SSH client runs outside the gate. If the SSH server leaves
the gate's parent running after disconnect, the deadline still bounds the
remote command.

On Linux, `--tmpfs <size>` (such as `512M` or `8G`) runs the command on a
private tmpfs of that cap, so scratch writes stay in memory rather than
wearing the disk:

```sh
quest gate --tmpfs 8G sh -c 'TMPDIR=$QUEST_GATE_TMPFS exec bun run test'
```

The tmpfs is mounted at a per-run directory, exported in `QUEST_GATE_TMPFS`,
inside a user and mount namespace of the command's own that keeps the
caller's UID and GID, so files it creates are the caller's; other users and
groups, such as `root`, show as `nobody`, as do the caller's supplementary
groups, which still grant access. Only the command's processes see the mount,
and it and its memory go when the last of them exits, as the gate's owner
ensures once the command ends or is cancelled. A command that fills it gets
`ENOSPC`. The cap adds to the command's memory charge, and while it runs the
part of its cap it has not filled stays claimed against every later gated
command's available memory, so later gated commands cannot start into the
room a tmpfs run may still fill. Its recorded working set leaves out the
tmpfs, which the cap already charges, read as its scope's shared memory up to
the cap.
Keep caches and failure artifacts that must outlive the run on disk. The gate
fails, before admission, on other platforms, where unprivileged user
namespaces are disabled, without util-linux 2.38's `unshare --map-user`, or
for a cap that leaves less than one command's memory of usable memory. A
nested gate, such as one in a `quest test` task, refuses `--tmpfs` before
mounting anything, since it runs inside an admitted command and no admission
would charge its cap; pass it to the outermost gate instead.

Like every command Quest runs, the gated command gets the environment Quest was
started with. Quest never loads the working directory's `.env` files, as Bun
otherwise would, so a repository's `.env.development` cannot override the
variables a gated build was given.

Admission is sized from the host, with no configuration. Each command is
charged what it is expected to hold: the most CPUs it kept busy on average and
the largest working set of its recent runs (see below), or 4 CPUs and one
command's memory, 4 GiB or a quarter of usable memory on smaller hosts, for a
command with none. Usable memory is RAM capped by any container limit and, on
Linux, by the user manager's `background.slice` that gated commands run in. A
command starts once its CPU charge, those of every running command, and those
of every command ranked ahead of it fit the CPU budget, twice the host's
logical CPUs, since a charge is a run's average and commands idle between
phases. The command at the head of the queue starts once nothing else runs but
light commands, however large its charge, so none waits forever.

Working sets are not summed against a memory budget, since a command holds its
peak only briefly. A command instead waits for available memory of its own
working set and those of the commands ranked ahead of it, on top of the working
set of each running command admitted in the last minute, or the last 10 seconds
for a light one, whose memory may not show yet, so a burst cannot all start on
one reading. The head of the queue with nothing heavy running, and a priority
command, need at most one command's memory; on macOS, with nothing gated
running, that head starts whatever memory `vm_stat` reports, since macOS compresses and swaps rather than kill
processes, and a busy Mac's reading would otherwise stall it. On Linux, every other
command also waits while memory pressure, the PSI `some avg10` of the host or of
the `background.slice`, is 10% or more, since charges are estimates.
Those commands, except quick and light ones (see below), and new agents also wait when
Linux CPU PSI `some avg10` and `avg60` are both at least 15%. Each window uses the higher of the host and
background slice readings. This catches contention outside the gate, ignores
short spikes that leave the minute average low, and resumes as soon as either
average drops below 15%. Without PSI the gate skips this check. A command
holds its charge until it exits, and waiting commands check again every
quarter second.

On Linux, available memory includes reclaimable host and cgroup file cache and is bounded
by the cgroups enclosing the command. A new scope shares the user manager's
`background.slice` and its ancestors. Only a command that stays in the caller's
cgroup shares that cgroup's private limits. Before the first command starts,
the slice may have no cgroup. The gate then reads its cap from
`systemctl --user show` and fails on an answer it cannot read. Windows reports
available memory directly. On macOS the gate reads `vm_stat`, counting file
cache and purgeable memory as available, as Activity Monitor does.

Waiting commands start in rank order. Work on an open PR sets
`QUEST_GATE_STAGE=finish` (the `/quest-iterate` and `/quest-review` skills
do), and its commands start ahead of every other waiting
command (`QUEST_GATE_STAGE=start`, the default); any other value fails the
gate. Otherwise commands start first come, first served, except that a `start`
command that has waited 10 minutes ranks with `finish` work that arrived then,
so new work still starts while PR work keeps arriving. A place is freed once
its command starts, its gate is cancelled, or its gate process exits.

Each outermost gate records what its command used when it succeeded, ran at
least 10 seconds, or was killed by a kernel cgroup OOM or POSIX `SIGKILL`: how
long it ran from admission to exit, the CPUs it kept busy on average, and its
peak working set. Runs that ended as a runaway (a kernel cgroup OOM kill, POSIX
`SIGKILL` such as `systemd-oomd`, or gate deadline expiry) record `ok: false`
and cap their recorded working set at a quarter of usable memory so they still
revoke quick and light status and keep measured CPU without letting one runaway peak
head-of-line block the host for days. On Linux in a systemd
scope that is the scope's memory less its clean file-backed page cache
(`active_file + inactive_file - file_dirty - file_writeback`), sampled every
half second, or its `memory.peak` for a run too short to sample; elsewhere the
peak the command's owner reports: the Job Object's peak on Windows and the
largest resident set otherwise. Runs are kept per host, as the ledger is, under
`$XDG_CACHE_HOME/quest/gate/runs/<hostname>`, keyed by the command's arguments, the
`QUEST_UNITS` that `quest test` selected, and its directory within the
repository, which every worktree of the repository shares. A command is
charged the most its last 8 runs in the last 7 days used.

A quick command, one with at least 3 recorded runs, each under 10 seconds on at
most 1 CPU and 512 MiB, waits in the queue and for memory like any other, but
once it has room in the CPU budget, CPU pressure does not hold it, since
waiting would cost it more than it frees.

A light command, one with 8 such runs, skips CPU pressure too, and may also
start ahead of its turn on room the head of the queue cannot use: its CPU
charge must fit the CPU budget beside every running command's, and the head of
the queue must not fit beside the running commands that are not light.
A head that would fit the CPU budget waits at most for the light commands
already running, which end within 10 seconds, and no new one starts ahead of
it. A light command still waits on memory pressure and for available memory of its own working set,
though not for those of commands ranked ahead of it, so a head waiting for
memory may see light commands start ahead of it, each holding back its memory
for 10 seconds. A light command's charge counts against everyone else's while
it runs.

A run cache that cannot be read only warns, and the command is charged as
cold and waits in the queue. One that cannot be written after the command
exits only warns, and leaves the command's charge as it was.

An outermost gate's line in the waits log (`$XDG_STATE_HOME/quest/waits`)
exists only in an agent session, where `CLAUDE_CODE_SESSION_ID` or
`CODEX_THREAD_ID` is set, and a log it cannot write fails the gate. The line
also records `waited`: the milliseconds its admission waited in
the queue for room in the CPU budget (`queue`) and, once there was room, for
`memory` or CPU pressure (`load`). The gate counts from the first blocking reason until admission or
interruption, excluding setup and cleanup. An uncontended run has all zeros.
Session records omit the
split. With host metrics enabled, the gate also uploads it with the run.

A user's admissions on one host are recorded under
`~/.cache/quest/admissions-v4/<hostname>`, whatever the caller's environment or
login session. A gate judges whether another still runs by its process ID, so
on Linux each PID namespace, such as a sandbox's, keeps a ledger of its own,
named `<hostname>-pid<inode>`, and its gates do not count the host's. The home
directory comes from the user database, not `$HOME`; an account missing from
it, as in arbitrary-UID containers, uses
`/tmp/quest-<uid>/admissions-v4/<hostname>`, and refuses that directory unless
only its UID can write it. `quest gate admit` keeps its admissions beside them, in
`agents-v4/<hostname>`.

A check that lands PRs goes ahead of the rest: with `QUEST_GATE_PRIORITY=1` in
its environment, every gate inside the check starts past the queue and the
CPU budget, waiting only for available memory of its working set, at most one
command's, and its command gets
`MBX_SCHEDULER_PRIORITY=normal` unless it sets its own, so
[mbx](https://github.com/jdx/mr-boxington), where installed, schedules its
compiles ahead of lower-priority builds. Its admissions are recorded, so their
charges count against every other caller. Set the variable where the check starts,
such as a merge queue build's workflow, rather than relying on room in the
host's ledger: a container's gates keep a ledger of their own.

Each admission records the gate's process ID and, except on Windows, when the
gate started, and holds its charge until the gate releases it once its command
exits, or the gate process exits. On Windows, which reads no start, the gate
refreshes its admission or place in the queue while it runs or waits, and an
entry frees a minute after its last refresh, so a reused process ID cannot hold
room in the CPU budget or a place in the queue. The gate holds no lock while the
command runs, and it owns the
command's descendants. Once the command exits, any descendant still running is
killed, so a build or test run leaves nothing behind.

Cancelling the gate with SIGINT, SIGTERM, or SIGHUP delivers that signal to
every process it owns, as a terminal's Ctrl-C reaches its whole foreground
process group. Each one runs its own handling, even behind wrappers that would
not pass the signal on: a Bash script blocked on its foreground command, GNU
`time`, which dies without forwarding it, or Just. The gate then waits until
each process that got the signal has exited, so a phase that outlives the
wrappers around it still finishes its cleanup, and only then kills whatever is
left. A second SIGINT, SIGTERM, or SIGHUP kills everything at once. A cancelled
gate exits with 128 plus the signal's number. How far ownership reaches depends
on the host:

- Linux with a systemd 254+ user manager, unified cgroup v2, and Linux 5.14+
  runs the command in its own systemd user scope in `background.slice`, whose
  low CPU weight keeps the desktop session ahead of gated work under contention,
  and owns every descendant, including ones that start their own process group
  or session. Only a process that asks another service manager to start it
  escapes. Where the user manager holds the cgroup `cpu` controller, scopes
  share the CPU per scope rather than per thread, so a many-threaded build
  cannot crowd out a few-threaded test; a CI stage's slice weighs as one
  scope per gated command running in it. Without the controller, scopes share
  per thread as before.
  A cancelled gate waits until the scope is empty. A terminal's Ctrl-C reaches
  only its foreground process group, so the gate interrupts the scope's other
  processes once itself, and kills whatever is left two seconds after the
  command exits. A gate whose scope the user
  manager has not started within 60 seconds fails, naming the scope, and
  cancels its start job; a healthy manager starts one in well under that.
- macOS, and Linux without such a user manager (as in most containers and on
  Ubuntu 22.04), run the command as the leader of a new session and own its
  process group. Nested gates register their process groups with the enclosing
  gate so an enclosing kill reaches them too. Other descendants that move to
  another process group or session are outside it. The command runs under `nice -n 10`. The session has no controlling terminal: the
  command keeps the terminal as its streams, but cannot open `/dev/tty`, and
  Ctrl-Z suspends only Quest. Nothing reports that a process group emptied, so
  the command gets a pipe on descriptor 3, which every descendant inherits
  unless it or a parent closes it, as Bun and Node do for the processes they
  start. A cancelled gate waits until every process holding it has exited,
  including one outside the group that the signal never reached.
- Windows runs the command under a small Bun stub in a Job Object that kills
  every process left in it once the stub exits, and lets none break away. The
  stub runs at below-normal priority, which everything it starts inherits. It
  owns every descendant, including detached ones, and stops them once the
  command exits or the gate is killed. At a deadline the stub first reports
  what the job used, so an expired run is recorded. Windows has no signals to forward:
  Ctrl-C reaches every process on the console, and killing the gate
  terminates the job.

A nested invocation runs immediately inside the admitted command. It forwards
signals to its own process group or Linux child cgroup. The enclosing gate can
still kill all nested commands. Outside an admission, a gate inside another
Quest scope runs its command in a separate
background scope, so only the gated command yields the CPU. The new scope is
bound to the enclosing one, whose kill stops it too. Internal compiler or test
worker parallelism remains the command's responsibility.

This repository's `just check` and `just test` run through the gate.

Arguments, working directory, environment, terminal streams, and the exit
status pass through. There is no deadline for the wait for admission. Just
forwards SIGTERM to the command it runs, so that command gets it
a second time. A gate that Just runs therefore takes one more SIGTERM after a
first one as Just's copy, not as a second signal: a SIGTERM to Just's process
group reaches the gate both directly and through Just. A repeated SIGTERM still
kills, though when sent to Just or the gate alone, or when the two copies
arrive together, it takes a third; a repeated Ctrl-C, which Just does not
forward, kills at the second.

## Admit agents

`quest gate admit --probe` prints a read-only JSON snapshot without reserving a
slot or waiting. It reports `os`, `arch`, `nix` (on PATH outside Windows),
`pending` agents and `memory` in bytes (`total` usable, `available`, per-agent
`need` and `headroom` equal to available minus pending reservations). The
`cpu` object includes `budget`, command counts `running` and `queued`, their
charges `runningCpu` and `queuedCpu`, `backlog`, and `pressure` (Linux CPU PSI
`some` percentages `avg10` and `avg60`, or null when unavailable). A busy probe
still exits zero with `ready: false` and `reason` of `memory`, `load` (sustained
CPU pressure) or `queue` (null when ready).

When fresh local provider quota readings exist, `--probe` also includes an
optional `quota` map keyed by harness (`claude`, `codex`, `agy`) with
`remainingPercent` (`0`–`100`), optional `resetsAt`, optional per-model
`models` entries (`{ remainingPercent, resetsAt? }`), and `updatedAt`. `ready`
stays scoped to host compute capacity so an exhausted `agy` account still
accepts Codex and Claude tasks. External host tooling writes
`$XDG_STATE_HOME/quest/provider-quota.json` (overridable via
`QUEST_PROVIDER_QUOTA_PATH`) atomically with
`{ "updatedAt": "<ISO>", "providers": { "<harness>": { "remainingPercent": <0-100>, "resetsAt"?: "<ISO>", "models"?: { "<model>": { "remainingPercent": <0-100>, "resetsAt"?: "<ISO>" } } } } }`.
Missing, unreadable, malformed, stale (`updatedAt` older than 30 minutes), or
expired (`resetsAt` in the past) snapshots are treated as unknown and omitted.
Live `agy` `ReviewLimitError` responses naming an explicit `resetsAt` are also
cached in `$XDG_STATE_HOME/quest/provider-quota-observed.json` until `resetsAt`
(unknown-reset throttles are never cached). Before spawning an `agy` backup
reviewer, tiebreaker, or advisor turn, `quest review` and `quest advise` check
this combined fresh quota state and short-circuit with `ReviewLimitError` when
the target model or harness is at `0%`, failing over immediately instead of
paying a 429 round-trip.

Before dispatch, run `quest gate admit --try` on the target host. On busy
(exit 3), leave one `quest gate admit` waiting in the background there while
other work continues. Each success admits one dispatch for five minutes. Admission waits for CPU pressure to ease and the gate queue backlog to drain. The host needs one command's memory budget, min(4 GiB, RAM/4),
plus one budget for each agent admitted in the last five minutes. On macOS,
the first agent skips this check. On Linux, admission accounts for the
user's `background.slice` limit when builds run there. A full slice can
delay new agents even when the host has free memory. Running agents continue
and their builds queue independently. Use `quest gate -- admit` to run an
executable named `admit`.
