# Plan the next actions

`quest next` sorts every open PR, ready quest, and `## Waiting` item of the
remote's upstream into one action each, so a coordinator such as `/quest-run`
follows a decision instead of deriving it. It reads GitHub live and leaves
the checkout and PRs alone unless you [apply the round](#apply-a-round).

```console
$ quest next
merge_candidate	https://github.com/kixel-ai/quest/pull/128	gates_passed	-
dispatch_iterate	https://github.com/kixel-ai/quest/pull/131	conflict, failed_checks (Lint)	-
dispatch_start	quest/m1/price-catalog.md	ready_quest	-
wait	https://github.com/kixel-ai/quest/pull/140	held (quest:active since 2026-12-20T00:00:00Z)	-
```

Actions print in this order, PRs longest idle first, and quests as
`quest unblocked` and `quest waiting` rank them, with base waits that stall
other quests ahead of every other ask:

| Action | Meaning |
| --- | --- |
| `merge_candidate` | The review and pick requirements below are met. No failed or running required check, conflict, signal, open wait, or unsettled `AFK (unsure)` remains. The author can push or is a bot exempt from the security pass. |
| `dispatch_iterate` | Work an agent can do: a conflict, failed check, open finding, stale outside wait, a hold whose session is proven ended, a draft with settled `## Waiting`, a title its base [does not take](own.md) (`conventional_title`), or a draft [to park](../pull-requests.md#park-a-blocked-draft) (`stale_blocked_draft`). |
| `dispatch_review` | The head needs a security pass, a fresh review, or an Ask first attestation (`ask_first`). A counted review after settled `## Waiting` also goes here so `quest pr ready` drops the section (`cleared_wait`). |
| `decide` | Only when the base's `quest.toml` sets `[repo] decisions = "orchestrator"`: a wait (`Maintainer:` decision, not `(action)` or `(PC)`), flagged `## Review` decision, unsettled `quest-plan/*` or `quest-import/*` choice, online reviewer lock, or `review_stall` that the orchestrator settles via `--role advice` without prompting (still asking before rejecting a plan, dropping a quest/PR, or when unsure of the best long-term direction). |
| `ask_human` | A maintainer must settle a wait, a flagged decision, a tripped Ask first gate (`ask_first`), a breaking title (`breaking`), a review lock, an unsettled `quest-plan/*` or `quest-import/*` choice, a contributor's PR, a release, a manual dequeue, a [stalled review](../review.md#review-locally) (`review_stall`), an auto-merge opt-out (`auto_merge_off`), a `quest:awaiting-pick` label (`awaiting_pick`), or a [file gate](own.md#file-gates): a workflow, action, or `CODEOWNERS` change (`protected_path`), a `[repo] decisions` or `[repo] review` change (`repo_decisions`), an edit to agent rules, skills, or context (`agent_rules`), a destructive migration (`destructive_migration`), or a quest dropped unfinished (`quest_drop`). Under `[repo] decisions = "orchestrator"`, security (`contributor_pick`, `security_pass_failed`, contributor `review_lock`), `trust_boundary` and `irreversible` Ask first gates (`ask_first`), non-writer `decisions_pending` / unattested `ask_first`, physical steps (`Maintainer (action)`/`(PC)`), every file gate, `release`, non-check/non-live `landing_stopped` stops (such as `restore_refused`), and explicit human stops (`manual_dequeue`, `changes_requested`, `auto_merge_off`, `awaiting_pick`, `afk_unsure`) stay here. |
| `dispatch_start` | A ready quest nobody holds, with the `models` that run it. `cleared` means its outside waits all look stale, so it starts with `quest start --cleared`. |
| `wait` | Someone or something else moves it: a queue, running checks, a held PR, or an outside party. |

`reasons` says why, each a `code` and a `detail`. `judge` names each gate the
command cannot decide, as a `gate` and a `question`: settle them all before
acting. A flagged review with no decisions listed in `## Review` dispatches
a review. Each listed decision needs a matching `Maintainer:` entry in
`## Decisions` naming its `path:line`, or a code span or link around its path
for a whole-file decision.
An unsettled item stays `ask_human`. `Orchestrator:` also counts when the
review attests no Ask first gate tripped, or on an orchestrator-decides base,
where unsettled writer decisions go to `decide`.

`quest next` omits `untracked_feature` for changes confined to documentation
under `docs/` and the root `README.md` unless they include agent instructions.
It also omits it for security-pass-exempt bots and for writers when
`[repo] decisions = "orchestrator"`.

On a writer's PR the review that counts for the head must attest the Ask first gates.
`askFirst: []` clears them. A missing attestation dispatches a fresh review,
even on an orchestrator-decides base. `quest review --if-needed` runs that
round even after a documentation-only edit leaves the review stale.
Ask first gates no longer appear in `judge`. Verified parked quests, branch
syncs, quest retirements, and bot-only pushes on unprotected paths are exempt
from review under the [landing rules](own.md). Bot and contributor statuses
bind the PR body and omit these gates. A reviewed bot PR without an exemption
therefore needs a pick (`ask_human` with `ask_first`).

A tripped Ask first gate or a breaking title such as `feat(api)!: change`
requires a pick. On an orchestrator-decides base, only `trust_boundary` and
`irreversible` of these require one. A verified writer comment beginning with
`Maintainer decision: land <sha>` on its own line clears `breaking`,
`ask_first` (including a missing attestation), and `decisions_pending`
for that exact head. All other gates still apply.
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
makes it `ask_human` with `awaiting_pick`; and a [file gate](own.md#file-gates)
makes it `ask_human` with that gate's code and the file it names. All of these
keep the candidate's `judge` gates, and `--apply` lands none of them.

A writer's `quest/*` draft idle for over 7 days is `stale_blocked_draft`, whose
`detail` is the `quest pr park` command to run, when only `Maintainer (action)`,
`Maintainer (PC)`, or outside waits block it, and not every one looks stale. A
draft waiting on a decision still asks. While a ready parking PR pins its head, it
is `wait` with `parking`; once the command stopped partway or the draft moved, it
is `stale_blocked_draft` again.

`review_stall` needs an ingest token, since Kixel Quest records the review rounds;
without one, or without an answer, open findings stay `dispatch_iterate`. A PR
comment by an account with write access or an acceptance clears it, and `--afk` always marks it `hold`.

A hold counts as over only when its session is proven ended. Any other is a
`wait` with structured `hold` metadata containing its label, recorded owner
and session, acquisition time, and whether it is a starter draft hold. A
required check nothing reported passes when the base's workflow
triggers show it runs only on queue candidates (`merge_group` or
`quest-queue/**`), waits when a pull request runs it, and is `queue_only_checks`
otherwise. Nothing an untrusted contributor writes in their PR's body changes
its action. Without write access to the upstream, only your own PRs advance.
A manual dequeue requires a new maintainer pick once independent repairs,
reviews and waits are complete. A push or check rerun cannot renew the pick.
For other stops, live gates verify changes such as a resolved thread or a
cleared conflict. If the head moved while queued, triage checks the new head
directly, including its review. A new head or a fresh required check passing on the stopped
head clears a check failure. A review stop requires a new head or a fresh
verified pass. Comment activity and `idleSince` alone never answer a stop.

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
prints them. `decide` adds `gates` (the quests a base wait stalls); `ask_human` adds `gates` and `afk`,
null unless `--afk` marks it `decide` (`/quest-afk` takes the recommended option)
or `hold` (it waits for `/quest-back`). `dispatch_start` adds `cleared`, `overlaps`
(open PRs that change the quest's file), `localHostMismatch` (why the host running
it does not meet the `## Hosts` of the quest or an epic above it, or null;
another host still may), `dependents`, `size`, `role`, `arm`,
`cohort`, and `models`, each entry with the `routeCommand` its session runs before
any work ([Headless agents](../routing.md#headless-agents)). `dispatch_iterate` adds
`size`, `arm`, `cohort`, and `models` (no `role`), sized by [the work left on the PR](../routing.md#size-an-iterate).
`dispatch_review` adds the same fields, with the PR's recorded `## Models` size
(M when absent), null arm and cohort, and `--role reviewing`, plus
[`needsEdits`](#send-reviews-to-other-hosts). Any dispatch has
[`twoSeats`](#choose-a-host) when two reviewers read it whatever its size. Its `models`
rank the delegate that runs `/quest-review`. The chosen host seats the actual
reviewers from its own review ladder.
When the `quest` running it is older than the latest release, stderr says so.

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
      "routeCommand": "quest records route --size M --harness codex --model gpt-6.3-astra --effort high --role implementing --passed claude/claude-opus-5-6/high=limited" }
  ],
  "excluded": [{ "host": "mac", "why": "runs macos, not linux" }]
}
```

A host is excluded when it does not meet the quest's `## Hosts`, when none of the
action's `models` can run there (its CLI is missing or logged out, or its quota is
at 0%), or when a primary reviewer cannot be confined or too few reviewers are
available. Starts check reviewer availability at the quest's size and reviews
at the recorded PR size. Iterates check at M because their own size covers
only the work left. XS and S need one reviewer and larger sizes need two unless
[that host's `models.json`](../routing.md#configure-a-hosts-models) says otherwise.
A PR by a non-writer, including an in-base bot exempt from the security pass, and
work into a base whose `quest.toml` sets `[repo] review = "guarded"`, always need
two, and their dispatch says why in `twoSeats`. No wait for a busy host lifts this.

Hosts sharing an account use the same quota for both writer and reviewer
selection. The freshest model-specific reading takes precedence unless the
provider total is zero and at least as recent. A zero reading rules out
that entry on every host sharing the account.

Eligible hosts rank in the following order.

1. `ready`, room for an agent now, in memory and CPUs, with no CPU pressure or sustained gate queue ([admission details](../gate.md#admit-agents));
2. `entry`, the index of the first of the action's `models` that runs there;
3. quota headroom for that picked model: hosts reporting positive quota rank ahead of hosts with unknown quota, highest `headroomPerDay` first (falling back to `remainingPercent` when any quota-reporting host in that tier omits `headroomPerDay`, then `remainingPercent` on ties). Harnesses without per-host quota readings (such as shared gateways) keep `--hosts` order;
4. the order given to `--hosts`.

For spillover, Quest checks which eligible host would rank first if hosts
delayed by `load` or `queue` recovered. If that preferred host has been
busy for less than one minute, a ready fallback above the spillover
watermark moves from `ranked` to `excluded` with
a `why` naming the primary, its `load` or `queue` reason and the time left.
A fallback with room stays available immediately. A failed probe, a memory
refusal or a host excluded by the work's requirements cannot trigger a hold.

The watermark is reached when either CPU pressure window reaches the gate's
sustained threshold (Linux PSI `avg10` or `avg60` at 15%, macOS `load1` or
`load5` at 1.5 per CPU), or the host already has committed work and one more
ordinary command (4 CPUs) would fill or exceed its budget. `load` shows
committed CPUs divided by budget, counting running and queued commands
and agents admitted in the last five minutes. The check uses unrounded
commitments. Load does not break ties or change admission.

The host reports `busyForMs` since its first consecutive load or queue probe.
A ready or memory probe or a successful admission ends the episode. An older
host without this field triggers no hold. Use fresh probes for each round.
At 60 seconds (one Linux long PSI window or macOS short load window) the
fallback returns to normal ranking, even if another host just became busy.
`quest admit --rank` accepts optional top-level `waitedMs` in its JSON input.
Pass the time since this target's first deferral, in whole milliseconds,
to end the hold at the same bound across separate episodes.

On a hold, `fleet.retryAfterMs` gives the remaining time at the snapshot.
If nothing admits the target, schedule a fresh `quest next --hosts` (or
re-probe and run `admit --rank`) by that deadline, even with a background
admission waiting. Before trying another host, stop any outstanding admit
for this target and check whether it already succeeded. Dispatch only once.
The CLI returns one round and schedules no wakeup itself. A change between
probe and admission only affects the next snapshot. A recovery that no probe
or admission observes counts as part of the same busy episode.

Read-only plans count each dispatch on its first host before ranking the next,
except when a hold leaves no ready host. With `--apply`, only successful
admissions count, on the host that took the work. On every dispatch
`routeCommand` already names the entries passed over there with `--passed`.
Plain output adds a column naming the ranked hosts.

A host that cannot be probed is named on stderr and ranks last with its `error`,
or is excluded from a quest with `## Hosts`, since its platform is unknown. It
changes no exit code in read-only mode. Over SSH, a login that macOS keeps in a locked keychain, and
Codex's Windows sandbox, look broken when they may work in the worker's own
session, so neither excludes a remote host. `ready` is a snapshot: still run
`quest admit --try` on the host before dispatching unless `--apply` already did.

### Send reviews to other hosts

`--review-hosts` gives reviews a host list of their own, so one that cannot build
a quest can still review its PR:

```sh
quest next --hosts x86-builder --review-hosts arm-builder,x86-builder --json
```

Without it, `dispatch_review` uses `--hosts` and the quest's `## Hosts` like every
other dispatch. With it, reviews rank on `--review-hosts` alone, in that order, and
skip `## Hosts`, while reviewer readiness, seats, quota and room still count.
`dispatch_start` and `dispatch_iterate` never leave `--hosts`. A host in both lists is probed
once, and a review placed there takes room from later builds.

A ranked host, and an `--apply` dispatch to it, has `readOnly: true` when it is not
in `--hosts`, does not meet or cannot be shown to meet `## Hosts`, or reviews a
contributor's PR. A base with `[repo] review = "guarded"` still needs two reviewers
there, but does not by itself make a review read-only. Plain output marks it `(read-only)`. That session runs only:

```sh
quest --root <clean-base> review <pr-url>
```

It never edits, merges the base, builds, or runs the repository's checks, which
passed on `--hosts` before the review. The next round turns a clean pass into a
`merge_candidate` or a question, and findings into a `dispatch_iterate` on `--hosts`.

A review with `needsEdits: true` stays on `--hosts`, since `quest review` alone would
leave it to dispatch again. Either the PR's body must change (`cleared_wait`, and
`decisions_pending` whose decisions `## Review` does not list), or a writer's PR has recorded
findings that the next round must answer with `--responses`. Findings show only with an
ingest token. Without `--hosts`, `--apply` still builds on `local`, and a read-only
plan gives no other dispatch a `fleet`. The flag needs write access to the
upstream and cannot be combined with `--back`.

### Apply a round

```sh
quest next --apply
quest next --apply --hosts builder,local --json
quest next --apply --exclude 3075 --exclude 'quest-import/*,fix/*'
quest schema next --apply
```

`--apply` runs one whole round and reports its results as a JSON object. It takes
neither PR arguments nor `--back`. It checks [loop ownership](loop.md) before
fetching and before mutations. Another owner's checkpoint or a handoff
awaiting `--take` stops the round with exit 3. The clean default branch
fast-forwards to the upstream tip used for planning. A dirty checkout exits 1
with `stage: "ff_pull"` and `code: "dirty"` before any PR or admission work.
Use `--no-ff` to skip the checkout update, for example from a linked worktree.
An invalid upstream quest tree stops application before PR changes or admissions.

When another loop shares the repository, `--exclude <pr|branch-glob,...>` keeps
the round off its PRs: none is landed, parked, or admitted, whatever its action.
Repeat it or separate selectors with commas. Each is a PR number (`3075` or
`#3075`), a full PR URL of the upstream, or a glob over whole head branch names,
where `*` matches any characters, `/` included, and `?` matches one. Quote globs.
An empty or malformed selector, or another repository's URL, exits 2 before
anything changes. It selects PRs only, so a ready quest without one can still be
dispatched.

Read all five arrays, including on exit 1.

- `applied` records each fast-forward (`from` and `to`), landing, park and
  admission. Reload changed instructions after a fast-forward. Eligible
  `merge_candidate`s use plain `quest pr land <pr> <head>` with the automatic
  gates, but where the repository allows several merge methods and no queue picks
  one, they refuse instead of using a merge commit. Land those yourself with the
  method its instructions name. Replaying a merge counts as `already_merged` only for that PR and
  exact head. A `stale_blocked_draft` runs `quest pr park`.
  Planning PRs, on `quest-import/*` and `quest-plan/*` branches, never land here.
- `dispatches` contains admitted work. Launch each `item` on `host` with
  `item.models[entry]`, the dispatch's exact `routeCommand`, and its `env`
  when present. Save each launched thread in `quest loop --save` with its PR
  URL or quest path as `target` before another round. Quest neither starts
  threads nor updates the checkpoint's delegates.
- `deferred` names PRs that `--exclude` selects (`excluded`), which appear in no
  other array, targets already in the checkpoint's `delegates`
  (`already_in_flight_in_loop`), those with every eligible host `busy`, and
  those with `no_eligible_host`. A `spillover_wait` includes the `fleet` with
  its routes and exclusions. Run another round to try again. Quest records
  the first hold per target beside the loop checkpoint before admission,
  even before the first `--save`. A restart, handoff or ready probe followed
  by a busy admission cannot reset the minute. An admission on any host,
  delegation, a plan without that dispatch or `quest loop --clear` retires
  the wait. Expiry allows a fresh admission attempt and reserves no capacity.
- `remaining` keeps every item with a nonempty `judge` verbatim, plus each planning
  `merge_candidate`, which only the loop that opened it should land,
  `caused_by` and `landing_stopped` iterates for Merge picks,
  `conventional_title` iterates, whose reason gives the `quest pr edit --title`
  command that fixes them, other questions, waits and failed actions. A park refusal or `not landed: <why>` becomes
  `ask_human` here with the explanation and, under `--afk`, a `hold` for `/quest-back`.
- `errors` names the stage and failure, with the target or host when known.
  Independent actions continue after a failure. Any error makes the round
  fail, even if some actions succeeded. If ownership changes mid-round,
  application stops and the report preserves earlier successes.

The default is `--hosts local`. Each admission tries `quest admit --try` in
`fleet.ranked` order, even on a host whose snapshot said it was busy.
Only exit 3 advances to the next host. Failed probes and SSH errors are
reported as failures. A probe advertising `printLease: true` enables
`--print-lease` and `env.QUEST_GATE_ADMIT_LEASE` for that host. Older hosts
receive plain `--try`. A crash after admission can leave a
[reservation](../gate.md#admit-agents) for up to five minutes, so a retry
can find the host busy.

### Come back from afk

`quest next --back` sorts what `/quest-afk` left for you into `afkUnsure` (PRs an
`AFK (unsure)` decision holds, whatever else blocks them), `heldReady` (reviewed PRs that wait only for a
pick), `blockers` (every other question), and `mergedAfk` (merged PRs with the
`AFK:` decisions they record). `--since <time>` lists every PR merged from then,
and without it, those among the 100 last updated. `quest schema next` prints the
fields `--json` holds.
