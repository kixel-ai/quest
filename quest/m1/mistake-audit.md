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

**Run guidance.** These are the implementer's choices to revisit. Start the next window immediately after **2026-12-12 09:27 UTC**, the last instant included in the December 12 run. Count a fix in the week it merged. Record the new UTC cutoff before collecting data.

- Keep a row per repository where the fix merged or the message was recorded. A move alone does not establish that the importing PR introduced a defect. For cross-window comparisons, use the two media repositories as one group and the three tooling repositories (Quest, host configuration and the historical Worker) as the other. This keeps Worker work in the same group across its move.
- Pass the **local calendar date containing the prior UTC cutoff** to each date-only command. For the next run that is December 12 in Pacific time. Then filter to the precise UTC interval, excluding the start and including the end.
- Use `quest query` over ClickHouse `sessions`, `review_runs`, `v_escaped_bugs` and `decisions`. Inventory typing hosts with `every-host --list`. From the audit checkout, save this entrypoint as `.tmp/audit.ts` and bundle it once. It reads only the executing host's logs and T3 SQLite state. Remote hosts need Bun and Git, with no Quest checkout.

  ```ts
  import { homedir } from "node:os";
  import { messages } from "../packages/cli/src/transcript-parse";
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
- Enumerate the `## Caused by` bullets in **every** fix with a GitHub merge timestamp in the window. Deduplicate by fix and named culprit, including the repository of each. `fixedBy` misses old culprits and incident rollups can collapse several links. Batch the PR metadata, checks and file lists. Keep pair bundles in ignored local storage, divide them into batches, and inspect the two merge diffs and the attribution line. Exclude planned follow-ups, inherited behavior, intentional policy changes and findings fixed before the culprit landed. Retain only the fix's attribution line as the escape record. No eval cases or model/effort tallies.
- Distinguish an error visible in the diff, one a reviewer plausibly could have caught, and one that needed a runtime, platform or skipped lane. Tag races separately. Check whether a passing head had a finding or decision on the *same* defect. Route runtime fixes to the owner of the gate that could exercise them.
- Count last-head review coverage from `v_pr_review_coverage`, whose `matched` prefers the queue-tested head (`tested`) over GitHub's final head (`head`). Still require a posted round on `reviewed_head`, since carried and no-local-reviewer runs match too. Report `earlier` as unknown, not uncovered: the land gate also carries a pass to a head with the same diff or one that only merged the base, and those heads have no run of their own. Only `none` counts as uncovered.
- Rank gated command classes from least CPU to most and unshared shell groups from most CPU to least. Read the command class before judging the placement. Keep daemon builds, shared CPU and unmeasured groups separate. What to gate remains the agent's call under the workspace rule.
- Read whole human turns. Set aside invocations, relays, logs, accepted suggestions and harness commands. Count a class only when the behavior recurs across PRs or messages. For decision answers compare the full picked and recommended sets by skill. Propose removing a question only where the answer is nearly always the recommendation.
- Find the owning design, check, test or rule and measure recurrence after it landed. Prefer removing the failure mode, then a check naming the remedy, then a test. Reserve prose for judgment calls. Whenever a prose rule's target escape rate (target escapes per mature reviewed PR across comparable exposed cohorts; treat immature or incomplete cohorts as inconclusive) shows no decline across two weekly runs, propose deleting the prose and replacing it with a mechanical check as a GitHub issue in the owning repository rather than adding stronger prose. Record each tracked rule's target class, cohort, escape count and mature reviewed-PR denominator over the same observation window so the next run compares rates, not shares of discovered escapes. Search quests, open issues, and PRs before filing follow-ups, reuse one or an active fix that covers the class, and link safe references in the PR. The run itself edits no skill or policy.
- Publish public references and anonymous aggregates only. Keep typed messages, private names and paths, host identifiers, private issue and PR references, and deployment details local. Keep the recurring file in the lowest milestone from m1 onward that has another open quest. Schedule it one week after the local run date.

**December 12 readout.** The window is (December 3 00:08, December 12 09:27] UTC, 2026. GitHub supplied 2,040 merges. Of those, 558 had a `## Caused by` section and 465 named PRs. The 599 distinct candidate pairs yielded 510 escapes across 399 fixes. Both merge diffs were available for 595 pairs. The audit excluded 88 pairs, including three unmerged references, repeat backports, prior repairs, intentional choices and inherited behavior. One historical culprit was unreadable and remains unknown. The classes and catchability are judgments. A fix can contribute several pairs.

| Fix repository | Merges | Pairs | Escapes | Visible | Plausible | Runtime | Races (runtime) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| moq-dev/moq | 588 | 195 | 166 | 51 | 92 | 23 | 41 (5) |
| Deployment | 772 | 258 | 220 | 42 | 117 | 61 | 73 (16) |
| kixel-ai/quest | 377 | 79 | 65 | 18 | 18 | 29 | 23 (11) |
| Host configuration | 302 | 67 | 59 | 16 | 13 | 30 | 8 (4) |
| Historical Worker | 1 | 0 | 0 | 0 | 0 | 0 | 0 (0) |

Media had 386 escapes from 453 pairs across 1,360 merges. Tooling had 124 from 146 across 680. The [prior window](https://github.com/kixel-ai/quest/pull/1286) was shorter. Of this run's escapes, 330 named culprits from before the window and 251 fixes landed more than seven days after their culprit. The counts describe discoveries, not the odds that a new change breaks something.

**What recurred.** Each pair has one primary class. Race tags cut across classes.

- **Contract changes** left 127 consumers behind (49, 43, 20, 15, 0 in table order), 24.9% of escapes versus 24.5% last run. Examples include [a Swift smoke consumer](https://github.com/moq-dev/moq/pull/11351) and [the generated starter](https://github.com/kixel-ai/quest/pull/1612). The [Swift dry-run issue](https://github.com/moq-dev/moq/issues/10894) covers the former. Keep the [existing decision on scheduled consumers](https://github.com/moq-dev/moq/issues/10398) in view.
- **Timing** accounted for 88 pairs (23, 45, 16, 4, 0). Five of Quest's 16 culprits landed after the [review replacement fixture fix](https://github.com/kixel-ai/quest/pull/1346). [Await reviewer readiness](https://github.com/kixel-ai/quest/pull/1964) applies the handshake to cancellation. Two JS tests waited a fixed number of turns for a peer. [Await the peer event](https://github.com/moq-dev/moq/issues/11403). A separate issue covers port reuse in deployment tests.
- **Platform and environment assumptions** accounted for 96 pairs, 70 requiring runtime evidence. Three Quest fixes dealt with losing a child's exit during spawn. The [merge oracle change](https://github.com/kixel-ai/quest/pull/1692) repeated the pattern after the [reviewer fix](https://github.com/kixel-ai/quest/pull/1577). [Retain generator exits](https://github.com/kixel-ai/quest/pull/1962) covers the deterministic path the queue keeps. An issue in host configuration covers installer fixtures reading the real host's state.
- **State accounting** accounted for 74 pairs, missed transitions or wakes for 58, workload selection for 24, performance for 20, growth or unbounded work for six and other causes for 17. Of 145 races, 36 needed runtime evidence. Recheck [state ownership](https://github.com/moq-dev/moq/issues/10337), [growth](https://github.com/moq-dev/moq/issues/10330) and the [existing Miri selection](https://github.com/moq-dev/moq/issues/10399). The replacement dashboards already [check result size](https://github.com/kixel-ai/quest/issues/1293).

**Prose sunset.** For a fixed seven-day observation, take culprits merged in this window through December 5 09:27 UTC. Of 414 mature merges, 265 had a reviewer round and a pass or acceptance on GitHub's final head. Count attributed fixes merged within seven days of those culprits, including cross-repository fixes. There were 16 contract pairs from 13 culprit PRs (12/161, 0/11, 3/88, 1/5 and no eligible Worker head), three timing pairs and three platform pairs. This is a partial baseline. All 265 lack a posted rules version, so exposure to the [contract tracing instruction](https://github.com/kixel-ai/quest/pull/799) and test guidance is unknown. Last run measured the share of escapes. None has two comparable, complete weekly rates. No deletion proposed. Next time, carry the unripe interval forward from December 5 09:27 UTC, count each culprit's first seven days of fixes even across audit boundaries and verify exposure before comparing rates. Use the recorded version for bundled rules and the actual fetched base tip for repository rules. Leave unverifiable exposure unknown.

**Review coverage.** Match posted runs and rounds by repository and PR, including historical imports whose ingest timestamps are deliberately backdated. The last-head column requires a posted round on GitHub's final head and a passing or accepted run there. Queue landings can move a PR branch. Treat a differing or missing head as unknown. The findings columns include earlier rounds on these PRs.

| Repository | Any posted round | Last head | Reviewer rounds | Fixed / refuted | PRs reaching round 4 |
| --- | ---: | ---: | ---: | ---: | ---: |
| moq-dev/moq | 528 | 470 | 3,136 | 1,693 / 551 | 85 |
| Deployment | 617 | 30 | 3,689 | 2,048 / 809 | 116 |
| kixel-ai/quest | 367 | 352 | 1,934 | 1,183 / 452 | 61 |
| Host configuration | 289 | 53 | 1,239 | 495 / 345 | 20 |
| Historical Worker | 0 | 0 | 0 | 0 / 0 | 0 |

- Posted rounds covered 1,801 merges. Another 45 had a review heading only in the PR body, with coverage unverified. Of the high-risk last-head passes after the [two-seat change](https://github.com/kixel-ai/quest/pull/1441), nine runs showed one seat. All nine used a [prior ladder](https://github.com/kixel-ai/quest/blob/005acfec423313c5d127852be4e226c30cb2ca8d/packages/cli/src/models.ts#L103-L111) allowing one seat on smaller levels. The actual level was missing.
- Of 510 escape pairs, 264 had a posted round on the culprit PR, 109 a pass on its final head and nine an acceptance there. Matching the defect by hand found at least three last-head warnings. The [Kotlin publish warning](https://github.com/moq-dev/moq/pull/10393) was refuted. The [binding default](https://github.com/moq-dev/moq/pull/10367) and [single late frame](https://github.com/moq-dev/moq/pull/10979) were marked fixed but still required repair. The [finding attribution decision](https://github.com/kixel-ai/quest/issues/1299) stands. Last-check rollups were successful for 442 pairs, failed for 67 and absent for one. A red rollup alone cannot identify the defect.
- Explicit discovery labels named checks on 210 pairs, people on 128, reviewers on 89, the queue on 42 and canaries on four. Another 37 had other or missing labels.
- The forge supplied 83 merges missing from the merged set in `v_pulls` (75, 0, 7, 1, 0). [Check the cutover against GitHub](/quest/m0/visibility/merged-pull-gaps.md). The 419 distinct pairs in `v_breakages` were a cross-check only.

**Measured work.** Eight hosts supplied agent gate records starting December 8 19:48 UTC, with staggered coverage. Of 19,348 calls, 264 included daemon builds. Of the remainder, 203 lacked CPU measurements. Of 18,881 measured calls, 5,975 used under five CPU-seconds (31.6%, previously 27.5% on one host). They used 0.14% of CPU and waited 423,240 agent-seconds for admission, median 0.257 seconds. Selected command medians in CPU-seconds, lowest first, were `true` 0.006, `git push` 0.273, `bun test` 1.219, `quest review` 2.782, `cargo test` 13.857, `cargo nextest` 29.883, `just test` 244.965 and `just check` 421.462. A push may invoke the pre-push gate. There were 33 [direct review invocations](https://github.com/kixel-ai/quest/issues/1294). Keep measurement separate from gating policy.

Seven hosts reported 315,466 shell groups, four with CPU. Of these groups 142,450 lacked CPU and 3,665 were shared (flags overlap). The 169,557 measured unshared groups used 176.82 CPU-hours. The 1,161 over 60 CPU-seconds used 107.38 hours. The heaviest groups used 18,985, 14,414 and 11,703 seconds. They contained, respectively, a proof command and log reads, Quest and forge commands, and a shell script with text processing. The top repeating signatures by total CPU were `quest` (9,070 seconds across 4,323 groups), `quest review` (7,888 across 629) and `cat; quest start` (7,695 across 86). The names cannot assign a group's CPU to any one command.

**Typed turns and decisions.** Eight hosts exported messages. Seven supplied in-scope records. Two exporters skipped 22 malformed log lines, with unknown effect on totals. ClickHouse saw 26,565 distinct sessions starting in the window across seven hosts, 8,551 incomplete. Only one of 1,161 decision rows had a picked value. The following counts use the typed exports, comparing complete sets of picks with complete sets of recommendations and excluding 30 explanation requests.

| Repository | Human-turn candidates | Retained | Possible stalls | Answers before exclusions |
| --- | ---: | ---: | ---: | ---: |
| moq-dev/moq | 431 | 238 | 4 | 1,132 |
| Deployment | 519 | 351 | 3 | 1,002 |
| kixel-ai/quest | 361 | 200 | 0 | 725 |
| Host configuration | 413 | 280 | 2 | 505 |
| Historical Worker | 0 | 0 | 0 | 0 |

After setting aside 655 invocations, relays, logs, directives and acknowledgements, seven of 589 media turns and two of 480 tooling turns raised possible stalls (previously five of 507 and five of 334). These include questions about progress. They do not prove a foreground wait. No recurring return of already-triaged issues was confirmed after the [import fix](https://github.com/kixel-ai/quest/pull/1280). Milestone questions alone did not establish a new start outside scope.

| Agreement by last skill | Media | Tooling |
| --- | ---: | ---: |
| quest-run | 416 / 511 | 324 / 376 |
| quest-afk | 380 / 474 | 157 / 184 |
| quest-advice | 269 / 318 | 164 / 179 |
| quest-finish | 220 / 249 | 109 / 117 |
| quest-review | 102 / 119 | 41 / 56 |
| quest-merge | 53 / 64 | 28 / 34 |
| quest-import | 57 / 62 | 25 / 29 |
| quest-plan | 22 / 33 | 21 / 30 |
| quest-yolo | 41 / 46 | 14 / 17 |
| quest-iterate | 1 / 7 | 4 / 6 |
| quest-start | 8 / 10 | 0 / 0 |
| Other named skills | 125 / 158 | 113 / 141 |
| Unattributed | 48 / 59 | 35 / 55 |
| All | 1,742 / 2,110 | 1,035 / 1,224 |

- Agreement was 82.6% in media and 84.6% in tooling (previously 82.8% and 87.6%). Typed overrides numbered 220 and 103. On merge choices, agreement was 496/509 and 409/417. Twenty-one answers differed. Keep-or-drop prompts had 19/30 and 21/27. Other decisions had 1,227/1,571 and 605/780.
- Of 231 review-related prompts offering both a fix and acceptance, 158 picked a fix, 49 acceptance, nine advice, five a typed answer and ten another option. These count explicit answers, with no inference from subsequent commits. Total `next decide` stops including unanswered ones remain unknown. Keep the decision. Recheck prompt mix after the [auto-merge change](https://github.com/kixel-ai/quest/pull/1682).

## Role

- advice

## Scheduled

- 2026-12-19

## Related

- [Routing evidence archive](https://github.com/kixel-ai/quest/blob/00ccce59737cbe982152be3e9d2916aebf9520eb/quest/m1/routing-evidence/README.md#L330-L334) - escape baseline and runtime split
- [Model check](/quest/m1/model-check.md) - model and effort tallies
