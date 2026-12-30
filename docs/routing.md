# Route work by size

`quest` ranks the harnesses, models, and efforts that write work of each size,
the same for every repository unless its `AGENTS.md` names others. Claude Opus
5.6 leads every code size, followed by Codex Astra and then Antigravity's Neon,
which also backs up both in [`quest review`](review/seats.md). A PR that needs two reviewers
waits for a reset only while two of the three are at their usage limits.
A host replaces any of these built-in ladders in [its `models.json`](#configure-a-hosts-models).

| Size | Writers, in order |
|---|---|
| XS | Claude Code `claude-opus-5-6` low, then Codex `gpt-6.3-astra` medium, then Antigravity (`agy`) `gemini-4-neon` medium |
| S | Claude Code `claude-opus-5-6` medium, then Codex `gpt-6.3-astra` medium, then Antigravity (`agy`) `gemini-4-neon` medium |
| M | Claude Code `claude-opus-5-6` medium, then Codex `gpt-6.3-astra` medium, then Antigravity (`agy`) `gemini-4-neon` high |
| L | Claude Code `claude-opus-5-6` high, then Codex `gpt-6.3-astra` high, then Antigravity (`agy`) `gemini-4-neon` high |
| XL | Claude Code `claude-opus-5-6` high, then Codex `gpt-6.3-astra` high, then Antigravity (`agy`) `gemini-4-neon` high |

`quest unblocked --json` lists each ready quest's `role` (`code` by
default, or `advice` for thinking, planning, or audit work with `## Role` naming
it, which runs on Antigravity Neon then Claude Opus 5.6 — `medium` for `XS`/`S`
and `high` for `M`–`XL`, never Codex/Astra unless the host's `models.json` names it — and stays out of any writer A/B) and its size's ranked `models`. `/quest-run` starts a quest on the first entry that can
run, and falls to the next when its CLI is missing or logged out or it reaches
its usage limit: it releases a claim with no work and starts again, or records
the handoff under the draft's `## Waiting` and continues it as an iterate in
the same worktree.

On hosts with writer experiments enabled, the `s-astra-high-opus-base` through `xl-astra-high-opus-base` writer split starts three quarters of
`S`–`XL` code quests on Astra `high` (`A`) and one quarter on Claude
Opus 5.6 (`B`: `S`/`M` `medium`, `L`/`XL` `high`), ahead of the size's list above; iterates run the
size's own writer ladder (Opus 5.6 first) while keeping the drawn arm for attribution. PRs in ended cohorts,
such as `s-astra-opus-base` through `xl-astra-opus-base`, `s-astra-opus` through `xl-astra-opus`, `s-opus-effort-down` through `xl-opus-effort-down`, and `m-opus-astra`,
retain their recorded arms for attribution; iterates on those PRs run the
current size's ladder without an arm.

### Configure a host's models

Quest reads `$XDG_CONFIG_HOME/quest/models.json` (`~/.config/quest/models.json`
by default) on the host that runs it, or the file `QUEST_MODELS_FILE` names. Give only what you want to
change; every size you leave out keeps its built-in ladder:

```json
{
  "writers": {
    "M": [
      { "harness": "codex", "model": "gpt-6.3-astra", "effort": "high" },
      { "harness": "claude", "model": "claude-opus-5-6", "effort": "medium" }
    ]
  },
  "advice": {
    "M": [{ "harness": "claude", "model": "claude-opus-5-6", "effort": "high" }]
  },
  "reviews": {
    "M": {
      "seats": 2,
      "models": [
        { "harness": "claude", "model": "claude-opus-5-6", "effort": "high" },
        { "harness": "codex", "model": "gpt-6.3-astra", "effort": "medium" },
        { "harness": "agy", "model": "gemini-4-neon", "effort": "medium" }
      ]
    }
  },
  "experiments": false
}
```

| Field | Holds |
|---|---|
| `writers` | By size (`XS` to `XL`), the models that write code, best first |
| `advice` | By size, the models that run `advice` quests and second opinions, best first; unlike the built-in ladder, it may name Codex |
| `reviews` | By size, how many `seats` (1 or 2) review at once, and the `models` that fill them in order: at least one per seat, and at most one per harness, never the same model twice, since two seats take two of different families |
| `experiments` | Enable (`true`) or disable (`false`) built-in writer and reviewer experiments. Defaults to enabled only when telemetry ingest is configured with a URL and token in `ingest.json` or both `QUEST_INGEST_URL` and `QUEST_INGEST_TOKEN` |

- `harness` is `claude`, `codex`, or `agy`. `effort` is `low`,
  `medium`, `high`, or `xhigh`, never `max`.
- A guarded PR seats two reviewers whatever `seats` says, and a docs-only one
  seats one ([Levels and seats](review/seats.md)). List models of at least two harnesses at every size you
  change, or `quest review` refuses a guarded PR there.
- Replacing any size of `writers` keeps the host out of the writer A/B at every
  size, and replacing any size of `reviews` keeps it out of the reviewer A/B
  ([`review-opus-medium`](review/seats.md)), so your ladder always leads. Work kept out records `excluded`, so the
  experiments panel does not count it as a missing draw.
- `quest next --hosts` ranks writers by the file of the host it runs on, and checks that each
  host's reviewers can run by that host's own `reviews`.
- `quest triage` runs the `M` review ladder's `claude` model, and fails without one.

A file that is malformed, holds an unknown field, or breaks a rule above fails
every command that reads the ladders, naming the field, as does a
`QUEST_MODELS_FILE` that does not exist. Without the default file, the built-in ladders run.
When `experiments` is omitted, invalid ingest settings also fail ladder resolution.
For example, `QUEST_INGEST_TOKEN` requires `QUEST_INGEST_URL`, and on Unix
`ingest.json` must be private to its owner. Check a change with
`quest models <size> --role code`, `review`, or `advice`.

### Size an iterate

A `/quest-iterate` runs on its size's first entry that can run (on the `advice`
ladder for `## Role: advice` quests),
whichever model wrote the PR, skipping a writer at its usage limit rather than
waiting. `quest next` sizes the work left on the PR, not the quest, and gives each
`dispatch_iterate` its `size`, `arm`, `cohort`, and `models`:

| Size | Work left |
|---|---|
| XS | Mechanical: a conflict, a culprit line, an ended hold on a reviewed head, parking a draft, or one failed formatting check |
| S | One or two fixes: failed checks, open findings, unresolved threads, signals, a stopped landing, or a cleared wait on a reviewed head |
| M, or the quest's own size up to L | More than two fixes, any high-severity finding, or an ended hold or cleared wait on an unreviewed head |

It counts findings from the PR's last review run as Kixel Quest records it. When
none is recorded, or this host has no ingest token, an iterate on open findings runs
at M. `quest models` prints any size's entries (`--role code`, `review`, or `advice`;
`code` by default; `review` prints the reviewers in the order they fill the size's [seats](review.md); `advice` prints the list for `advice` quests and second opinions):

```console
$ quest models XS
claude	claude-opus-5-6	low
codex	gpt-6.3-astra	medium
agy	gemini-4-neon	medium
```

An iterate runs its size's code entries (`WRITERS`, Opus 5.6 first by default), even on a PR whose
first armed writing session ran an active writer A/B cohort. While that cohort still runs and this host draws writer A/Bs,
`quest next` and `quest models <size> --pr <pr>` (for an iterate sized by hand) still carry the PR's arm and cohort on every entry for attribution:

```sh
quest models S --pr 128
```

With `--json` every entry has `arm` and `cohort`, and `--route` prints each
entry's routing command with `--role iterating`. It reads the PR's
sessions as Kixel Quest records them, through the visibility server's
`/ingest/pr-state` with this host's ingest token, by the repository's GitHub ID, which it looks
up on GitHub first (with `GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`), so
sessions recorded under a former name count. Without a running
arm, or a record it can read, which it warns of, it prints the size's list without an arm.

`quest models <size> --arm <arm> --cohort <cohort>` prints just an arm's entry
in `quest models`' format, refusing an ended cohort. `quest review` still reviews the whole
branch at the PR's size.

## Headless agents

Coordinators dispatch entries from `quest`'s ranked lists through async
worktree delegation (`delegate_task` with `isolation: "worktree"`, or
`environmentId` for a remote host).

Open each start, iterate or review brief with the `routeCommand` emitted by
`quest next --json` or `quest admit --rank`.

```sh
quest records route --size M --harness codex --model gpt-6.3-astra --effort medium --role reviewing --passed claude/claude-opus-5-6/medium=logged-out
```

The command records routing for the child session identified by the harness.
Claude Code and Codex need `quest setup` and a Quest with `records route` on the
harness's hook `PATH`.

Copy the command as printed. `quest next --json` gives each dispatch
entry its `routeCommand` with its `--role`, and, for writers, the PR's `--arm` and
`--cohort` on every entry, or `--excluded` with the cohort a start was kept out
of. When falling past an entry, add its `--passed` to the next one's command. `quest models <size> --route` prints the same without a
role, so append `--role reviewing` for a review; add `--pr <pr>` for an iterate `quest next` did not list, which prints `--role iterating` itself. When entries are skipped, name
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
`routeCommand`, `arm`, and `cohort` are ignored: `--size`, `--role`, `--arm`, `--cohort`, `--excluded`, and
`--passed` stay flags.

```sh
quest records route --size M --entry codex/gpt-6.3-astra/medium --role implementing
quest records route --size M --json '{"harness":"codex","model":"gpt-6.3-astra","effort":"medium"}'
```

Where the environment names sessions of several harnesses, as when one started
the other, a call outside Claude Code's hook must name its harness, a role recorded
alone included (`--role coordinating --harness agy`).

Keep the literal `quest records route` prefix in Codex briefs. Codex must trust
the Quest hooks and support rewriting Bash input with `PreToolUse`. Its hook saves the routing outside the shell sandbox.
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
