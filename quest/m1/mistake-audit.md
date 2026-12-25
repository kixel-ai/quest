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

**Run guidance.** These are the implementer's choices to revisit. Start the next window immediately after **2026-12-19 11:59 UTC**, the last instant included in the December 19 run. Count a fix in the week it landed. Record the new UTC cutoff before collecting data.

- Keep a row per repository where the fix landed or the message was recorded. A move alone does not establish that the importing PR introduced a defect. For cross-window comparisons, use the two media repositories as one group and the three tooling repositories (Quest, host configuration and the historical Worker) as the other. This keeps Worker work in the same group across its move.
- Pass the **local calendar date containing the prior UTC cutoff** to each date-only command. For the next run that is December 19 in Pacific time. Then filter to the precise UTC interval, excluding the start and including the end.
- Use `quest query` over ClickHouse `sessions`, `review_runs`, and `v_escaped_bugs` (plus `decisions` only for pre-[drop-transcript-forensics.md](/quest/m0/drop-transcript-forensics.md) historical windows). Inventory typing hosts with `every-host --list`. From the audit checkout, save this entrypoint as `.tmp/audit.ts` and bundle it once (importing from `../scripts/audit-messages` once [drop-transcript-forensics.md](/quest/m0/drop-transcript-forensics.md) moves `messages()` there, or `../packages/cli/src/telemetry/transcript-parse` beforehand). It reads only the executing host's logs and T3 SQLite state. Remote hosts need Bun and Git, with no Quest checkout.

  ```ts
  import { homedir } from "node:os";
  import { messages } from "../scripts/audit-messages"; // pre-drop-transcript-forensics: ../packages/cli/src/telemetry/transcript-parse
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

**December 19 readout.** The window is (December 12 09:27, December 19 11:59] UTC, 2026. The five baseline repositories recorded 2,075 landings: 811 GitHub merges, 1,249 queue-closed landings via `quest-land`, and 15 December 12 transition PRs closed without a `queue_landings` row (verified against default-branch commits). Of those 2,075 PRs, 760 had a `## Caused by` section and 633 named culprit PRs. The 690 distinct candidate pairs (including 12 non-standard culprit citations; both merge diffs available for all 690) yielded 668 escapes across 541 fixes and 531 unique culprits, with 22 exclusions (five policy changes, two quest-triage updates, two prior repairs, two inherited upstream behaviors, two duplicate-fix cleanups, two new invariant enforcements, and seven other planned or inherited items). The classes and catchability are judgments. A fix can contribute several pairs.

| Fix repository | Landed | Pairs | Escapes | Visible | Plausible | Runtime | Races (runtime) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| moq-dev/moq | 822 | 392 | 376 | 133 | 214 | 29 | 63 (2) |
| Deployment | 754 | 227 | 224 | 69 | 103 | 52 | 83 (20) |
| kixel-ai/quest | 281 | 42 | 40 | 17 | 7 | 16 | 4 (3) |
| Host configuration | 218 | 29 | 28 | 12 | 1 | 15 | 2 (2) |
| Historical Worker | 0 | 0 | 0 | 0 | 0 | 0 | 0 (0) |

Media had 600 escapes from 619 pairs across 1,576 landings (previously 386 from 453 across 1,360). Tooling had 68 from 71 across 499 (previously 124 from 146 across 680). Of this run's escapes, 470 named culprits from before the window and 354 fixes landed more than seven days after their culprit. The counts describe discoveries, not the odds that a new change breaks something.

**What recurred.** Each pair has one primary class. Race tags cut across classes.

- **Contract changes** accounted for 140 escapes (82, 42, 11, 5, 0 in table order), 21.0% of escapes versus 24.9% last run. Recurring public patterns include JS/Rust parity drift (eight pairs in `moq-dev/moq`, covered by [retiring the JS protocol port](https://github.com/moq-dev/moq/issues/12466)), `serde_json::Map::remove` swap-removing keys under `preserve_order` ([PR #12316](https://github.com/moq-dev/moq/pull/12316), [PR #12461](https://github.com/moq-dev/moq/pull/12461); filed [clippy disallow issue](https://github.com/moq-dev/moq/issues/12605)), and missing Cargo feature gates ([PR #11995](https://github.com/moq-dev/moq/pull/11995), [PR #12443](https://github.com/moq-dev/moq/pull/12443); filed [diff-scoped feature-set check](https://github.com/moq-dev/moq/issues/12608)).
- **State accounting** accounted for 120 pairs (75, 33, 5, 7, 0) and **missed transitions or wakes** for 112 (80, 26, 4, 2, 0), including five `moq-dev/moq` fixes for missing cooperative `kio::coop::Budget` yields in tight loops (all five were pre-probe culprits surfaced by the [kio simulation sweep](https://github.com/moq-dev/moq/pull/11648), with remaining sweep findings tracked in [moq-dev/moq#12057](https://github.com/moq-dev/moq/issues/12057)).
- **Timing** accounted for 108 pairs (48, 60, 0, 0, 0). Quest dropped from 16 timing escapes to zero after [PR #1964](https://github.com/kixel-ai/quest/pull/1964). In `moq-dev/moq`, Rust closed host-wall leakage in [PR #11660](https://github.com/moq-dev/moq/pull/11660), while three JS test files still read ambient host clocks (for example [PR #12240](https://github.com/moq-dev/moq/pull/12240)); filed [JS preload clock guard](https://github.com/moq-dev/moq/issues/12606). In deployment, freed-loopback-port races (seven pairs across four fixes) were partially replaced by a Linux-only non-listening socket pattern that timed out on macOS (four pairs); a private follow-up issue guards both patterns in favor of the shared refusal helper. Another private deployment issue checks prerendered interactive buttons for hydration guards (three pairs across two fixes).
- **Platform and environment assumptions** accounted for 74 pairs (25, 27, 14, 8, 0). Quest had six Windows test-fixture pairs across three fixes (including [PR #2031](https://github.com/kixel-ai/quest/pull/2031), covered by [running the full nightly in the merge queue](/quest/m2/nightly-in-queue.md)) and two unsorted `readdirSync` directory-order pairs ([PR #2107](https://github.com/kixel-ai/quest/pull/2107); filed [unsorted `readdirSync` guard](https://github.com/kixel-ai/quest/issues/2249)). In host configuration, Python unit tests inheriting host environment variables and host files accounted for four pairs across two fixes; filed a private follow-up issue for a hermetic test environment helper.
- **Performance** accounted for 56 pairs (33, 16, 1, 6, 0), **other causes** for 37 (18, 15, 4, 0, 0), **workload selection** for 13 (10, 2, 1, 0, 0), and **growth or unbounded work** for eight (5, 3, 0, 0, 0). Of 152 races across classes, 27 needed runtime evidence.

**Prose sunset.** For a fixed seven-day observation carrying forward from December 5 09:27 UTC through December 12 11:59 UTC, 695 mature reviewed PRs had both a matched `tested` or final head with a posted round and a verified `rules_version` descendant of [PR #799](https://github.com/kixel-ai/quest/pull/799) (245 `moq-dev/moq`, 30 Deployment, 253 `kixel-ai/quest`, 166 Host configuration, 1 Historical Worker; Deployment had 592 `earlier` heads during its transition to queue landings). Combining attributed fixes within seven days from December 5–12 and December 12–19 yields **22 contract escapes (3.2%)**, **10 timing escapes (1.4%)**, and **20 platform escapes (2.9%)** across 85 total seven-day escapes (12.2%). Because the December 12 mature cohort (265 PRs) lacked `rules_version` exposure verification, this run establishes week 1 of 2 of verified-exposed comparable baseline. No prose deletion proposed yet. Next run (December 26), carry forward from December 12 11:59 UTC through December 19 11:59 UTC and compare week 2's verified-exposed rates directly against these baselines (contract 3.2%, timing 1.4%, platform 2.9%).

**Review coverage.** Match posted runs and rounds by repository and PR across all 2,075 baseline landings using `v_pr_review_coverage` (including the 15 December 12 transition PRs, all verified in ClickHouse on earlier heads). The last-head column requires a posted round on `reviewed_head` matching `tested` or `head`. Treat `earlier` (316 PRs) as unknown, not uncovered; `none` (68 PRs: 21, 26, 10, 11, 0) is uncovered. Another 29 PRs matched via carried or no-local-reviewer runs, and six had a review heading only in the PR body.

| Repository | Any posted round | Last head | Reviewer rounds | Fixed / refuted | PRs reaching round 4 |
| --- | ---: | ---: | ---: | ---: | ---: |
| moq-dev/moq | 802 | 623 | 3,874 | 848 / 581 | 45 |
| Deployment | 734 | 641 | 3,147 | 804 / 606 | 38 |
| kixel-ai/quest | 276 | 225 | 1,219 | 341 / 260 | 22 |
| Host configuration | 209 | 173 | 767 | 160 / 129 | 4 |
| Historical Worker | 0 | 0 | 0 | 0 / 0 | 0 |

- Posted rounds covered 2,021 of 2,075 landings (97.4%), and PRs reaching round 4+ fell from 282 to 109. Of 48 non-carried high-risk last-head passes, only one PR ([kixel-ai/quest#1889](https://github.com/kixel-ai/quest/pull/1889), missing level, `rules_version: 6e32bb2`) showed one seat.
- Of 668 escape pairs (531 unique culprits), 401 had a posted round on the culprit PR, 126 a pass on its tested or final head, and 12 an acceptance there. Scanning overlapping findings across all 668 escapes and verifying by hand found **18 exact same-defect warnings refuted on the culprit PR**; **15 of those 18 were dismissed by the tiebreaker** (including public examples [moq-dev/moq#11549](https://github.com/moq-dev/moq/pull/11549) and [kixel-ai/quest#2031](https://github.com/kixel-ai/quest/pull/2031), dismissed as CI-caught and test-only despite Windows not running on Linux CI). [PR #2151](https://github.com/kixel-ai/quest/pull/2151) replaced the tiebreaker with the adversarial advisor on December 17; Tiebreaker v3 audit already tracks calibration. Culprit check rollups were successful for 456 pairs, failed for 58, and absent for 154 (150 queue-closed culprits checked inside `quest-land` plus four GitHub merges without a rollup).
- Explicit discovery labels named checks on 377 pairs, people on 143, reviewers on 119, the queue on 21, canaries on five, and missing or other on three.
- Zero GitHub-merged PRs were missing from `v_pulls` (down from 83; [December 6–8 cutover reconciliation](https://github.com/kixel-ai/quest/pull/1954)). Live `v_landed` omitted 1,249 baseline queue-closed PRs because [PR #2188](https://github.com/kixel-ai/quest/pull/2188) (`0066_landed_commit.sql`) was not yet deployed on the live ClickHouse server during collection.

**Measured work.** Ten hosts supplied 62,055 agent gate records (`v_host_gate_runs`, December 12 08:37–December 19 11:58 UTC). Of those, 1,276 were `nix*` calls (including daemon builds) and 268 non-nix calls lacked CPU measurements. Of 60,511 measured non-nix calls, 21,953 used under five CPU-seconds (36.3%, up from 31.6%). They consumed 0.22% of measured CPU (33,612 of 15,405,055 CPU-seconds) and waited 398,277 agent-seconds for admission, median 0.021 seconds (down from 0.257 seconds). Selected command medians in CPU-seconds, lowest first, were `systemd-run` 0.003, `agent-browser` 0.003, `node` 0.209, `git push` 0.285, `bun test` 1.326, `quest check` 1.815 (1,041 calls, 976 under five CPU-seconds, 24,760 agent-seconds waiting), `cargo clippy` 8.387, `cargo test` 13.301, `cargo nextest` 19.999, `just check` 203.680, `just test` 317.753, and `just ci` 523.459. Direct gated `quest review` invocations fell from 33 to five. Shell-group records were zero after December 12 09:27 UTC because [PR #1824](https://github.com/kixel-ai/quest/pull/1824) retired shell-group recording on December 11. Keep measurement separate from gating policy.

**Typed turns and decisions.** Six of eight typing hosts exported messages with zero malformed log warnings; two hosts were unreachable over SSH (missing coverage). ClickHouse recorded 31,002 distinct sessions starting in the window across ten hosts, with 1,051 incomplete (down from 8,551). ClickHouse `decisions` recorded 5,800 rows with zero `picked` values (option labels are intentionally omitted from upload).

An exporter defect ([kixel-ai/quest#2248](https://github.com/kixel-ai/quest/issues/2248)) leaked 796 T3 `async-answer:` structured-question replies into `kind: "message"` (38.4% of 2,073 raw baseline candidates: 386, 171, 137, 102, 0 in table order; 571 from Antigravity and 225 from Claude), omitted 573 resolved Antigravity dialogs (1,463 answered questions across the five baseline repositories) from `kind: "answer"` and ClickHouse `decisions`, and left 65 deployment answers with raw deleted worktree paths. The table below reports non-`async-answer` human-turn candidates and native Claude/Codex answers before exclusions (with those 65 worktree paths normalized to their repository).

| Repository | Human-turn candidates | Retained | Possible stalls | Answers before exclusions |
| --- | ---: | ---: | ---: | ---: |
| moq-dev/moq | 213 | 141 | 7 | 203 |
| Deployment | 617 | 558 | 35 | 193 |
| kixel-ai/quest | 219 | 165 | 5 | 122 |
| Host configuration | 228 | 179 | 5 | 47 |
| Historical Worker | 0 | 0 | 0 | 0 |

After removing the 796 leaked `async-answer:` rows and setting aside 234 invocations, bare mode toggles, short acknowledgements, numeric picks, and pasted logs, 42 of 699 media turns and 10 of 344 tooling turns raised possible stalls, status checks, or low-concurrency nudges (previously seven of 589 and two of 480). Recurring user friction centered on coordinators stalling behind a slow merge queue instead of spawning unblocked quests (merge-queue wedges covered by [kixel-ai/quest#2238](https://github.com/kixel-ai/quest/issues/2238); filed [coordinator queue-wait dispatch](https://github.com/kixel-ai/quest/issues/2250)), model-routing and provider-capacity churn (throughput alerting covered by [kixel-ai/quest#2224](https://github.com/kixel-ai/quest/issues/2224) and model throughput health), host disk/memory/CPU saturation alerts (host CPU admission covered by [kixel-ai/quest#2124](https://github.com/kixel-ai/quest/issues/2124)), and manual login or anti-bot blockers.

| Agreement by last skill (Claude/Codex native) | Media | Tooling |
| --- | ---: | ---: |
| quest-back | 80 / 126 | 0 / 0 |
| quest-run | 85 / 100 | 15 / 18 |
| quest-afk | 34 / 59 | 17 / 28 |
| quest-finish | 45 / 58 | 13 / 15 |
| quest-yolo | 5 / 10 | 54 / 63 |
| quest-advice | 7 / 8 | 2 / 3 |
| quest-plan | 3 / 3 | 8 / 10 |
| quest-merge | 3 / 6 | 0 / 2 |
| quest-review | 1 / 2 | 1 / 1 |
| quest-iterate | 0 / 0 | 1 / 2 |
| quest-start | 0 / 2 | 0 / 0 |
| Other named skills | 9 / 10 | 19 / 22 |
| Unattributed | 0 / 1 | 4 / 5 |
| All | 272 / 385 | 134 / 169 |

- Excluding nine explanation requests and incomplete prompts (leaving 554 native answers with recommendations), agreement was 70.6% in media and 79.3% in tooling (previously 82.6% and 84.6%). Typed overrides numbered 74 and 17. The drop reflects [auto-merge](https://github.com/kixel-ai/quest/pull/1682) removing routine merge approvals: merge prompts fell from 926 to 97 (agreement 48/56 in media and 37/41 in tooling), leaving harder judgment calls—especially `quest-back` in media (63.5%, 37 typed overrides) and `quest-afk` (34/59 and 17/28). Keep-or-drop prompts had 13/17 and 6/8.
- Review prompts offering both a fix and acceptance fell from 231 to 13 (five fix and one acceptance in media; six fix and one acceptance in tooling). Separately, T3's omitted Antigravity structured-question dialogs recorded 718/1,076 (66.7%) picking a recommended option in media and 177/387 (45.7%) in tooling; re-evaluate full cross-harness agreement once [kixel-ai/quest#2248](https://github.com/kixel-ai/quest/issues/2248) lands.

## Role

- advice

## Scheduled

- 2026-12-26

## Related

- [Routing evidence archive](https://github.com/kixel-ai/quest/blob/00ccce59737cbe982152be3e9d2916aebf9520eb/quest/m1/routing-evidence/README.md#L330-L334) - escape baseline and runtime split
- [Model check](/quest/m1/model-check.md) - model and effort tallies
