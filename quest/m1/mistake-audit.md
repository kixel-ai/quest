# [L] Mistake audit

## Goal

Every week, group recurring agent mistakes in the quest repositories by the behavior that caused them. Use the forge records and the maintainer's typed messages. Add a follow-up quest proposing a fix for each recurring problem this repository owns, in the audit PR, and file an issue in the owning repository for the rest. This audit recurs indefinitely.

## Plan

**Maintainer decisions.**

- November 9: run weekly, using the forge and typed messages from `quest messages`. Keep verification guidance and the audit. Measure decision prompts before proposing any change.
- November 11 and December 1: route a runtime escape to the owner of the gate that could exercise it. File recurring classes as issues for import.
- December 7 (superseding the filing destination above): add recurring classes this repository owns as follow-up quests in the audit PR. [Decision](https://github.com/kixel-ai/quest/pull/1668) [Routing evidence archive](https://github.com/kixel-ai/quest/blob/00ccce59737cbe982152be3e9d2916aebf9520eb/quest/m1/routing-evidence/README.md#L12-L16)
- November 22: the choice to gate a workload stays with the agent under the workspace rule. Keep measurement separate from policy.
- November 23: preserve the fix's attribution line as the escape record. Drop eval cases and baselines for replaying reviews. [Decision](https://github.com/kixel-ai/quest/pull/850#issuecomment-7118749036)
- December 9 (`/quest-plan`): enforce a **2-week evidence-backed prose-sunset rule** — flag any behavioral prose rule (`CONTEXT.md`, `REVIEW.md`, `AGENTS.md`) whose target escape rate (target escapes per mature reviewed PR across comparable exposed cohorts, treating immature or incomplete cohorts as inconclusive) shows no decline across two consecutive weekly runs (for example, checking the contract-change [review instruction](https://github.com/kixel-ai/quest/pull/799) once mature cohorts exist), and propose deleting the ineffective prose and replacing it with a mechanical check (lint, type, AST rule, contract fixture, or property/sim test) as a `## Waiting` follow-up quest for rules this repository owns, or a cross-repo issue for rules owned elsewhere, instead of stacking stronger wording. (Rejected: hard moratorium auto-deleting prose without `## Waiting`; soft check-first note with no 2-week sunset bar.)

**Run guidance.** These are the implementer's choices to revisit. Start the next window immediately after **2026-12-03 00:08 UTC**, the last instant included in the December 2 run. Count a fix in the week it merged. Record the new UTC cutoff before collecting data.

- Keep a row per repository where the fix merged or the message was recorded. The Worker moved into kixel-ai/quest during this window. A move alone does not establish that the importing PR introduced a defect. For cross-window comparisons, use the two media repositories as one group and the three tooling repositories (Quest, host configuration and the historical Worker) as the other. This keeps Worker work in the same group across its move. The older three-baseline/two-factory split is shown below only to explain the original read.
- Pass the **local calendar date containing the prior UTC cutoff** to each date-only command. For the next run that is December 2 in Pacific time. Then filter to the precise UTC interval, excluding the start and including the end.
- Prefer `quest query` against ClickHouse where it covers the window (sessions, review runs, breakages, decisions), falling back to `quest usage --since <local-date> --json` locally and over `--ssh` where ClickHouse lacks host-local data. Inventory typing hosts with `every-host --list`. Run `quest messages --all --since <local-date> --json` locally and `ssh <host> quest messages --all --since <local-date> --json` on each remote typing host. Each command reads messages only on the host that runs it. For each input (usage, message exports, review records and measurements), record what was readable. Label each aggregate with its coverage when an input is missing or unreadable. Report unavailable reviews and measurements as unknown. Use the factory's deterministic measurements where available.
- Enumerate the `## Caused by` bullets in **every** fix with a GitHub merge timestamp in the window. Deduplicate by fix and named culprit, including the repository of each. `fixedBy` misses old culprits and incident rollups can collapse several links. Batch the PR metadata, checks and file lists. Keep pair bundles in ignored local storage, divide them into batches, and inspect the two merge diffs and the attribution line. Exclude planned follow-ups, inherited behavior, intentional policy changes and findings fixed before the culprit landed. Retain only the fix's attribution line as the escape record. No eval cases or model/effort tallies.
- Distinguish an error visible in the diff, one a reviewer plausibly could have caught, and one that needed a runtime, platform or skipped lane. Tag races separately. Check whether a passing head had a finding or decision on the *same* defect. Route runtime fixes to the owner of the gate that could exercise them.
- Rank gated command classes from least CPU to most and unshared shell groups from most CPU to least. Read the command class before judging the placement. Keep daemon builds, shared CPU and unmeasured groups separate. What to gate remains the agent's call under the workspace rule.
- Read whole human turns. Set aside invocations, relays, logs, accepted suggestions and harness commands. Count a class only when the behavior recurs across PRs or messages. For decision answers compare the full picked and recommended sets by skill. Propose removing a question only where the answer is nearly always the recommendation.
- Find the owning design, check, test or rule and measure recurrence after it landed. Prefer removing the failure mode, then a check naming the remedy, then a test. Reserve prose for judgment calls. Whenever a prose rule's target escape rate (target escapes per mature reviewed PR across comparable exposed cohorts; treat immature or incomplete cohorts as inconclusive) shows no decline across two weekly runs, propose deleting the prose and replacing it with a mechanical check as a `## Waiting` follow-up quest for rules this repository owns, or a cross-repo issue for rules owned elsewhere, rather than adding stronger prose. Record each tracked rule's target class, cohort, escape count and mature reviewed-PR denominator over the same observation window so the next run compares rates, not shares of discovered escapes. Search quests, open issues, and PRs before adding follow-ups, reuse one or an active fix that covers the class, and link safe references in the PR. The run itself edits no skill or policy.
- Publish public references and anonymous aggregates only. Keep typed messages, private names and paths, host identifiers, private issue and PR references, and deployment details local. Keep the recurring file in the lowest milestone from m1 onward that has another open quest. Schedule it one week after the local run date.

**December 2 baseline.** The window began after November 25 at 12:30 UTC and ended December 3 at 00:08 UTC. GitHub supplied the records for 1,489 merges. The 446 distinct attribution pairs yielded 416 escapes and 30 exclusions. Counts are per pair, so one fix can contribute more than once. Catchability and class assignments are judgments from the attribution lines and merge diffs.

| Fix repository | Merges | Pairs | Escapes | Visible in diff | Plausible | Runtime | Races (runtime) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| moq-dev/moq | 510 | 199 | 189 | 37 | 123 | 29 | 43 (3) |
| Deployment | 328 | 102 | 96 | 63 | 26 | 7 | 26 (3) |
| kixel-ai/quest | 295 | 71 | 62 | 39 | 13 | 10 | 12 (3) |
| Host configuration | 209 | 43 | 39 | 18 | 10 | 11 | 7 (4) |
| Historical Worker | 147 | 31 | 30 | 22 | 5 | 3 | 4 (2) |

**Comparable groups after the Worker move.** The two media repositories had 285 escapes from 301 pairs across 838 merges. The three tooling repositories had 131 from 145 across 651 merges. Last week those same groups had 203/222 and 18/21 escapes/pairs.

**Check first next run.**

- **Contract changes.** Stale dependents accounted for 102 of 416 escapes (49, 23, 14, 8 and 8 in table order), versus 51 of 221 previously. Among moq-dev/moq escapes discovered this week whose culprit landed after the November 22 review instruction, 39/107 were contracts. Last week's then-immature cohort was 2/11, and its preceding cohort was 37/108. A decline has yet to appear. Measure scheduled consumers and pin-update fixtures after their checks land. [Review instruction](https://github.com/kixel-ai/quest/pull/799) · [Scheduled consumers](https://github.com/moq-dev/moq/issues/10398)
- **Timing and races.** Scheduling-dependent tests accounted for 10 moq-dev/moq escapes, down from 15, and 10 in deployment. The test guidance predates both windows. Across the five repositories 92 escapes involved a race, versus 39 previously. Fifteen of this week's races needed runtime evidence. Keep the visibility judgment separate from how the failure was actually discovered. Check the new clock follow-ups and the existing fixture synchronization issue. [Simulated clock](https://github.com/moq-dev/moq/issues/10397) · [Quest fixture](https://github.com/kixel-ai/quest/issues/1290)
- **Runtime coverage.** Eleven moq-dev/moq escapes involved platform assumptions. This window includes hardware and toolchains, a broader class than last week's two OS-lane escapes. Six pairs involved suite workload selection. In two cases Miri selected ordinary or exhaustive tests until its scheduled lane timed out. Recheck membership when the selection issue lands. [Miri selection](https://github.com/moq-dev/moq/issues/10399)
- **Bounds and acquisition of state.** moq-dev/moq had 48 range or state-accounting escapes, 27 missed transitions or wakes, eight hot-path performance escapes and two cases of unbounded growth. In the historical Worker, four growth escapes included an unpaginated page outside the earlier page-specific guard. Its three same-deploy method changes preceded the cross-version guard. No manual revision increment or migration renumber was found in the checked history after the marker rule. Recheck bounded page reads in the replacement UI. [State and wake ownership](https://github.com/moq-dev/moq/issues/10337) · [Growth](https://github.com/moq-dev/moq/issues/10330) · [Visibility pages](https://github.com/kixel-ai/quest/issues/1293)
- **Known signals.** Four culprit–fix pairs documented the later defect before landing. Track the disposition where the fix identifies the original finding. [Finding attribution](https://github.com/kixel-ai/quest/issues/1299) Eighty-six escape pairs had a failed last-check rollup on the culprit, which alone says nothing about whether the check identified this defect. The attributed discovery channel was a check for 145 pairs, a reviewer for 114, a person for 109, the queue for 15 and a canary for five. Two cited an audit or incident and 26 had no identified channel. [Public example](https://github.com/moq-dev/moq/pull/9878)
- **Gating.** One measurement host supplied command CPU. Of 6,036 measured gates, 1,659 used under five CPU-seconds (27.5%, previously 27.1%). They used 0.20% of measured gate CPU and queued 107,565 agent-seconds, median 3.4 seconds. These cutoffs preserve the historical comparison. Command medians were 0.009 CPU-seconds for seven service-start calls and 0.172 for 236 direct Bun test calls. The 45 daemon builds are a separate class because the gate cannot measure the builder. Direct review appeared in 37 measured gates, up from 10. [Review invocation](https://github.com/kixel-ai/quest/issues/1294)
- **Ungated work.** There were 32,999 shell groups, 15,199 with unknown CPU and 603 marked shared (the flags overlap). The 17,213 unshared measured groups used 14.24 CPU-hours. Of those, 71 groups over 60 CPU-seconds used 9.32 hours, versus 7.5 hours last week. The largest group by repeated command signature used 11,726 CPU-seconds across four calls. Its visible names were directory and text-processing commands. The record cannot identify what produced that CPU. Do not reassign a group's CPU to one command in it.
- **Review coverage.** The table below uses the 1,489 merged PRs (posted-only records are now readable via ClickHouse after [kixel-ai/quest#1084](https://github.com/kixel-ai/quest/pull/1084), so the next run can check full review coverage directly). Six bodies had an unreadable review. A high-risk head in moq-dev/moq showed one seat on November 26. The later review ladder gives some high-risk sizes a single seat by design. The Worker has a risk file. Deployment and host configuration do not, and Quest changed its no-file default during the window. Check seat requirements against the policy at the time. [Reader](https://github.com/kixel-ai/quest/pull/1084) · [Review levels](https://github.com/kixel-ai/quest/pull/999) · [Risk defaults](https://github.com/kixel-ai/quest/pull/936)

| Fix repository | Handed back before merge | Readable reviewer rounds | Findings fixed / refuted | PRs with a fourth round | Low / medium / high / unknown risk |
| --- | ---: | ---: | ---: | ---: | --- |
| moq-dev/moq | 151 | 564 | 338 / 81 | 40 | 62 / 77 / 31 / 340 |
| Deployment | 133 | 116 | 70 / 17 | 8 | 4 / 44 / 0 / 280 |
| kixel-ai/quest | 124 | 208 | 127 / 41 | 11 | 9 / 27 / 20 / 239 |
| Host configuration | 77 | 171 | 74 / 25 | 9 | 8 / 62 / 2 / 137 |
| Historical Worker | 60 | 429 | 284 / 71 | 33 | 11 / 43 / 26 / 67 |

The six typing hosts produced 778 in-scope appearances of the actual `next decide` instruction. The audit identified at least 688 distinct stops (639 by reviewed head, 49 by reviewer session and round). Another 72 appearances lacked an identifier. Local review state independently identified 106 eligible heads without a matched output line. Later records showed all findings fixed for 237 stops, open findings for 130, at least one refutation with none open for 83 and acceptance for 28. Nine had partial records and 201 had no match. Of 149 separately matched explicit choices, 101 chose fixes (68%), 39 acceptance, two advice, one dropping the change and six another answer. Keep the explicit `next decide` stop. Compare the observed choices before proposing a change. A later fix alone cannot establish what the maintainer picked.

**Typed messages and decisions.** All six typing hosts supplied messages. The usage report attributed 4,978 distinct sessions across three hosts. A fourth session exporter rejected a context record. Its typed messages were still readable. Raw input and lookup keys stay local. The following table excludes 13 requests for explanation from the decision denominators.

| Measure | Three baseline repositories | Two factory repositories |
| --- | ---: | ---: |
| Human-turn candidates / set aside / retained | 835 / 187 / 648 | 272 / 79 / 193 |
| Explicit stalls | 8 (1.2 per 100) | 2 (1.0 per 100) |
| Recommended answer picked | 2,044 / 2,426 | 689 / 791 |
| Merge picks | 564 / 581 | 241 / 243 |
| Keep-or-drop decisions | 158 / 171 | 72 / 83 |
| Other decisions | 1,322 / 1,674 | 376 / 465 |
| Typed overrides | 217 | 53 |

For next week’s comparable two-media/three-tooling groups, media had 5 explicit stalls in 507 retained turns (645 candidates) and 1,449/1,751 decisions agreed. Tooling had 5 in 334 (462 candidates) and 1,284/1,466 agreed.

The skill counts below use the comparable groups. Each cell gives agreements divided by decisions.

| Skill | Two media repositories | Three tooling repositories |
| --- | ---: | ---: |
| quest-run | 492 / 569 | 583 / 674 |
| quest-afk | 464 / 568 | 223 / 239 |
| quest-plan | 159 / 213 | 253 / 294 |
| quest-advice | 113 / 124 | 41 / 41 |
| quest-review | 107 / 133 | 43 / 50 |
| quest-merge | 40 / 46 | 36 / 41 |
| quest-import | 31 / 44 | 12 / 14 |
| quest-finish | 26 / 31 | 18 / 24 |
| quest-iterate | 2 / 2 | 13 / 15 |
| quest-start | 0 / 0 | 1 / 1 |
| Other named skills | 5 / 6 | 24 / 26 |
| Unattributed | 10 / 15 | 37 / 47 |

- Decision agreement was 84% in the original baseline and 87% in the factory. Last week recorded 76% and 81% under a different treatment of explanations and selected options. Use this week as the comparison point for the revised measure. Nineteen of 824 merge picks differed from the recommendation. Keep explicit authorization. Sixty-six skill labels required local normalization before grouping. [Parser follow-up](https://github.com/kixel-ai/quest/issues/1291)
- Stalls were counted conservatively. Last week recorded 3.3 per 100 baseline turns and 6.2 in the factory. Four foreground-wait reports preceded the later explicit rule. Three reports across two sessions about previously handled issues returning to the inbox preceded the import fix. Recheck a full week after both fixes. [Wait rule](https://github.com/kixel-ai/quest/pull/1110) · [Import fix](https://github.com/kixel-ai/quest/pull/1280)
- Eight baseline turns rejected UI or copy choices. Two questioned milestone scope without establishing whether the agent started a new quest or advanced an existing PR. Four reports of unexpected results did not establish a claim of prior verification. Preserve those distinctions in the next read. Twelve baseline turns mentioned forge quota or its workaround. Some were anticipatory or repeated and cannot measure outages. There were 47 invocations beginning with quest-run, 61 AFK-mode requests and zero quest-complete invocations. [Quota sampling](https://github.com/kixel-ai/quest/pull/1052)

## Role

- advice

## Related

- [Routing evidence archive](https://github.com/kixel-ai/quest/blob/00ccce59737cbe982152be3e9d2916aebf9520eb/quest/m1/routing-evidence/README.md#L330-L334) - escape baseline and runtime split
- [Model check](/quest/m1/model-check.md) - model and effort tallies
