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

**Run guidance.** These are the implementer's choices to revisit. Start the next window immediately after **2026-12-27 05:13:52 UTC**, the last instant included in the December 26 run. Count a fix in the week it landed. Record the new UTC cutoff before collecting data.

- Keep a row per repository where the fix landed or the message was recorded. A move alone does not establish that the importing PR introduced a defect. For cross-window comparisons, use the two media repositories as one group and the three tooling repositories (Quest, host configuration and the historical Worker) as the other. This keeps Worker work in the same group across its move.
- Pass the **local calendar date containing the prior UTC cutoff** to each date-only command. For the next run that is December 26 in Pacific time. Then filter to the precise UTC interval, excluding the start and including the end.
- Use `quest query` over ClickHouse `sessions`, `review_runs`, and `v_escaped_bugs` (plus `decisions` only for windows before hosts stopped posting them in [PR #2497](https://github.com/kixel-ai/quest/pull/2497)). Inventory typing hosts with `every-host --list`. From the audit checkout, save this entrypoint as `.tmp/audit.ts` and bundle it once. It reads only the executing host's logs and T3 SQLite state. Remote hosts need Bun and Git, with no Quest checkout.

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
- Distinguish an error visible in the diff, one a reviewer plausibly could have caught, and one that needed a runtime, platform or skipped lane. Tag races separately. Check whether a passing head had a finding or decision on the *same* defect. Route runtime fixes to the owner of the gate that could exercise them.
- Count last-head review coverage from `v_pr_review_coverage`, whose `matched` prefers the queue-tested head (`tested`) over GitHub's final head (`head`). Still require a posted round on `reviewed_head`, since carried and no-local-reviewer runs match too. Report `earlier` as unknown, not uncovered: the land gate also carries a pass to a head with the same diff or one that only merged the base, and those heads have no run of their own. Only `none` counts as uncovered.
- Rank gated command classes (`v_host_gate_runs`) from least wall time to most (wall duration only: [#2495](https://github.com/kixel-ai/quest/pull/2495) dropped cgroup CPU sampling). Shell-group recording was retired in [PR #1824](https://github.com/kixel-ai/quest/pull/1824). Read the command class before judging the placement. Keep daemon builds and unmeasured runs separate. What to gate remains the agent's call under the workspace rule.
- Read whole human turns. Set aside invocations, relays, logs, accepted suggestions and harness commands. Count a class only when the behavior recurs across PRs or messages. For decision answers compare the full picked and recommended sets by skill. Propose removing a question only where the answer is nearly always the recommendation.
- Find the owning design, check, test or rule and measure recurrence after it landed. Prefer removing the failure mode, then a check naming the remedy, then a test. Reserve prose for judgment calls. Whenever a prose rule's target escape rate (target escapes per mature reviewed PR across comparable exposed cohorts; treat immature or incomplete cohorts as inconclusive) shows no decline across two weekly runs, propose deleting the prose and replacing it with a mechanical check as a GitHub issue in the owning repository rather than adding stronger prose. Record each tracked rule's target class, cohort, escape count and mature reviewed-PR denominator over the same observation window so the next run compares rates, not shares of discovered escapes. Search quests, open issues, and PRs before filing follow-ups, reuse one or an active fix that covers the class, and link safe references in the PR. The run itself edits no skill or policy.
- Publish public references and anonymous aggregates only. Keep typed messages, private names and paths, host identifiers, private issue and PR references, and deployment details local. Keep the recurring file in the lowest milestone from m1 onward that has another open quest. Schedule it one week after the local run date.

**December 26 readout.** The window is (December 19 11:59:00, December 27 05:13:52] UTC, 2026. The five baseline repositories recorded 2,378 landings in live `v_landed`: 2,370 GitHub merges and eight queue-closed landings via `quest-land` (one in `moq-dev/moq`, seven in `kixel-ai/quest`; zero GitHub-merged PRs missing from `v_pulls`). Of those 2,378 PRs, 885 had a `## Caused by` section and 623 named culprit PRs. The 771 distinct candidate pairs (732 from `v_escaped_bugs` plus 39 non-standard culprit citations; both merge diffs available for all 770 non-empty pairs, with one zero-diff duplicate-fix merge excluded) yielded 740 escapes across 604 fixes and 597 unique culprits, with 31 exclusions (nine same-window backport duplicates, five intentional policy changes, five inherited upstream behaviors, four planned follow-ups, two duplicate-fix cleanups including one zero-diff merge, two move-only non-culprit imports, one pre-existing rule predating the cited PR, one prior repair, one quest-triage update, and one cross-repo link-label typo). The classes and catchability are judgments. A fix can contribute several pairs.

| Fix repository | Landed | Pairs | Escapes | Visible | Plausible | Runtime | Races (runtime) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| moq-dev/moq | 1,160 | 472 | 452 | 47 | 334 | 71 | 28 (16) |
| Deployment | 389 | 118 | 115 | 11 | 91 | 13 | 15 (6) |
| kixel-ai/quest | 408 | 100 | 96 | 15 | 57 | 24 | 5 (4) |
| Host configuration | 421 | 81 | 77 | 11 | 25 | 41 | 12 (12) |
| Historical Worker | 0 | 0 | 0 | 0 | 0 | 0 | 0 (0) |

Media had 567 escapes from 590 pairs across 1,549 landings (previously 600 from 619 across 1,576). Tooling had 173 from 181 across 829 (previously 68 from 71 across 499). Of this run's escapes, 493 named culprits from before the window and 437 fixes landed more than seven days after their culprit. The counts describe discoveries, not the odds that a new change breaks something.

**What recurred.** Each pair has one primary class. Race tags cut across classes.

- **State accounting** accounted for 168 escapes (91, 35, 25, 17, 0 in table order; 22.7%) and **missed transitions or wakes** for 139 (98, 29, 7, 5, 0; 18.8%). In `moq-dev/moq`, the new simulation and cache-oracle sweeps surfaced deep multi-route handover, backfill, eviction, and lost-wakeup bugs (for example [PR #12780](https://github.com/moq-dev/moq/pull/12780), [PR #14275](https://github.com/moq-dev/moq/pull/14275), and [PR #14463](https://github.com/moq-dev/moq/pull/14463); active sweep follow-ups tracked in [moq-dev/moq#14254](https://github.com/moq-dev/moq/issues/14254) and [moq-dev/moq#14332](https://github.com/moq-dev/moq/issues/14332)). In deployment, billing, token-scoping, and drain-accounting fixes dominated state and transition work.
- **Contract changes** accounted for 128 escapes (86, 12, 23, 7, 0), 17.3% of escapes versus 21.0% last run. All December 19 contract follow-ups closed ([moq-dev/moq#12605](https://github.com/moq-dev/moq/issues/12605), [moq-dev/moq#12608](https://github.com/moq-dev/moq/issues/12608), [moq-dev/moq#12466](https://github.com/moq-dev/moq/issues/12466)), though remaining pre-retirement JS/Rust parity fixes ([PR #13855](https://github.com/moq-dev/moq/pull/13855), [PR #13892](https://github.com/moq-dev/moq/pull/13892)) and conditional feature-gate breaks ([PR #13562](https://github.com/moq-dev/moq/pull/13562), [PR #13765](https://github.com/moq-dev/moq/pull/13765), [PR #14233](https://github.com/moq-dev/moq/pull/14233)) still landed during the week. In deployment, missing per-crate dev-dependency feature declarations (hidden by workspace feature unification) are covered by a private follow-up issue.
- **Platform and environment assumptions** accounted for 86 escapes (45, 4, 22, 15, 0; 11.6%). In `kixel-ai/quest`, six test-environment isolation and Windows handle-cleanup escapes landed ([PR #2266](https://github.com/kixel-ai/quest/pull/2266), [PR #2420](https://github.com/kixel-ai/quest/pull/2420), [PR #2714](https://github.com/kixel-ai/quest/pull/2714), [PR #2723](https://github.com/kixel-ai/quest/pull/2723), [PR #2765](https://github.com/kixel-ai/quest/pull/2765), [PR #2772](https://github.com/kixel-ai/quest/pull/2772); filed [hermetic CLI test-env helper](https://github.com/kixel-ai/quest/issues/2806)), alongside repeated macOS process-group teardown escapes (`EPERM` on exiting groups and missed descendant reaping in [PR #2645](https://github.com/kixel-ai/quest/pull/2645) and [PR #2756](https://github.com/kixel-ai/quest/pull/2756), plus a matching host-configuration escape; filed [shared macOS process-group teardown helper](https://github.com/kixel-ai/quest/issues/2805)). Windows CLI/task-path fixes ([PR #2272](https://github.com/kixel-ai/quest/pull/2272), [PR #2445](https://github.com/kixel-ai/quest/pull/2445), [PR #2545](https://github.com/kixel-ai/quest/pull/2545), [PR #2617](https://github.com/kixel-ai/quest/pull/2617), [PR #2778](https://github.com/kixel-ai/quest/pull/2778)) are tracked alongside targeted Windows CI gating ([release-skew-and-windows-gates.md](/quest/m0/audit-remediation/release-skew-and-windows-gates.md)).
- **Timing** accounted for 77 escapes (46, 16, 4, 11, 0; 10.4%). In `moq-dev/moq`, Rust tests continued hitting `start_paused = true` over real sockets and sub-second host-clock bounds ([PR #13262](https://github.com/moq-dev/moq/pull/13262), [PR #13415](https://github.com/moq-dev/moq/pull/13415), [PR #13427](https://github.com/moq-dev/moq/pull/13427), [PR #13685](https://github.com/moq-dev/moq/pull/13685), [PR #14031](https://github.com/moq-dev/moq/pull/14031), [PR #14136](https://github.com/moq-dev/moq/pull/14136); filed [Rust paused-socket and host-clock test lint](https://github.com/moq-dev/moq/issues/14513)), while JS tests hit leaked spies, timers, and post-teardown async races ([PR #13309](https://github.com/moq-dev/moq/pull/13309), [PR #13941](https://github.com/moq-dev/moq/pull/13941), [PR #14228](https://github.com/moq-dev/moq/pull/14228), [PR #14318](https://github.com/moq-dev/moq/pull/14318), [PR #14469](https://github.com/moq-dev/moq/pull/14469); filed [Bun preload spy and timer cleanup guard](https://github.com/moq-dev/moq/issues/14514)). In host configuration, single-poll alert noise, boot-race `OnFailure` units, and concurrent host-timer/config-edit races accounted for 12 escapes across alert and service units; filed a private follow-up issue enforcing multi-poll debouncing, boot-grace allowlists, and lock serialization in host tests. In deployment, ten test-readiness and host-load timing fixes landed; filed a private follow-up issue for shared event-driven readiness helpers alongside the per-crate dev-feature check.
- **Other causes** accounted for 53 pairs (28, 10, 6, 9, 0), **performance** for 43 (32, 3, 4, 4, 0), **growth or unbounded work** for 34 (23, 5, 0, 6, 0), and **workload selection** for 12 (3, 1, 5, 3, 0). Of 60 races across classes, 38 needed runtime evidence.

**Prose sunset.** Carrying forward the fixed seven-day observation window from December 12 11:59 UTC through December 19 11:59 UTC yields **1,686 mature verified-exposed reviewed PRs** with both a matched `tested` or final head with a posted round and a verified `rules_version` descendant of [PR #799](https://github.com/kixel-ai/quest/pull/799) (632 `moq-dev/moq`, 649 Deployment, 231 `kixel-ai/quest`, 174 Host configuration, 0 Historical Worker; zero matched PRs lacked a verified `rules_version`). Across all 1,686 mature PRs, attributed fixes landing within seven days totaled **192 escapes (11.4%)**, down from 12.2% (85/695):

- **Contract changes:** **27 / 1,686 (1.6%)** versus week 1's **3.2%** (22/695), and **1.4%** (14/1,037) excluding Deployment — clear decline; retain the contract-change review instruction.
- **Platform and environment assumptions:** **15 / 1,686 (0.9%)** versus week 1's **2.9%** (20/695), and **0.9%** (9/1,037) excluding Deployment — clear decline; no prose deletion triggered.
- **Timing:** **31 / 1,686 (1.8%)** overall versus week 1's **1.4%** (10/695) — no aggregate decline, **inconclusive under the comparable-cohort bar**. Week 1 included only 30 Deployment PRs (4.3% of the 695-PR cohort, while 592 had `earlier` heads during queue cutover), whereas week 2 includes 649 Deployment PRs (38.5%), which accounted for 25 of the 31 timing escapes (**3.9%** in Deployment vs **0.6%**, 6/1,037, across the other three repositories). No prose deletion is proposed yet; instead, mechanical timing checks were filed in `moq-dev/moq` ([moq-dev/moq#14513](https://github.com/moq-dev/moq/issues/14513), [moq-dev/moq#14514](https://github.com/moq-dev/moq/issues/14514)) and Deployment. Next run (January 2), carry forward `(December 19 11:59:00, December 27 05:13:52]` UTC—where all four active repositories have full queue-matched coverage—and compare directly against these full-coverage baselines (**contract 1.6%, timing 1.8% [Deployment 3.9%], platform 0.9%**).

**Review coverage.** Match posted runs and rounds by repository and PR across all 2,378 baseline landings using `v_pr_review_coverage`. The last-head column requires a posted round on `reviewed_head` matching `tested` or `head`. Treat `earlier` (182 PRs) as unknown, not uncovered; `none` (80 PRs: 29, 17, 4, 30, 0) is uncovered. Another nine PRs matched via carried runs (zero via no-local-reviewer runs), and five had a review heading only in the PR body.

| Repository | Any posted round | Last head | Reviewer rounds | Fixed / refuted | PRs reaching round 4 |
| --- | ---: | ---: | ---: | ---: | ---: |
| moq-dev/moq | 1,131 | 1,015 | 4,964 | 1,946 / 609 | 90 |
| Deployment | 372 | 344 | 1,394 | 631 / 176 | 17 |
| kixel-ai/quest | 405 | 380 | 1,750 | 970 / 233 | 36 |
| Host configuration | 392 | 368 | 1,109 | 485 / 130 | 16 |
| Historical Worker | 0 | 0 | 0 | 0 / 0 | 0 |

- Posted rounds covered 2,300 of 2,378 landings (96.7%), last-head posted rounds covered 2,107 (88.6%), and PRs reaching round 4+ numbered 159 (6.7% vs 5.3% last run). Zero non-carried high-risk last-head passes showed only one gating seat (down from one).
- Of 740 escape pairs (597 unique culprits), 478 had a posted round on the culprit PR, 367 a pass on its tested or final head, and four an acceptance there. Scanning overlapping findings across all 740 escapes and verifying by hand found **31 exact same-defect warnings refuted on the culprit PR**: **18** dismissed by the retired tiebreaker, **one** dismissed by the adversarial advisor ([moq-dev/moq#12269](https://github.com/moq-dev/moq/pull/12269)), and **12** refuted without tiebreaker (public examples include [moq-dev/moq#12510](https://github.com/moq-dev/moq/pull/12510), [moq-dev/moq#12704](https://github.com/moq-dev/moq/pull/12704), [moq-dev/moq#12733](https://github.com/moq-dev/moq/pull/12733), and [kixel-ai/quest#2487](https://github.com/kixel-ai/quest/pull/2487)). Culprit check rollups were successful for 569 pairs, failed for 71, pending for two, and absent for 98 (84 queue-closed culprits checked inside `quest-land` plus 14 GitHub merges without a rollup).
- Explicit discovery labels named checks on 304 pairs, people on 278, reviewers on 90, canaries on 31, the queue on 26, and missing or other on 11.
- Zero GitHub-merged PRs were missing from `v_pulls`, and live `v_landed` now captures queue-closed landings cleanly ([PR #2188](https://github.com/kixel-ai/quest/pull/2188) live).

**Measured work.** Seven hosts supplied 146,173 agent gate records (`v_host_gate_runs`, December 19 11:59–December 27 05:13 UTC; ranked by wall duration only since [PR #2495](https://github.com/kixel-ai/quest/pull/2495) dropped cgroup CPU sampling, alongside 9,740 manual, 49 CI, and four land records). Of those 146,173 agent calls, 1,504 were `nix*` calls (including daemon builds) and 304 non-nix calls were never admitted (cancelled/unmeasured). Of 144,365 admitted non-nix calls, 54,365 ran under five wall-seconds (37.7%). They consumed 0.84% of measured wall time (93,035 of 11,012,791 wall-seconds), while all admitted non-nix calls waited 1,715,964 agent-seconds for admission (median 0.023 seconds). Selected command medians in wall-seconds, lowest first, were `quest check` 0.416 (1,558 calls, 1,549 under five wall-seconds, 15,120 agent-seconds waiting), `node` 0.853 (1,582 calls, 1,550 under five wall-seconds, 4,573 agent-seconds waiting), `bun test` 2.363, `git push` 3.738, `cargo test` 7.767, `cargo clippy` 9.044, `systemd-run` 9.439, `cargo check` 10.121, `cargo nextest` 22.308, `just check` 28.880, `just gate` 54.704, `just ci` 82.513, `just test` 94.356, `quest review` 107.929, `just dev` 117.929, and `just bench` 224.957. Direct gated `quest review` invocations rose from five to 31 (6,149 wall-seconds). Shell-group records remained zero (retired in [PR #1824](https://github.com/kixel-ai/quest/pull/1824)). Keep measurement separate from gating policy.

**Typed turns and decisions.** Five of seven typing hosts exported messages: four cleanly with stock `scripts/audit-messages.ts` and zero malformed log warnings, and one after skipping T3 `workflow:*` messages carrying `payload.createdBy === "system"`, which crashed stock `readT3Messages`. Two typing hosts were unreachable over SSH (missing coverage); the remaining two non-typing hosts run no agent sessions (one also fails stock `messages()` because `~/.t3` exists without `statev2.sqlite`). ClickHouse recorded 36,390 distinct sessions starting in the window across seven hosts, with 290 incomplete (down from 1,051). ClickHouse `decisions` recorded 10,888 rows (zero `picked` values) before hosts stopped posting them on December 26 after [PR #2497](https://github.com/kixel-ai/quest/pull/2497).

[kixel-ai/quest#2248](https://github.com/kixel-ai/quest/issues/2248) eliminated `async-answer:` message leaks (zero leaked replies in baseline messages) and restored T3 Antigravity answer export (2,485 baseline answers). Two exporter defects remain (filed in [kixel-ai/quest#2804](https://github.com/kixel-ai/quest/issues/2804)): the T3 `createdBy: "system"` crash above, and Claude resume duplication (**623 duplicate Claude answers** across 196 distinct `(dialogId, questionIndex)` pairs, which also accounted for all 615 raw deleted-worktree paths on answers; deduplicating by `(harness, time, dialogId, questionIndex)` leaves zero raw worktree paths). The table below reports baseline human-turn candidates and deduplicated cross-harness answers before exclusions (5 of 7 typing hosts).

| Repository | Human-turn candidates | Retained | Possible stalls | Answers before exclusions |
| --- | ---: | ---: | ---: | ---: |
| moq-dev/moq | 277 | 178 | 10 | 1,313 |
| Deployment | 488 | 412 | 7 | 701 |
| kixel-ai/quest | 295 | 216 | 7 | 576 |
| Host configuration | 301 | 219 | 7 | 515 |
| Historical Worker | 0 | 0 | 0 | 0 |

Setting aside 336 invocations, bare mode toggles, short acknowledgements, numeric picks, and pasted logs left 1,025 retained turns; 17 of 590 media turns and 14 of 435 tooling turns raised possible stalls, status checks, or queue-wait nudges (31 total, down from 52). Recurring user friction centered on GitHub GraphQL rate-limit exhaustion blocking dispatches and `quest review` (partially mitigated by [PR #2571](https://github.com/kixel-ai/quest/pull/2571) and [PR #2764](https://github.com/kixel-ai/quest/pull/2764)), merge-queue waits, model-routing/quota adjustments, and interactive dev-server conflicts with local CI in deployment (cookie isolation and ungated dev servers landed during the week; filed a private deployment issue to isolate local CI from interactive dev servers).

| Agreement by last skill (Claude/Codex native, dedup) | Media | Tooling |
| --- | ---: | ---: |
| quest-yolo | 53 / 65 | 75 / 82 |
| quest-back | 31 / 41 | 27 / 35 |
| quest-afk | 25 / 34 | 19 / 28 |
| browser | 28 / 38 | 9 / 12 |
| quest-review | 23 / 29 | 8 / 8 |
| secrets | 22 / 34 | 0 / 0 |
| quest-plan | 19 / 24 | 7 / 7 |
| repo-settings | 16 / 24 | 0 / 0 |
| quest-finish | 14 / 17 | 4 / 4 |
| quest-merge | 8 / 12 | 4 / 6 |
| tune-instructions | 0 / 0 | 7 / 14 |
| quest-advice | 2 / 3 | 8 / 8 |
| quest-import | 11 / 11 | 0 / 0 |
| quest-brainstorm | 7 / 9 | 0 / 0 |
| quest-iterate | 4 / 4 | 1 / 1 |
| Unattributed | 30 / 34 | 23 / 28 |
| All | 293 / 379 | 192 / 233 |

- Across all harnesses after deduplicating Claude resumes and excluding 30 explanation requests and two prompts without recommendations (3,073 valid answers), agreement was **84.4%** in media (1,678/1,988) and **88.8%** in tooling (963/1,085), with 202 and 66 typed overrides. Native Claude/Codex agreement rose to **77.3%** in media (293/379) and **82.4%** in tooling (192/233; previously 70.6% and 79.3%), with 59 and 24 typed overrides; T3 Antigravity (all `skill: null` in `readT3Answers`) recorded **86.1%** in media (1,385/1,609) and **90.5%** in tooling (771/852), with 143 and 42 typed overrides.
- True merge-pick prompts totaled 83 in media (77/83 agreed) and 51 in tooling (47/51 agreed). Keep-or-drop prompts totaled 73 in media (57/73) and 61 in tooling (54/61). Review-finding prompts offering both a fix and `quest review accept` fell from 13 to four across all harnesses (one fix and one deferred to `/quest-advice` in media; two fix and zero accept in tooling). No question prompt showed near-100% rubber-stamping outside already-automated merge paths; no prompt deletion is proposed.

## Role

- advice

## Scheduled

- 2027-01-02

## Related

- [Routing evidence archive](https://github.com/kixel-ai/quest/blob/00ccce59737cbe982152be3e9d2916aebf9520eb/quest/m1/routing-evidence/README.md#L330-L334) - escape baseline and runtime split
- [Model check](/quest/m1/model-check.md) - model and effort tallies
