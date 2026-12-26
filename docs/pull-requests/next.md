# Plan the next actions

`quest next` sorts every open PR, ready quest, and `## Waiting` item of the
remote's upstream into one action each, so a coordinator such as `/quest-run`
follows a decision instead of deriving it. It reads GitHub live and changes
nothing:

```console
$ quest next
merge_candidate	https://github.com/kixel-ai/quest/pull/128	gates_passed	judge plan_override, pivot, trust_boundary, irreversible
dispatch_iterate	https://github.com/kixel-ai/quest/pull/131	conflict, failed_checks (Lint)	-
dispatch_start	quest/m1/price-catalog.md	ready_quest	-
wait	https://github.com/kixel-ai/quest/pull/140	held (quest:active since 2026-12-20T00:00:00Z)	judge stale_hold
```

Actions print in this order, PRs longest idle first, and quests as
`quest unblocked` and `quest waiting` rank them, with base waits that stall
other quests ahead of every other ask:

| Action | Meaning |
| --- | --- |
| `merge_candidate` | Every gate a program can check passed: a counting local review, no failed or running required check, no conflict, signal, open wait, or unsettled `AFK (unsure)`, and an author who can push or a bot exempt from the security pass. |
| `dispatch_iterate` | Work an agent can do: a conflict, failed check, open finding, stale outside wait, a hold whose session is proven ended, a draft with settled `## Waiting`, or a draft [to park](../pull-requests.md#park-a-blocked-draft) (`stale_blocked_draft`). |
| `dispatch_review` | A review is missing, or a counted review follows settled `## Waiting`: a contributor's security pass, a review that counts for the head, or `cleared_wait` before `quest pr ready` drops the section. |
| `ask_human` | Only the maintainer can settle it: their wait, a decision the review flagged, an online reviewer's lock, an unsettled `quest-plan/*` or `quest-import/*` choice, a contributor's PR, a release, a manual dequeue, a review that [stopped converging](../review.md#review-locally) (`review_stall`), a base that opts out of auto-merge (`auto_merge_off`), a PR labeled `quest:awaiting-pick` (`awaiting_pick`), or a PR changing agent rules, skills, or context (`agent_rules`) that passed every other gate. |
| `dispatch_start` | A ready quest nobody holds, with the `models` that run it. `cleared` means its outside waits all look stale, so it starts with `quest start --cleared`. |
| `wait` | Someone or something else moves it: a queue, running checks, a held PR, an outside party, or, for a ready quest, [the cap on unfinished work](../pull-requests.md#limit-work-in-progress) (`wip_capped`). |

`reasons` says why, each a `code` and a `detail`. `judge` names each gate the
command cannot decide, as a `gate` and a `question`: settle them all before
acting. `flagged_decisions` is left out once every `## Review` item cites a
`path:line` that its own `Maintainer:` entry in `## Decisions` names, and `untracked_feature`
for a PR that changes only `docs/` and the root `README.md`, but not agent
instructions. A `merge_candidate` always carries `plan_override`, `pivot`,
`trust_boundary`, and `irreversible`, so it is never an approval to merge.
`quest pr land` still runs its own checks, including `quest check` on the
head, which `quest next` does not.

`auto_merge_unverified` marks a PR to iterate or ask about whose auto-merge is on for
a head GitHub has not named. It may be left from an older head, so a finding, signal,
change request, required thread, or unsettled `AFK (unsure)` keeps the PR from being
`queued`; disable auto-merge before pushing a fix.

A `quest-plan/*` or `quest-import/*` PR that [settles every quest it
adds](../pull-requests.md#land-without-a-pick) needs no choice, and a `quest-park/*` one needs no
review, so either can be a `merge_candidate`. `quest next` runs `quest check` on
a `quest-park/*` head, since no review read it. When the base's `quest.toml` sets
`[repo] auto_merge = false`, or cannot be read, what would be a
`merge_candidate` is `ask_human` with `auto_merge_off`; `quest:awaiting-pick`
makes it `ask_human` with `awaiting_pick`; and changing agent instructions,
skills, or context makes it `ask_human` with `agent_rules`. All three keep the
candidate's `judge` gates.

A writer's `quest/*` draft idle for over 7 days is `stale_blocked_draft`, whose
`detail` is the `quest pr park` command to run, when only `Maintainer (action)`,
`Maintainer (PC)`, or outside waits block it, and not every one looks stale. A
draft waiting on a decision still asks. While a ready parking PR pins its head, it
is `wait` with `parking`; once the command stopped partway or the draft moved, it
is `stale_blocked_draft` again.

`review_stall` needs an ingest token, since Kixel Quest records the review rounds;
without one, or without an answer, open findings stay `dispatch_iterate`. A PR
comment by an account with write access or an acceptance clears it, and `--afk` always marks it `hold`.

A hold counts as over only when its session is proven ended. Any other is
`wait` with its age and `stale_hold`, since how old is too old is the user's
choice. A required check nothing reported passes when the base's workflow
triggers show it runs only on queue candidates (`merge_group` or
`quest-queue/**`), waits when a pull request runs it, and is `queue_only_checks`
otherwise. Nothing an untrusted contributor writes in their PR's body changes
its action. Without write access to the upstream, only your own PRs advance.
A PR that saw activity since the queue dropped it is a `merge_candidate` that
still names the stop, with `landing_stopped` or `manual_dequeue` to judge.

When `quest check` fails on the default branch, `quest next` prints the findings
to stderr, plans the PRs alone without their quests, and exits 1, so the PR that
repairs the tree can still land. With `--json`, stdout still holds the array and
stderr the findings as an [error object](../pull-requests.md#read-a-failure) of category
`domain_finding`.

Name PRs to sort those alone, as `/quest-merge` does:

```sh
quest next 128 --json
```

Each gets the action the full run gives it, judged against the same default-branch
quests, but nothing reads the other PRs, claims, or quests' waits, so it costs a few
requests. `--json` adds each PR's `status`, its object in the array `quest pr status --json` prints.
A PR no longer open gets no action, as stderr says, and one outside the upstream is
refused.

`--json` prints an array of actions, whose fields `quest schema next` prints. `waits` holds the items as `quest waiting --check --json`
prints them. `ask_human` adds `gates` (the quests a base wait stalls) and `afk`,
null unless `--afk` marks it `decide` (`/quest-afk` takes the recommended option)
or `hold` (it waits for `/quest-back`). `dispatch_start` adds `cleared`, `overlaps`
(open PRs that change the quest's file), `localHostMismatch` (why the host running
it does not meet the `## Hosts` of the quest or an epic above it, or null;
another host still may), `dependents`, `size`, `role`, `arm`,
`cohort`, and `models`, each entry with the `routeCommand` its session runs before
any work ([Headless agents](../routing.md#headless-agents)). `dispatch_iterate` adds
the last four too, sized by [the work left on the PR](../routing.md#size-an-iterate).
When the `quest` running it is older than the latest release, stderr says so.

### Limit work in progress

`quest next` stops starting quests while too much is unfinished, so open work
drains first. Two caps under `[repo]` in the default branch's `quest.toml` decide,
and `0` turns either off:

| Cap | Default | Counts |
| --- | --- | --- |
| `max_waiting_prs` | 5 | Open PRs with a maintainer's `## Waiting` item or an unsettled `AFK (unsure)`. A wait that only reports a reviewer outage is excluded. At the cap nothing starts. |
| `max_open_drafts` | 15 | Open drafts, held ones included. Only as many starts are listed as fit under the cap, in rank order. |

Every other start prints as `wait` with `wip_capped`, whose `detail` gives the count
and the cap, such as `7 waiting PRs >= cap 5`. No other action changes. Neither cap
counts a PR in the merge queue. A fork PR counts only when Quest can verify
that its author can push to the base repository. An invalid `quest.toml` keeps
the defaults. `--no-wip-cap` lists every start for one run.

The draft budget applies to the whole repository before a coordinator filters
starts by scope or host. If the coordinator skips a listed start, its slot stays
unused for that round. For example, a run limited to `m1` can have no starts
when higher-ranked `m0` quests fill the list.

### Choose a host

`--hosts` takes the hosts work may go to: `local` for this one, and SSH
destinations for the rest, in the order you prefer them; leave one out, `local`
included, to keep work off it. Quest ships no host list and keeps none.

```sh
quest next --hosts local,builder,mac --json
```

It runs `quest admit --probe` on them all at once, over non-pty SSH, giving
each 30 seconds, and adds a `fleet` to every `dispatch_*` action:

```json
{
  "ranked": [
    { "host": "builder", "ready": true, "load": 0.25, "entry": 1, "error": null,
      "routeCommand": "quest records route --size M --harness claude --model claude-opus-5-6 --effort high --role implementing --passed codex/gpt-6.3-astra/xhigh=limited" }
  ],
  "excluded": [{ "host": "mac", "why": "runs macos, not linux" }]
}
```

A host is excluded when it does not meet the quest's `## Hosts`, when none of the
action's `models` can run there (its CLI is missing or logged out, or its quota is
at 0%), or when the review that ends the work could not run: a primary reviewer
cannot be confined, or too few reviewers are left to fill the seats of the quest's
size (one at XS or S) or, for an action on a PR, of M, since the review covers the
whole PR. The rest
rank, in order, by:

1. `ready`, room for an agent now, in memory and in CPU slots;
2. `entry`, the index of the first of the action's `models` that runs there;
3. the order given to `--hosts`.

Each action is counted on its first host before the next is ranked, so a batch
fills the first host until its CPU slots or memory run out, then moves to the
next. `load` ranks nothing: it is the CPUs running, queued, and expected of agents
admitted in the last five minutes, over the host's budget. `routeCommand` already names the entries passed over there;
`entry` and `routeCommand` are null for a `dispatch_review`. Plain output adds a column naming the ranked hosts.

A host that cannot be probed is named on stderr and ranks last with its `error`,
or is excluded from a quest with `## Hosts`, since its platform is unknown. It
changes no exit code. Over SSH, a login that macOS keeps in a locked keychain, and
Codex's Windows sandbox, look broken when they may work in the worker's own
session, so neither excludes a remote host. `ready` is a snapshot: still run
`quest admit --try` on the host before dispatching.

### Come back from afk

`quest next --back` sorts what `/quest-afk` left for you into `afkUnsure` (PRs an
`AFK (unsure)` decision holds, whatever else blocks them), `heldReady` (reviewed PRs that wait only for a
pick), `blockers` (every other question), and `mergedAfk` (merged PRs with the
`AFK:` decisions they record). `--since <time>` lists every PR merged from then,
and without it, those among the 100 last updated. `quest schema next` prints the
fields `--json` holds.
