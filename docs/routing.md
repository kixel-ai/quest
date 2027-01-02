# Route work by size

`quest` ranks the harnesses, models, and efforts that write work of each size,
the same for every repository unless its `AGENTS.md` names others. Claude Opus
5.6 leads every code size, followed by Codex Astra; Antigravity's Neon is
reserved for advice and as the backup seat in [`quest review`](review/seats.md),
never code implementation. A PR that needs two reviewers
waits for a reset only while two of the three are at their usage limits.
A host replaces any of these built-in ladders in [its `models.json`](#configure-a-hosts-models).

| Size | Writers, in order |
|---|---|
| XS | Claude Code `claude-opus-5-6` medium, then Codex `gpt-6.3-astra` medium |
| S | Claude Code `claude-opus-5-6` high, then Codex `gpt-6.3-astra` high |
| M | Claude Code `claude-opus-5-6` high, then Codex `gpt-6.3-astra` high |
| L | Claude Code `claude-opus-5-6` high, then Codex `gpt-6.3-astra` high |
| XL | Claude Code `claude-opus-5-6` high, then Codex `gpt-6.3-astra` high |

`quest unblocked --json` lists each ready quest's `role` (`code` by
default, or `advice` for thinking, planning, or audit work with `## Role` naming
it, which runs on Antigravity Neon then Claude Opus 5.6 — `medium` for `XS`/`S`
and `high` for `M`–`XL`, never Codex/Astra unless the host's `models.json` names it — and stays out of any writer A/B) and its size's ranked `models`. `/quest-run` starts a quest on the first entry that can
run, and falls to the next when its CLI is missing or logged out or it reaches
its usage limit: it releases a claim with no work and starts again, or records
the handoff under the draft's `## Waiting` and continues it as an iterate in
the same worktree.

No built-in writer experiment runs now, so every code quest starts on its size's list above unless the host
[splits its starts](#split-a-hosts-starts). When one runs, its arm `A` is the size's first writer and `B` the
alternative, and iterates run the size's own writer ladder while keeping the drawn arm for attribution. PRs in ended
cohorts, such as `s-astra-high-opus-high` through `xl-astra-high-opus-high` and `m-opus-xhigh` through `xl-opus-xhigh`,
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
| `writerStarts` | By size, how quests [split between starting writers](#split-a-hosts-starts), as entries whose `percent` totals 100 |
| `advice` | By size, the models that run `advice` quests and second opinions, best first; unlike the built-in ladder, it may name Codex |
| `reviews` | By size, how many `seats` (1 or 2) review at once, and the `models` that fill them in order: at least one per seat, and at most one per harness, never the same model twice, since two seats take two of different families |
| `experiments` | Enable (`true`) or disable (`false`) built-in writer and reviewer experiments. Defaults to enabled only when telemetry ingest is configured with a URL and token in `ingest.json` or both `QUEST_INGEST_URL` and `QUEST_INGEST_TOKEN` |

- `harness` is `claude`, `codex`, or `agy`. `effort` is `low`,
  `medium`, `high`, or `xhigh`, never `max`.
- A guarded PR seats two reviewers whatever `seats` says, and a docs-only one
  seats one ([Levels and seats](review/seats.md)). A repository guards every PR with
  `[repo] review = "guarded"` in its `quest.toml`, which says what its mistakes cost and never
  which models, efforts, or seats answer them. List models of at least two harnesses at every size you
  change, or `quest review` refuses a guarded PR there.
- Setting any size of `writers` or `writerStarts` keeps the host out of the writer A/B at every
  size, and replacing any size of `reviews` keeps it out of the reviewer A/B
  ([`review-opus-xhigh`](review/seats.md)), so your ladder always leads. Work kept out records `excluded`, so the
  experiments panel does not count it as a missing draw.
- `quest next --hosts` ranks writers by the file of the host it runs on, and checks that each
  host's reviewers can run by that host's own `reviews`, two of them for a contributor's PR or a
  repository that guards every PR.
- `quest triage` runs the `M` review ladder's `claude` model, and fails without one.

A file that is malformed, holds an unknown field, or breaks a rule above fails
every command that reads the ladders, naming the field, as does a
`QUEST_MODELS_FILE` that does not exist. Without the default file, the built-in ladders run.
When `experiments` is omitted, invalid ingest settings also fail ladder resolution.
For example, `QUEST_INGEST_TOKEN` requires `QUEST_INGEST_URL`, and on Unix
`ingest.json` must be private to its owner. Check a change with
`quest models <size> --role code`, `review`, or `advice`.

### Split a host's starts

`writers` is an order, so its first entry runs every start and every iterate. To spend two subscriptions at
once, give a size `writerStarts` instead:

```json
{
  "writerStarts": {
    "M": [
      { "harness": "codex", "model": "gpt-6.3-astra", "effort": "high", "percent": 75 },
      { "harness": "claude", "model": "claude-opus-5-6", "effort": "high", "percent": 25 }
    ]
  }
}
```

Three quarters of `M` code quests then start on Codex, and the rest on Claude. A hash of the quest's path picks the
entry, so a quest draws the same one each time. The size's `writers` follow it as fallbacks, and still lead every
iterate. Sizes you leave out, and `advice` quests, do not split. Each `percent` is a whole number from 1 to 100, and a
size's must total 100. `quest unblocked --json` and `quest next --json` show the entry each quest drew; `quest models`
prints the size's `writers`, and with `--route --lead <harness/model/effort>` orders a start's skipped
split entry named with `--passed`.

### Size an iterate

A `/quest-iterate` runs on its size's first entry that can run (on the `advice`
ladder for `## Role: advice` quests),
whichever model wrote the PR, skipping a writer at its usage limit rather than
waiting. `quest next` sizes the work left on the PR, not the quest, and gives each
`dispatch_iterate` its `size`, `reviewSize`, `arm`, `cohort`, and `models`:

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
claude	claude-opus-5-6	medium
codex	gpt-6.3-astra	medium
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
quest records route --size M --harness codex --model gpt-6.3-astra --effort medium --role reviewing --passed claude/claude-opus-5-6/high=logged-out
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
every entry below. On a start whose size configures `writerStarts` or runs a
writer A/B, also give `--lead <harness/model/effort>` with the entry the start
drew (or the size's first writer for ad hoc work); omitting `--lead` refuses
`--passed` so skips cannot be recorded out of order, while emitted `routeCommand`
lines stay unchanged (keep any `--arm` and `--cohort` the start drew):

```console
$ quest models M --route --passed claude/claude-opus-5-6/high=limited
quest records route --size M --harness codex --model gpt-6.3-astra --effort high --passed claude/claude-opus-5-6/high=limited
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

In Codex briefs, give the routing command its own shell call with literal
arguments. Use single quotes for JSON or paths with spaces. You can use an
explicit path to Quest, `quest.exe`, or `bun run --silent quest`, and put
`--root <dir>` or `--root=<dir>` before `records route`. Pipelines, redirects,
shell scripts, substitutions and double quotes are denied.

Codex must trust the Quest hooks and support rewriting Bash input with
`PreToolUse`. The hook saves routing outside the shell sandbox, even outside
a Quest checkout, and replaces the command with a confirmation. If the calling
checkout has a Quest tree or manifest but lacks the reference in its root
instructions, the confirmation also explains why session records skip it.
A Codex call the hook did not rewrite fails. Use `quest setup status` to check
installation and trust, and `/hooks` in Codex to review modified or untrusted hooks.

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
