# Route work by size

`quest` ranks the harnesses, models, and efforts that write work of each size,
the same for every repository unless its `AGENTS.md` names others. Claude Opus
5.6 leads every code size, followed by Codex Astra and then Antigravity's Neon,
which only writes: Claude Code and Codex alone run [`quest review`](review.md), so while
either is at its usage limit a PR that needs two reviewers waits for the reset.

| Size | Writers, in order |
|---|---|
| XS | Claude Code `claude-opus-5-6` low, then Codex `gpt-6.3-astra` medium, then Antigravity (`agy`) `gemini-4-neon` medium |
| S | Claude Code `claude-opus-5-6` medium, then Codex `gpt-6.3-astra` medium, then Antigravity (`agy`) `gemini-4-neon` medium |
| M | Claude Code `claude-opus-5-6` medium, then Codex `gpt-6.3-astra` medium, then Antigravity (`agy`) `gemini-4-neon` high |
| L | Claude Code `claude-opus-5-6` high, then Codex `gpt-6.3-astra` high, then Antigravity (`agy`) `gemini-4-neon` high |
| XL | Claude Code `claude-opus-5-6` xhigh, then Codex `gpt-6.3-astra` xhigh, then Antigravity (`agy`) `gemini-4-neon` high |

`quest unblocked --json` lists each ready quest's `role` (`code` by
default, or `advice` for thinking, planning, or audit work with `## Role` naming
it, which no writer A/B enrolls) and its size's ranked `models`. `/quest-run` starts a quest on the first entry that can
run, and falls to the next when its CLI is missing or logged out or it reaches
its usage limit: it releases a claim with no work and starts again, or records
the handoff under the draft's `## Waiting` and continues it as an iterate in
the same worktree.

One writer A/B is running: does Opus 5.6 write as well one effort lower? A hash
of the quest's path draws a quarter of each size's code quests into arm B:

| Cohort | A (75%) | B (25%) |
|---|---|---|
| `s-opus-effort-down` | `claude-opus-5-6` medium | `claude-opus-5-6` low |
| `m-opus-effort-down` | `claude-opus-5-6` medium | `claude-opus-5-6` low |
| `l-opus-effort-down` | `claude-opus-5-6` high | `claude-opus-5-6` medium |
| `xl-opus-effort-down` | `claude-opus-5-6` xhigh | `claude-opus-5-6` high |

PRs in ended cohorts, such as `m-opus-astra`, retain their recorded arms for
attribution. Iterates on those PRs use the current size's ladder.

### Size an iterate

A `/quest-iterate` runs on its size's first entry that can run,
whichever model wrote the PR, skipping a writer at its usage limit rather than
waiting. `quest next` sizes the work left on the PR, not the quest, and gives each
`dispatch_iterate` its `size`, `arm`, `cohort`, and `models`:

| Size | Work left |
|---|---|
| XS | Mechanical: a conflict, a culprit line, an ended hold on a reviewed head, parking a draft, or one failed formatting check |
| S | One or two fixes: failed checks, open findings, unresolved threads, or signals, or a cleared wait on a reviewed head |
| M, or the quest's own size up to L | More than two fixes, any high-severity finding, or an ended hold or cleared wait on an unreviewed head |

It counts findings from the PR's last review run as Kixel Quest records it. When
none is recorded, or this host has no ingest token, an iterate on open findings runs
at M. `quest models` prints any size's entries (`--role code` or `review`;
`code` by default; `review` prints the reviewers in the order they fill the size's [seats](review.md)):

```console
$ quest models XS
claude	claude-opus-5-6	low
codex	gpt-6.3-astra	medium
agy	gemini-4-neon	medium
```

An iterate on a PR whose first armed writing session ran a writer A/B cohort
that still runs tries that arm's entry first, even after the PR is resized:
`quest next` lists it first, and `quest writer` prints it alone, followed by the arm and cohort. It reads the PR's
sessions as Kixel Quest records them, through the visibility server's
`/ingest/pr-state` with this host's ingest token, by the repository's GitHub ID, which it looks
up on GitHub first (with `GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`), so
sessions recorded under a former name count.

It prints the arm's entry at the cohort's enrollment size whatever `<size>` is,
as after a resize. A PR Kixel Quest records no writer for, or whose
writers ran no running arm, is an error, and the coordinator then runs
`quest models <size>`.
Plain output prints harness, model, effort, arm, and cohort, tab-separated,
and `--json` prints one `{harness, model, effort, arm, cohort}` object.
`quest models <size> --arm <arm> --cohort <cohort>` prints just an arm's entry
in `quest models`' format, refusing an ended cohort. `quest review` still reviews the whole
branch at the PR's size.

`quest implementer` prints the running session's writer as an `Implementer:`
line, reading its transcript on this host and naming the model and effort with
the most spend so far, as token-max prices it:

```console
$ quest implementer
Implementer: Claude Code, claude-opus-5-6, medium
```

In Claude Code, quest's PreToolUse hook names the session or sub-agent running
a `quest implementer` call outside any `sh -c` script, since a sub-agent's commands carry its
parent's `CLAUDE_CODE_SESSION_ID`; elsewhere `CODEX_THREAD_ID` names the Codex
thread, and in Antigravity it prints the
entry `quest records route` saved for `ANTIGRAVITY_CONVERSATION_ID`. It takes the effort from the
transcript rather than `CLAUDE_EFFORT`, which keeps its startup value after
`/effort`. It fails outside an agent session, in a Claude Code session the
hook did not name (which a Codex thread a Claude Code session started, or a
Claude Code worker a Codex thread started, cannot be told from, as each
inherits the other's variable), without token-max, and when the session's spend records no
model or effort; the
agent then writes the line itself, with `unknown` for what the session does not
report.

## Headless agents

Coordinators dispatch entries from `quest`'s ranked lists through async
worktree delegation (`delegate_task` with `isolation: "worktree"`) whenever it
can set the entry's provider, model, and effort, otherwise only through native
workers that match the entry and isolate each worktree.

For each new delegated or native start, iterate, or review session, the
coordinator puts a filled-in command like this first in the brief. The child
runs it as a standalone command before working:

```sh
quest records route --size M --harness codex --model gpt-6.3-astra --effort medium --passed claude/claude-opus-5-6/medium=logged-out
```

The command records routing for the child session identified by the harness.
Claude Code and Codex need `quest setup` and a Quest with `records route` on the
harness's hook `PATH`.

Copy it rather than writing it: `quest next --json` gives each `dispatch_start`
and `dispatch_iterate` entry its `routeCommand` with its `--role`, and `--arm` and
`--cohort` on the first alone. `quest models <size> --route` prints the same for a
review, or an iterate `quest next` did not list, without a role, so add its `--role`. When entries are skipped, name
each with `--passed`, which drops it and carries the flag, in rank order, to
every entry below:

```console
$ quest models M --route --passed claude/claude-opus-5-6/medium=limited
quest records route --size M --harness codex --model gpt-6.3-astra --effort medium --passed claude/claude-opus-5-6/medium=limited
quest records route --size M --harness agy --model gemini-4-neon --effort high --passed claude/claude-opus-5-6/medium=limited
```

`--harness` defaults to the calling session's, and naming another fails. The entry
also goes in one flag, as `--entry <harness/model/effort>` or as `--json` with
the object `quest models <size> --json` or `quest next --json` prints, whose
`routeCommand` is ignored: `--size`, `--role`, `--arm`, `--cohort`, and
`--passed` stay flags.

```sh
quest records route --size M --entry codex/gpt-6.3-astra/medium --role implementing
quest records route --size M --json '{"harness":"codex","model":"gpt-6.3-astra","effort":"medium"}'
```

Where the environment names sessions of several harnesses, as when one started
the other, a call outside Claude Code's hook must name its harness, a role recorded
alone included (`--role coordinating --harness agy`).

Keep the literal `quest records route` prefix in Codex briefs. Codex must trust
the Quest hooks and support rewriting Bash input with `PreToolUse`, verified
with Codex 0.172.0. Its hook saves the routing outside the shell sandbox.
A Codex call the hook did not rewrite fails. `quest setup --status` names why:
Quest's hooks missing or drifted from `hooks.json`, untrusted or modified since
trusted (re-trust them with `/hooks`), or trust Codex could not report.
In Claude Code, Quest's hook supplies the child ID to the command. Brief a
routing-capable invocation such as `bun run --silent quest` in the trusted
Quest checkout or the path to a current installed Quest. In Antigravity,
the command reads `ANTIGRAVITY_CONVERSATION_ID` with no hook. Repeat `--passed` in rank order. When a writer runs an A/B arm, give both
`--arm` and `--cohort`.

Add `--role` (`implementing`, `iterating`, `reviewing`, `planning`, or
`coordinating`) to name what the session does, which its
[record](telemetry.md#session-records) then carries over what its branch and PRs
suggest. A session no one routed, such as a `/quest-run` a person started,
records its role alone:

```sh
quest records route --role coordinating
```

A call with some of `--size`, `--model`, and `--effort` but not all fails.
