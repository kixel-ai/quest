# Route work by size

`quest` ranks the harnesses, models, and efforts that write work of each size,
the same for every repository unless its `AGENTS.md` names others. Codex Astra
temporarily leads every code size bumped up to `xhigh` (`XS` stays `high`,
since `max` is never run) through the 2026-12-26 16:00 PST Codex quota reset,
followed by bumped Claude Opus 5.6 and then Antigravity's Neon,
which only writes: Claude Code and Codex alone run [`quest review`](review.md), so while
either is at its usage limit a PR that needs two reviewers waits for the reset.

| Size | Writers, in order |
|---|---|
| XS | Codex `gpt-6.3-astra` high, then Claude Code `claude-opus-5-6` low, then Antigravity (`agy`) `gemini-4-neon` medium |
| S | Codex `gpt-6.3-astra` xhigh, then Claude Code `claude-opus-5-6` high, then Antigravity (`agy`) `gemini-4-neon` medium |
| M | Codex `gpt-6.3-astra` xhigh, then Claude Code `claude-opus-5-6` high, then Antigravity (`agy`) `gemini-4-neon` high |
| L | Codex `gpt-6.3-astra` xhigh, then Claude Code `claude-opus-5-6` xhigh, then Antigravity (`agy`) `gemini-4-neon` high |
| XL | Codex `gpt-6.3-astra` xhigh, then Claude Code `claude-opus-5-6` xhigh, then Antigravity (`agy`) `gemini-4-neon` high |

`quest unblocked --json` lists each ready quest's `role` (`code` by
default, or `advice` for thinking, planning, or audit work with `## Role` naming
it, which runs on Antigravity Neon then Claude Opus 5.6 — `medium` for `XS`/`S`
and `high` for `M`–`XL`, never Codex/Astra — and stays out of any writer A/B) and its size's ranked `models`. `/quest-run` starts a quest on the first entry that can
run, and falls to the next when its CLI is missing or logged out or it reaches
its usage limit: it releases a claim with no work and starts again, or records
the handoff under the draft's `## Waiting` and continues it as an iterate in
the same worktree.

The `s-astra-opus` through `xl-astra-opus` writer split starts three quarters of
`S`–`XL` code quests on Astra `xhigh` (`A`) and one quarter on bumped Claude
Opus 5.6 (`B`: `S`/`M` `high`, `L`/`XL` `xhigh`), keeping the drawn arm across
iterates so upcoming Claude resets burn alongside Codex. PRs in ended cohorts,
such as `s-opus-effort-down` through `xl-opus-effort-down` and `m-opus-astra`,
retain their recorded arms for attribution; iterates on those PRs use the
current size's ladder.

### Size an iterate

A `/quest-iterate` runs on its size's first entry that can run (on the `advice`
ladder for `## Role: advice` quests, never Codex/Astra),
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
at M. `quest models` prints any size's entries (`--role code`, `review`, or `advice`;
`code` by default; `review` prints the reviewers in the order they fill the size's [seats](review.md); `advice` prints the Neon-first list for `advice` quests and second opinions, never Codex/Astra):

```console
$ quest models XS
codex	gpt-6.3-astra	high
claude	claude-opus-5-6	low
agy	gemini-4-neon	medium
```

An iterate on a PR whose first armed writing session ran a writer A/B cohort
that still runs tries that arm's entry first, even after the PR is resized:
`quest next` lists it first, and so does `quest models <size> --pr <pr>`, for an
iterate sized by hand, ending every line in the arm and cohort, which the PR keeps
whichever entry runs:

```sh
quest models S --pr 128
```

With `--json` every entry has `arm` and `cohort`, and `--route` prints each
entry's routing command with `--role iterating`. It reads the PR's
sessions as Kixel Quest records them, through the visibility server's
`/ingest/pr-state` with this host's ingest token, by the repository's GitHub ID, which it looks
up on GitHub first (with `GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`), so
sessions recorded under a former name count. The arm's entry is the one at the
cohort's enrollment size whatever `<size>` is, as after a resize. Without a running
arm, or a record it can read, which it warns of, it prints the size's list.

`quest models <size> --arm <arm> --cohort <cohort>` prints just an arm's entry
in `quest models`' format, refusing an ended cohort. `quest review` still reviews the whole
branch at the PR's size.

## Headless agents

Coordinators dispatch entries from `quest`'s ranked lists through async
worktree delegation (`delegate_task` with `isolation: "worktree"`, or
`environmentId` for a remote host).

Open each delegated start or iterate brief with the `routeCommand` emitted by
`quest next --json` or `quest admit --rank`, and a review brief with a line
`quest models <size> --route` prints plus `--role reviewing`:

```sh
quest records route --size M --harness claude --model claude-opus-5-6 --effort high --passed codex/gpt-6.3-astra/xhigh=logged-out
```

The command records routing for the child session identified by the harness.
Claude Code and Codex need `quest setup` and a Quest with `records route` on the
harness's hook `PATH`.

Copy it rather than writing it: `quest next --json` gives each `dispatch_start`
and `dispatch_iterate` entry its `routeCommand` with its `--role`, and the PR's `--arm` and
`--cohort` on every entry, or `--excluded` with the cohort a start was kept out
of. When falling past an entry, add its `--passed` to the next one's command. `quest models <size> --route` prints the same without a
role, so append `--role reviewing` for a review; add `--pr <pr>` for an iterate `quest next` did not list, which prints `--role iterating` itself. When entries are skipped, name
each with `--passed`, which drops it and carries the flag, in rank order, to
every entry below:

```console
$ quest models M --route --passed codex/gpt-6.3-astra/xhigh=limited
quest records route --size M --harness claude --model claude-opus-5-6 --effort high --passed codex/gpt-6.3-astra/xhigh=limited
quest records route --size M --harness agy --model gemini-4-neon --effort high --passed codex/gpt-6.3-astra/xhigh=limited
```

`--harness` defaults to the calling session's, and naming another fails. The entry
also goes in one flag, as `--entry <harness/model/effort>` or as `--json` with
the object `quest models <size> --json` or `quest next --json` prints, whose
`routeCommand`, `arm`, and `cohort` are ignored: `--size`, `--role`, `--arm`, `--cohort`, `--excluded`, and
`--passed` stay flags.

```sh
quest records route --size M --entry codex/gpt-6.3-astra/xhigh --role implementing
quest records route --size M --json '{"harness":"codex","model":"gpt-6.3-astra","effort":"xhigh"}'
```

Where the environment names sessions of several harnesses, as when one started
the other, a call outside Claude Code's hook must name its harness, a role recorded
alone included (`--role coordinating --harness agy`).

Keep the literal `quest records route` prefix in Codex briefs. Codex must trust
the Quest hooks and support rewriting Bash input with `PreToolUse`, verified
with Codex 0.172.0. Its hook saves the routing outside the shell sandbox.
A Codex call the hook did not rewrite fails. `quest setup status` names why:
Quest's hooks missing or drifted from `hooks.json`, untrusted or modified since
trusted (re-trust them with `/hooks`), or trust Codex could not report.
In Claude Code, Quest's hook supplies the child ID to the command. Brief a
routing-capable invocation such as `bun run --silent quest` in the trusted
Quest checkout or the path to a current installed Quest. In Antigravity,
the command reads `ANTIGRAVITY_CONVERSATION_ID` with no hook. Repeat `--passed` in rank order. When the PR drew a writer A/B arm, give both
`--arm` and `--cohort`, whichever entry runs.

Add `--role` (`implementing`, `iterating`, `reviewing`, `planning`, or
`coordinating`) to name what the session does, which its
[record](telemetry/session-records.md) then carries over what its branch and PRs
suggest. A session no one routed, such as a `/quest-run` a person started,
records its role alone:

```sh
quest records route --role coordinating
```

A call with some of `--size`, `--model`, and `--effort` but not all fails.
