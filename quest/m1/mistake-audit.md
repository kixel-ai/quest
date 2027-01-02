# [L] Mistake audit

## Goal

Every week, group recurring agent mistakes in the quest repositories by the behavior that caused them. Use the forge records and the maintainer's typed messages. File a GitHub issue proposing a fix for each recurring problem in the owning repository (including this one). This audit recurs indefinitely.

## Plan

**Maintainer decisions.**

- November 9: run weekly, using the forge and typed messages from local transcripts and T3 state. Keep verification guidance and the audit. Measure decision prompts before proposing any change.
- November 11 and December 1: route a runtime escape to the owner of the gate that could exercise it. File recurring classes as issues for import.
- December 7 (superseding the filing destination above): add recurring classes this repository owns as follow-up quests in the audit PR. [Decision](https://github.com/kixel-ai/quest/pull/1668) [Routing evidence archive](https://github.com/kixel-ai/quest/blob/00ccce59737cbe982152be3e9d2916aebf9520eb/quest/m1/routing-evidence/README.md#L12-L16)
- December 13 (superseding December 7): file all follow-ups (including in-repo recurring classes and prose-sunset proposals) as GitHub issues so `/quest-import` plans them on a stronger model for the maintainer's decision.
- November 22: the choice to gate a workload stays with the agent under the workspace rule. Keep measurement separate from policy.
- November 23: preserve the fix's attribution line as the escape record. Drop eval cases and baselines for replaying reviews. [Decision](https://github.com/kixel-ai/quest/pull/850#issuecomment-7118749036)
- December 9 (`/quest-plan`): enforce a **2-week evidence-backed prose-sunset rule** — flag any behavioral prose rule (`CONTEXT.md`, `REVIEW.md`, `AGENTS.md`) whose target escape rate (target escapes per mature reviewed PR across comparable exposed cohorts, treating immature or incomplete cohorts as inconclusive) shows no decline across two consecutive weekly runs (for example, checking the contract-change [review instruction](https://github.com/kixel-ai/quest/pull/799) once mature cohorts exist), and propose deleting the ineffective prose and replacing it with a mechanical check (lint, type, AST rule, contract fixture, or property/sim test) as a `## Waiting` follow-up quest for rules this repository owns, or a cross-repo issue for rules owned elsewhere, instead of stacking stronger wording. (Rejected: hard moratorium auto-deleting prose without `## Waiting`; soft check-first note with no 2-week sunset bar.)

**Run guidance.** These are the implementer's choices to revisit. Start the next window immediately after **2027-01-02 08:03:10 UTC**, the last instant included in the January 2 run. Count a fix in the week it landed. Record the new UTC cutoff before collecting data.

- First check that the January 2 follow-up on deployment client state that outlives its scope was filed in its private repository. If it was not, file it, then delete this item.
- Keep a row per repository where the fix landed or the message was recorded. A move alone does not establish that the importing PR introduced a defect. For cross-window comparisons, use the two media repositories as one group and the three tooling repositories (Quest, host configuration and the historical Worker) as the other. This keeps Worker work in the same group across its move.
- Pass the **local calendar date containing the prior UTC cutoff** to each date-only command. For the next run that is January 2 in Pacific time. Then filter to the precise UTC interval, excluding the start and including the end.
- Use `quest query` over ClickHouse `sessions`, `review_runs`, and `v_escaped_bugs`. Inventory typing hosts with `every-host --list`. From the audit checkout, save this entrypoint as `.tmp/audit.ts` and bundle it once. It reads only the executing host's logs and T3 SQLite state. Remote hosts need Bun and Git, with no Quest checkout.

  ```ts
  import { homedir } from "node:os";
  import { messages } from "../scripts/audit-messages";
  const since = process.argv[2];
  if (!since || !/^\d{4}-\d{2}-\d{2}$/.test(since)) throw Error("Expected YYYY-MM-DD");
  console.log(JSON.stringify(messages({ since, repository: null }, { env: process.env, home: homedir(), warn: console.error })));
  ```

  ```sh
  bun build --target=bun .tmp/audit.ts > .tmp/audit.js
  bun run - "$since" < .tmp/audit.js
  ssh "$host" bun run - "$since" < .tmp/audit.js
  ```

  Set `since` to the local date above for each host and run the SSH line for each remote `host`. Keep JSON private. If Bun is missing from the SSH PATH, use its installed absolute path. Record a failed or unavailable host as missing coverage. For each input (sessions, message exports, review records and measurements), record what was readable. Label each aggregate with its coverage when an input is missing or unreadable. Report unavailable reviews and measurements as unknown. Use the factory's deterministic measurements where available.
- Enumerate the `## Caused by` bullets in **every** fix that landed in the window, covering both GitHub merges (`states: MERGED`) and queue-closed landings (`v_landed` once [landed-commit tracking](https://github.com/kixel-ai/quest/pull/2188) is live, or `queue_landings` plus closed PRs carrying the land marker until then). Deduplicate by fix and named culprit, including the repository of each. `fixedBy` misses old culprits and incident rollups can collapse several links. Batch the PR metadata, checks and file lists. Keep pair bundles in ignored local storage, divide them into batches, and inspect the two merge diffs and the attribution line. Exclude planned follow-ups, inherited behavior, intentional policy changes and findings fixed before the culprit landed. Retain only the fix's attribution line as the escape record. No eval cases or model/effort tallies.
- Label every pair with these classes, in this wording, so runs stay comparable: *state accounting* (a stored value, cache entry, ownership or lifetime was wrong), *missed transition* (an event, wake, retry, cancellation or teardown was lost), *contract* (an interface, schema, flag, sibling port or doc was changed or misread), *platform* (an assumption about the OS, toolchain, browser or filesystem), *timing* (a test or alert depended on real time, load or luck; a race in product logic is state or transition), *performance*, *growth*, *workload selection* (the wrong or a skipped check, job or host) and *other*. Have a second pass label a random sample blind, and report the disagreement rate.
- A culprit that landed by closing shows an empty diff on GitHub. Take its diff from the default-branch commit that ends in its PR number.
- Distinguish an error visible in the diff, one a reviewer plausibly could have caught, and one that needed a runtime, platform or skipped lane. Tag races separately. Check whether a passing head had a finding or decision on the *same* defect. Route runtime fixes to the owner of the gate that could exercise them.
- Count last-head review coverage from `v_pr_review_coverage`, whose `matched` prefers the queue-tested head (`tested`) over GitHub's final head (`head`). Still require a posted round on `reviewed_head`, since carried and no-local-reviewer runs match too. Report `earlier` as unknown, not uncovered: the land gate also carries a pass to a head with the same diff or one that only merged the base, and those heads have no run of their own. Only `none` counts as uncovered.
- Rank gated command classes (`v_host_gate_runs`) from least wall time to most (wall duration only: [#2495](https://github.com/kixel-ai/quest/pull/2495) dropped cgroup CPU sampling). Shell-group recording was retired in [PR #1824](https://github.com/kixel-ai/quest/pull/1824). Read the command class before judging the placement. Keep daemon builds and unmeasured runs separate. What to gate remains the agent's call under the workspace rule.
- Read whole human turns. Set aside invocations, relays, logs, accepted suggestions and harness commands. Count a class only when the behavior recurs across PRs or messages. For decision answers compare the full picked and recommended sets by skill. Propose removing a question only where the answer is nearly always the recommendation.
- Find the owning design, check, test or rule and measure recurrence after it landed. Prefer removing the failure mode, then a check naming the remedy, then a test. Reserve prose for judgment calls. Whenever a prose rule's target escape rate (target escapes per mature reviewed PR across comparable exposed cohorts; treat immature or incomplete cohorts as inconclusive, and end the cohort seven days before the cutoff) shows no decline across two weekly runs, propose deleting the prose and replacing it with a mechanical check as a GitHub issue in the owning repository rather than adding stronger prose. Record each tracked rule's target class, cohort, escape count and mature reviewed-PR denominator over the same observation window so the next run compares rates, not shares of discovered escapes. Search quests, open issues, and PRs before filing follow-ups, reuse one or an active fix that covers the class, and link safe references in the PR. The run itself edits no skill or policy.
- Publish public references and anonymous aggregates only. Keep typed messages, private names and paths, host identifiers, private issue and PR references, and deployment details local. Keep the recurring file in the lowest milestone from m1 onward that has another open quest. Schedule it one week after the local run date.

**January 2 readout.** The window is (December 27 05:13:52, 2026, January 2 08:03:10, 2027] UTC, about 6.1 days against 7.7 last run. The four active baseline repositories recorded 1,627 landings in `v_landed`. All were GitHub merges, and GitHub's own merged count matched in each repository. The historical Worker repository is archived and had none. Of those PRs, 493 had a `## Caused by` section. They and `v_escaped_bugs` gave 653 distinct candidate pairs (649 standard citations plus four loosely worded ones). Another 50 mentions of a PR that was not blamed were set aside. Both merge diffs were read for every pair; 43 culprits that landed by closing had theirs recovered from the default branch. The result is 616 escapes across 352 fixes and 526 culprits, with 37 exclusions: 14 inherited behaviors, eight intentional policy changes, four planned follow-ups, four wrong or withdrawn attributions, three backport duplicates, three code moves and one cleanup.

| Fix repository | Landed | Pairs | Escapes | Visible | Plausible | Runtime | Races (runtime) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| moq-dev/moq | 534 | 211 | 198 | 12 | 146 | 40 | 48 (11) |
| Deployment | 475 | 162 | 155 | 24 | 116 | 15 | 32 (6) |
| kixel-ai/quest | 279 | 188 | 179 | 32 | 131 | 16 | 23 (1) |
| Host configuration | 339 | 92 | 84 | 16 | 50 | 18 | 10 (3) |

Media had 353 escapes from 373 pairs across 1,009 landings (previously 567 from 590 across 1,549), so its rate per landing was about the same. Tooling had 263 from 280 across 618 (previously 173 from 181 across 829), so its rate about doubled. Sweep fixes explain much of that: 85 of the 179 escapes in `kixel-ai/quest` came from fixes that each named five or more culprits. Of all escapes, 375 named culprits from before the window and 214 fixes landed more than seven days after their culprit. The counts describe discoveries, not the odds that a new change breaks something.

**Agreement.** A blind second pass reclassified 133 random pairs, seven from each of 19 batches (14 for this window and five for the prose-sunset cohort). It disagreed on whether the pair was an escape in two (1.5%), on the primary class in 16 (12.0%), on catchability in 22 (16.5%), on the race tag in four (3.0%) and on an earlier reviewer warning in two (1.5%). Two class labels were corrected. Last run reported no agreement rate and its labels were not kept, so class shares are not comparable to within a few points across the two runs. "Other" in particular rose from 7.2% to 17.0%, which suggests different labelling as well as different defects.

**What recurred.** Each pair has one primary class. Counts are in table order.

- **State accounting** had 137 escapes (54, 30, 45, 8; 22.2%, previously 22.7%) and **missed transitions or wakes** 104 (39, 29, 20, 16; 16.9%, previously 18.8%). In `moq-dev/moq` these were again lost wakeups, wrong staleness records and readers tied to a replaced route (for example [PR #14839](https://github.com/moq-dev/moq/pull/14839) and [PR #14871](https://github.com/moq-dev/moq/pull/14871), two fixes for one preemption change). The [moq-net redesign](https://github.com/moq-dev/moq/issues/14627) owns that design. In deployment, one class of stale client state recurred across two fixes. A local guard refused to file its private follow-up, so the run handed the draft to its caller.
- **Landing gates on some paths only.** At least nine `kixel-ai/quest` escapes came from a landing gate that one path enforced and another skipped, or that accepted an unverified claim ([PR #2854](https://github.com/kixel-ai/quest/pull/2854), [PR #3052](https://github.com/kixel-ai/quest/pull/3052), [PR #3104](https://github.com/kixel-ai/quest/pull/3104)). [Unify the landing gates](/quest/m0/unify-landing-gates-and-unreported-checks.md) and [the governance boundary quest](/quest/m0/consolidate-governance-policy-boundaries.md) already own this.
- **Partial GitHub reads taken as complete.** Four `kixel-ai/quest` fixes repaired a first page, last page, capped scan or incomplete compare that was treated as the whole answer. Filed [#3208](https://github.com/kixel-ai/quest/issues/3208).
- **Contract changes** had 98 escapes (31, 33, 26, 8; 15.9%, previously 17.3%). In `moq-dev/moq`, several were feature combinations that only build with workspace features unified ([PR #14826](https://github.com/moq-dev/moq/pull/14826), [PR #14974](https://github.com/moq-dev/moq/pull/14974), [PR #15230](https://github.com/moq-dev/moq/pull/15230)). A merge check for them was [declined](https://github.com/moq-dev/moq/issues/12608) in favor of Nightly, so it is not proposed again.
- **Platform and environment assumptions** had 74 escapes (17, 11, 20, 26; 12.0%, previously 11.6%). Five fixes in three repositories had one cause, a symlinked or shortened temp path compared with its resolved form ([PR #2808](https://github.com/kixel-ai/quest/pull/2808), [PR #2824](https://github.com/kixel-ai/quest/pull/2824) and three private ones). Filed [#3207](https://github.com/kixel-ai/quest/issues/3207), which fixes it once in the runner.
- **Timing** had 42 escapes (20, 13, 4, 5; 6.8%, previously 10.4%), mostly tests that depended on load, wall time or state shared between tests.
- **Other causes** had 105 (24, 18, 47, 16; 17.0%), **performance** 27 (8, 9, 9, 1; 4.4%), **growth or unbounded work** 15 (4, 8, 2, 1; 2.4%) and **workload selection** 14 (1, 4, 6, 3; 2.3%). Of 113 races, 21 needed runtime evidence.

Of last run's five public follow-ups, [#2804](https://github.com/kixel-ai/quest/issues/2804) and [moq-dev/moq#14514](https://github.com/moq-dev/moq/issues/14514) landed. [#2805](https://github.com/kixel-ai/quest/issues/2805), [#2806](https://github.com/kixel-ai/quest/issues/2806) and [moq-dev/moq#14513](https://github.com/moq-dev/moq/issues/14513) were closed as already covered or more machinery than they removed. Prefer one narrow fix at the shared entry point over a new helper or lint.

**Prose sunset.** The mature window is December 19 11:59:00 through **December 26 08:03:10** UTC, the last landing with a full seven days before the cutoff. It stops short of last run's planned end because later landings were still immature. It holds **1,817 mature verified-exposed reviewed PRs** of 2,057 landings (898 `moq-dev/moq`, 317 Deployment, 306 `kixel-ai/quest`, 296 Host configuration). The other 240 were 176 `earlier`, 58 `none` and six without a posted round. Attributed fixes within seven days totaled **259 escapes (14.3%)**, up from 11.4%. That overall rate does not depend on class labels.

| Class | This cohort | Last cohort | Excluding Deployment | Last, excluding Deployment |
| --- | ---: | ---: | ---: | ---: |
| Contract changes | 49 (2.7%) | 1.6% | 2.7% (40 / 1,500) | 1.4% |
| Platform and environment | 34 (1.9%) | 0.9% | 2.1% (32 / 1,500) | 0.9% |
| Timing | 50 (2.8%) | 1.8% | 2.7% (41 / 1,500) | 0.6% |

None of the three declined. This is the first comparison against the full-coverage baseline, so the two-run bar is not met and **no prose deletion is proposed**. Two things could explain part of the rise besides the rules: different labelling between runs, and a bug-hunting week that surfaced more defects. In Deployment, timing fell from 3.9% to 2.8% (9 / 317). If the next run also shows no decline for a class under the labels below, propose replacing its prose with a mechanical check. Start the next cohort immediately after December 26 08:03:10 UTC.

**Review coverage.** Matched as last run; the same queries reproduce last run's published counts. `earlier` (17 PRs) is unknown. `none` (70 PRs: 5, 41, 4, 20) is uncovered. Another five matched through carried runs.

| Repository | Any posted round | Last head | Reviewer rounds | Fixed / refuted | PRs reaching round 4 |
| --- | ---: | ---: | ---: | ---: | ---: |
| moq-dev/moq | 529 | 521 | 1,976 | 1,708 / 120 | 85 |
| Deployment | 434 | 429 | 1,887 | 1,608 / 119 | 79 |
| kixel-ai/quest | 275 | 272 | 1,049 | 1,027 / 49 | 39 |
| Host configuration | 319 | 313 | 886 | 483 / 34 | 32 |

- Posted rounds covered 1,557 of 1,627 landings (95.7%, previously 96.7%) and last-head rounds 1,535 (94.3%, previously 88.6%). PRs reaching round 4 rose to 235 (14.4%, previously 6.7%).
- Authors refuted far less: 322 findings against 4,826 fixed (6.3% of the two), down from 22.2%. Another 942 were superseded, an outcome last run did not report.
- Of the 616 escapes, 544 had a posted round on the culprit and 465 on its tested or final head; 55 had no coverage row. In 32 a reviewer had raised the same defect on the culprit: 14 were marked fixed but the fix was incomplete, 13 were refuted, four superseded and one deferred. The 13 compare with 31 last run. Seven of them were dismissed by the retired tiebreaker ([moq-dev/moq#12179](https://github.com/moq-dev/moq/pull/12179) and [#1851](https://github.com/kixel-ai/quest/pull/1851) are public) and six were not ([moq-dev/moq#11113](https://github.com/moq-dev/moq/pull/11113), [moq-dev/moq#14726](https://github.com/moq-dev/moq/pull/14726), [#3017](https://github.com/kixel-ai/quest/pull/3017)).
- Culprit check rollups were successful for 528 escapes, failed for 36, pending for six and absent for 46, of which 45 landed by closing.
- Discovery labels across the 653 pairs named people on 278, checks on 231, reviewers on 101, the queue on 15 and canaries on 15, with 13 missing.
- No landing recorded a risk tier, so single-seat passes on high-risk changes are **unknown** this run.

**Measured work.** Seven hosts supplied 113,218 agent gate records, alongside 7,279 manual, 53 land and three CI records. Of the agent calls, 559 were `nix*` and 1,089 others were never admitted. Of 111,570 admitted non-nix calls, 37,659 ran under five wall-seconds (33.8%) and used 0.44% of measured wall time (62,812 of 14,123,384 wall-seconds). Admission waits totaled 4,748,924 agent-seconds, 2.8 times last run's total with fewer calls, while the median stayed at 0.024 seconds. A small share of calls therefore waits much longer. Selected medians in wall-seconds, lowest first: `quest check` 0.337 (13 calls, down from 1,558), `bun test` 2.612, `node` 4.588, `cargo check` 5.110, `cargo clippy` 7.166, `cargo test` 9.135, `cargo nextest` 12.913, `git push` 28.598, `just bench` 30.408, `just check` 47.552, `just gate` 58.720, `quest test` 63.135, `just ci` 81.245, `just dev` 89.859 and `just test` 97.262. Keep measurement separate from gating policy.

**Typed turns and decisions.** All seven typing hosts exported messages with the stock script and no warnings (five last run). Two of them had only agent-sent messages, which their T3 state confirms. The two hosts that run no agent sessions returned nothing. ClickHouse held 23,668 sessions starting in the window across seven hosts, 51 incomplete. One host has a single session there although its local logs and gate records show steady work, so its sessions are **missing coverage**. Private quests already track that upload.

| Repository | Human-turn candidates | Retained | Possible stalls | Answers before exclusions |
| --- | ---: | ---: | ---: | ---: |
| moq-dev/moq | 139 | 86 | 10 | 606 |
| Deployment | 490 | 429 | 9 | 548 |
| kixel-ai/quest | 256 | 203 | 4 | 333 |
| Host configuration | 169 | 128 | 6 | 267 |

A pattern filter set aside 208 short invocations, acknowledgements, numeric picks and long pastes, and the 846 retained turns were read. Status checks and stall questions came up in 29 (19 media, 10 tooling), close to last run's 31. Other repeated friction, with some turns in more than one group: model quota and account balance (33 turns), too many decisions or requests for agents to decide alone (13), and low-value work that should be deleted or postponed (12). Quests or landed changes already cover the first two.

| Agreement by last skill (Claude/Codex native) | Media | Tooling |
| --- | ---: | ---: |
| quest-yolo | 20 / 26 | 30 / 36 |
| quest-afk | 6 / 8 | 18 / 20 |
| quest-review | 16 / 17 | 4 / 4 |
| quest-back | 0 / 0 | 10 / 11 |
| browser | 10 / 10 | 0 / 0 |
| quest-finish | 0 / 0 | 6 / 7 |
| quest-plan | 6 / 6 | 0 / 0 |
| Other skills | 2 / 3 | 3 / 3 |
| Unattributed | 23 / 25 | 8 / 9 |
| All | 83 / 95 | 79 / 90 |

- Of 1,754 answers, 10 asked for an explanation. Agreement across the other 1,744 was **84.7%** in media (971/1,147) and **90.6%** in tooling (541/597), against 84.4% and 88.8%, with 111 and 33 typed overrides. Native Claude and Codex agreement was 87.4% and 87.8%. T3 Antigravity, which records no skill, was 84.4% (888/1,052) and 91.1% (462/507).
- Questions that recommended merging, landing or picking a PR were accepted 304 of 308 times: 189 of 193 in media and **115 of 115 in tooling**. They kept arriving after this repository adopted orchestrator decisions on December 31 ([#3001](https://github.com/kixel-ai/quest/pull/3001)). Which pick reasons ever change an outcome is not recorded, so [#3209](https://github.com/kixel-ai/quest/issues/3209) proposes recording the reason first and then leaving the cut to the maintainer.

## Role

- advice

## Scheduled

- 2027-01-09

## Related

- [Routing evidence archive](https://github.com/kixel-ai/quest/blob/00ccce59737cbe982152be3e9d2916aebf9520eb/quest/m1/routing-evidence/README.md#L330-L334) - escape baseline and runtime split
- [Model check](/quest/m1/model-check.md) - model and effort tallies
