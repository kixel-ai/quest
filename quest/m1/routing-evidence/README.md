# [L] Routing evidence

## Goal

`quest usage` counts each PR's full cost and every finding caught before
merge, by writer, reviewer, model, and effort. Controlled experiments then
measure what each writer and reviewer effort buys, so routing is retuned
from evidence rather than benchmarks alone. This epic's own work is the
experiments' readout: a recommendation for each table cell they cover, put
to the maintainer as a decision, and the end of the writer A/B.

Non-goal: catching runtime escapes, such as nightly-only lanes, platform
builds, and races, in each repository's gate. Each repository's quest tree
owns that work. [The mistake audit](/quest/m1/mistake-audit.md) files it
there.

The CLI's evidence and experiment design live here. The [routing view](/quest/m0/insight/routing-view.md) owns the operator charts and uses the same cohorts and measurement rules.

## Plan

Amended 2026-12-01 (maintainer, `/quest-plan`, see [visibility epic](/quest/m0/visibility/README.md)): inbox-prompt readouts were cut along with the web inbox; once the [routing view](/quest/m0/insight/routing-view.md) and `quest query` ClickHouse views are live, readouts run directly against ClickHouse. Until then, run as below.

Decided 2026-11-11 (user, /quest-plan, from an audit of PRs merged
2026-11-01 to 11-11 in moq-dev/moq, a private deployment repository and kixel-ai/quest):

- Scope?
  - ✅ Records, experiments, and runtime escapes, the last in the
    repositories that own them plus the mistake audit
  - Rejected: records and experiments only; routing changes only
- Review table? ✅ Restore the efforts in place before 2026-11-05 and raise
  XS: Sol medium, medium, high, xhigh, xhigh for XS to XL, A/B tested by
  `quest review`'s shadow reviewer, the size's pick one effort lower.
  Rejected: raising only XS and M; no change until measured.
- Experiments? ✅ Shadow reviews and a writer A/B (rejected: shadow reviews
  only; none).
- Records?
  - ✅ Cumulative review tallies and online reviewers in usage
  - ✅ Attribution through token-max,
    kept after the maintainer first left it out, because the writer A/B
    compares cost and `quest usage` crashes on this host
  - Rejected: a PR-body hook that validates `## Models` and `## Caused by`
- Milestone? ✅ m0 (rejected: m1).

Readout, the agent's choices for the implementer to revisit:

- Start one week after both experiments are live. From `quest usage --json`,
  compute each arm's variance and the number of PRs each arm needs to
  detect a difference worth acting on. If the arms have not reached it,
  rewrite the `Scheduled` date below for the date they will, and stop. XL
  quests are rare, so report how many each XL arm got rather than wait for
  a detectable difference there (user, 2026-11-13).
- Decide the writer arms on first-round findings, the difference worth
  acting on 0.25 per PR, and report cost beside them (2026-11-22 readout).
  Per-PR cost is too heavy-tailed to separate the arms: its log has a
  standard deviation of about 1.5, so a 25% difference in geometric mean
  needs about 380 merged PRs per arm at XS and 780 at S and M, months away.
  Leave out a PR whose first `Implementer:` line names an arm but not that
  arm's model, mostly quests resized after the arm was drawn; 13 did by
  11-21.
- `quest usage`'s `arms` rollup counts each sized PR whose every
  `Implementer:` line names the same arm, cohort, and writer, under its first line's writer,
  with every session's spend on it. Escapes are too rare to separate the
  arms (about 2% of PRs): report them alongside, not as the measure.
- For each writer arm, compare first-round findings from the fixed efforts in
  `packages/cli/src/models.ts`, review rounds, hand-backs, later `## Caused by` culprits, and cost
  per merged PR. For each shadow pair, compare findings the routed reviewer
  raised that the shadow missed, and the reverse, along with fixed and
  refuted findings and cost per PR. A shadow finding that matches a routed
  finding on the same file, within a few lines, counts as found by both;
  check a sample of matches by hand before trusting the rule. The PR body's
  `## Review` record keeps only tallies and the latest findings, so read
  each finding's location from the branch's saved rounds under the clones'
  `.git/quest/review/`. Recommend each table change to the
  maintainer with its tally. The legacy writer A/B stopped drawing when the
  advisor trial began, so read only its frozen sample, the `arms` rows whose
  `cohort` is `null`. The advisor trial (`advisor-2026-11`) ended on
  2026-11-29 (maintainer): across 169 PRs in `moq`, `moq.pro`, `quest`, `rind`,
  `kixel.quest`, and `swole` (pricing unpriced advisor tokens at list price,
  excluding coordinating sessions), XS ($1.40 vs $0.59/PR, 0.86 vs 0.70 review
  sessions) and L ($37.50 vs $27.41/PR, 1.50 vs 1.25 review sessions) were
  strictly worse with advisors, M raised hand-backs from 53% to 76% and cut
  merges from 78% to 65% ($8.65 vs $12.09), S saved only $0.55/PR ($3.24 vs
  $3.79, 0.88 vs 0.80 review sessions), and `--advisor` is unsupported by T3
  `delegate_task` and Claude native subagents. The next cohort splits M
  between Opus high and medium for the [M writer readout](/quest/m1/m-writer-effort-readout.md). The shadow reviewer
  stopped running on 2026-11-25 (maintainer, rejecting keeping L's shadow
  until its 116 first rounds), so read the shadow pairs gathered before
  then, and compare reviewer models and efforts from `quest usage`'s
  reviewer rows: findings by severity, fixed against refuted, and later
  `## Caused by` escapes. Recommend moving a model's effort up or down
  with its tally.
- Carry the tallies into [the model check](/quest/m1/model-check.md)'s
  baseline.
- Chart the arms' cost against quality as
  [the model check](/quest/m1/model-check.md)'s chart procedure describes,
  one point per arm, and link the charts with the recommendations. Its
  `quest usage --json` rows give each arm's cost per merged PR and
  first-round findings, and each shadow pair's cost and findings per PR.
  Only tallies begun after
  [kixel-ai/quest#721](https://github.com/kixel-ai/quest/pull/721) merged
  record a first round, so count first rounds only over those.

Readout of 2026-11-22, from `quest usage --since 2026-11-14 --json` over
moq-dev/moq, a private deployment repository, and kixel-ai/quest, with this host's, the CI
host's, and the a development laptop host's sessions (the laptop was offline), and the
three hosts' saved review rounds:

- Shadow reviewer, Sol each time: first-round findings per PR on the PRs
  both seats reviewed, then findings matched by location on the first
  head both reviewed (same file, within 10 lines; 15 of 15 sampled matches
  were the same defect, and the counts barely move from an exact line to
  anywhere in the file). The routed seat's cost per PR covers all its
  rounds, the shadow's only the rounds it reran. The PR records and the
  saved rounds cover slightly different PRs.

  | Size | Routed / shadow | PRs | First-round findings | Routed only / both / shadow only | Cost per PR |
  |---|---|---|---|---|---|
  | XS | medium / low | 73 | 6 / 1 | 3 / 0 / 0 | $0.33 / $0.11 |
  | S | medium / low | 119 | 31 / 16 | 23 / 10 / 4 | $0.35 / $0.14 |
  | M | high / medium | 82 | 61 / 30 | 39 / 18 / 10 | $0.70 / $0.24 |
  | L | xhigh / high | 25 | 41 / 31 | 19 / 23 / 12 | $1.47 / $0.65 |
  | XL | xhigh / high | 1 | 3 / 2 | 1 / 2 / 0 | $2.22 / $1.06 |

  Each paired measure needs 9 PRs at XS, 23 at S, 65 at M, and 116 at L to
  detect 0.25 first-round findings per PR, so XS, S, and M have their
  answer and L is about 2026-12-20 away. The shadow found more of what the
  routed seat missed at L (0.46 per PR) than at M (0.11) or S (0.03), and
  on high-tier PRs more than medium. The shadow cost about $52 over the
  week. Both seats' findings were mostly fixed: refuted 9 of 103 routed and
  5 of 36 shadow at M, 5 of 78 and 2 of 47 at L.
- Decided 2026-11-22 (maintainer, `/quest-run`,
  [kixel-ai/quest#801](https://github.com/kixel-ai/quest/pull/801#issuecomment-7073966129)):
  - Review table? ✅ Keep every cell, Sol medium, medium, high, xhigh,
    xhigh for XS to XL (rejected: lower XS to low).
  - Shadow reviewer? ✅ Retarget it: none at XS, one effort above the
    routed pick at S and M, to measure whether raising them pays, and one
    below at L until L reaches its sample (rejected: unchanged until
    12-20, then end it; end it now; a permanent second reviewer at L and
    XL, left to the risk tiers, whose high tier seats a second reviewer
    since [kixel-ai/quest#802](https://github.com/kixel-ai/quest/pull/802)). XL
    keeps its step down with L. Compare the step up's pairs as the step
    down's were, counting only rounds after the retarget merged.
    Superseded 2026-11-23 (maintainer): reviewer rungs replace the shadow.
- Writer A/B, PRs per arm, first-round findings over the PRs counted in
  parentheses, cost as the median merged PR with any attributed spend (5
  to 27% of each arm's merged PRs had none):

  | Size | Arm | PRs | First-round findings per PR | Rounds | Handed back | Caused by | Median cost |
  |---|---|---|---|---|---|---|---|
  | XS | A, Sonnet high | 26 | 0.05 (22) | 1.26 | 5 | 0 | $0.22 |
  | XS | B, Opus medium | 19 | 0.18 (17) | 1.65 | 2 | 0 | $0.41 |
  | S | A, Opus medium | 67 | 0.28 (54) | 2.25 | 7 | 3 | $0.53 |
  | S | B, Sonnet high | 59 | 0.38 (52) | 2.42 | 4 | 5 | $0.59 |
  | M | A, Opus medium | 65 | 0.77 (57) | 4.04 | 19 | 5 | $1.23 |
  | M | B, Opus high | 51 | 0.54 (46) | 2.76 | 15 | 4 | $4.10 |
  | XL | A, Opus xhigh | 1 | 3 | 4 | 1 | 0 | $2.85 |
  | XL | B, Fable medium | 2 | 2.5 | 6 | 2 | 1 | $20.66 |

  Detecting 0.25 first-round findings per PR needs 26 PRs per arm at XS,
  115 at S, and 292 at M. At the week's rate XS reaches it about 11-26, S
  about 12-01, and M about 2027-01-03, so the 12-01 readout decides XS and
  S and asks the maintainer whether M runs to January. Since
  [kixel-ai/quest#819](https://github.com/kixel-ai/quest/pull/819), Sol never
  reviews Fable's work, so L's arm B is reviewed by Opus high while arm A
  keeps Sol xhigh: compare L's reviewer-derived measures, such as
  first-round findings and rounds, within one reviewer, or leave them out
  of L's readout.
- Decided 2026-11-22 (maintainer, `/quest-plan`, from an audit of the
  1,082 PRs merged 11-14 to 11-22 in the three repositories, every cell
  charted by size, tier, writer, and arm), superseding the M question
  above:
  - Goal? ✅ Every writer and reviewer choice, Fable included, is set from
    measured quality per dollar, with reviewer and risk-tier spend in scope
    too (rejected: Fable only; without the reviewer seats).
  - Where? ✅ Table changes land in `packages/cli/src/models.ts` now, since agents
    route through it until kixel.quest's
    runner CLI tools
    port it; record fixes are planned in kixel.quest, where records and
    eval move under its 2026-11-21 decision (rejected: all here, building
    what the port strips; all in kixel.quest, waiting weeks for the port).
  - M ends its arm on Opus high, L gains a Fable arm, and XL writes on
    Fable, as [kixel-ai/quest#829](https://github.com/kixel-ai/quest/pull/829)
    routes them.
  - Astra picks for XL:
    [kixel-ai/quest#831](https://github.com/kixel-ai/quest/pull/831). Its
    Fable seat beside the L pick was dropped on 2026-11-23.
  - Lineup of 2026-11-25 (maintainer): Opus writes S through XL and Fable
    writes nothing, so L's Fable arm ended; each size reviews on Sol, with
    Opus beside it on a high head and in its place on a medium one when
    Sol cannot run;
    no writer or reviewer list names Fable, Astra, or Neon. On 2026-11-24, Fable xhigh as a
    second reviewer took $976 of $1,430 of review spend, at $82 a PR
    against Sol xhigh's $8, for 23 high findings against 44.
  - Amended 2026-11-26 (maintainer, `/quest-plan`): the routine advisor A/B
    ([kixel-ai/quest#934](https://github.com/kixel-ai/quest/pull/934))
    starts a separate advisor-trial cohort across `XS`–`XL` testing Claude's
    built-in `--advisor` tool (`XS`/`S`/`M` against `sonnet(high) + advisor opus`;
    `L` against `opus(high) + advisor fable`; `XL` against `opus(xhigh) + advisor fable`),
    recording an explicit cohort identifier on both `arm A` and `arm B` and
    keying rollups and readouts by `(cohort, size, arm)` so neither legacy `S`
    arm B (`sonnet(high)`) nor legacy `XS`/`S` arm-A controls mix with the new
    trial (whose readout schedule stays separate from the legacy `2026-12-01`
    cohort below).
    `quest advise` tracks read-only frontier advisor escalations separately
    under `role: "advising"`.
  - Amended 2026-11-29 (maintainer): ended the `advisor-2026-11` writer trial
    and deleted `quest agent --advisor` after checking the 6-repo stats above,
    keeping `WRITERS` unchanged and preferring T3 `delegate_task` for
    background worktree workers.
  - Cost metric? ✅ Mean spend per merged PR, every session's, plus the
    spend of later PRs that name it under `## Caused by`, with a bootstrap
    95% interval, the median reported beside it (rejected: the median
    alone). At M the median ranked Opus medium cheaper ($1.55 against
    $5.41) while the mean ranked it dearer ($8.45 against $7.00, plus $1.89
    against $0.15 of fixes), since medium's long tail of rounds is the
    rework these experiments measure. Use it from the 12-01 readout on.
  - Pullfrog? ✅ Replace it with an inline seat once one matches it per
    dollar (rejected: replace it now; keep it as a permanent seat). It
    runs Opus 5.5 at the effort its router picks per PR on the
    maintainer's Claude login, and each run's log prints its model,
    effort, and a token and cost table. Behind local review it still
    found something on 147 of 272 high-tier and 148 of 549 medium-tier
    merged PRs, 93% of its findings accepted, most likely for its model
    differing from the mostly-Sol pick. Now that a high head seats Sol and Opus, compare what Pullfrog still
    finds behind it per dollar, and recommend retiring it once
    the Sol and Opus seats match it, with its tally. The gate retired first: on 2026-11-24
    its review quota ran out, and the maintainer removed the `Pullfrog
    approval` ruleset in
    the earlier change, so only a maintainer's local `quest review` record
    gates a merge. Where it still runs, its findings are suggestions like
    any online reviewer's, and this comparison decides whether it keeps
    running.
  - Replay bench? ✅ Not yet (rejected: build it in kixel.quest now). It
    would rerun merged L and XL quests from their base with each writer,
    paired, deciding in days for about $6k a comparison what a live arm
    needs about 100 PRs an arm for.
  - XL? ✅ No splitting rule: the maintainer judged XL quests harder, not
    bigger (rejected: split XL at plan time; measure XL against split
    work first). Tally XL under Opus xhigh against this audit's baseline: 11
    merged, 82% later culprits, 7.5 rounds. That baseline is not all Opus:
    the maintainer has implemented and reviewed XL quests by hand with
    Fable, and those sessions' `Implementer:` lines may say Opus or
    `unknown`, so read each XL PR's sessions for its model before crediting
    either. The baseline's rounds were reviewed by Sol xhigh, as XL's are
    again.

Agent audit of 2026-11-28, from `quest usage --since 2026-11-01 --json`
over moq-dev/moq, a private deployment repository, kixel-ai/quest, the Worker,
host configuration, the host service, kixel-ai/token-max, and
moq-dev/hang.live, with the sessions of every maintainer host but the laptop,
whose token-max refused the SSH audit. 5,038 non-bot PRs merged
2026-11-01 to 11-28. An escape is a later PR naming it under `## Caused by`,
opened within 7 days of its merge, counted over PRs merged 11-09 to 11-21:
detection lag was a median 6 days and a 75th percentile of 25, and the
convention began 11-04 to 11-08. The writer is the first `Implementer:`
line's model, with its effort read from the PR's writing sessions when the
line says `unknown`. Observational: Codex stopped writing 11-23, Sol 6.2
replaced 6.1 11-24, and the review prompt changed 11-25.

- Escapes by size and tier (PRs; mean review rounds):

  | Size | low | medium | high |
  |---|---|---|---|
  | XS | 0/15 (1.3) | 0/116 (1.5) | 0/23 (1.9) |
  | S | 0/22 (1.5) | 12/203, 6% (2.2) | 7/73, 10% (3.0) |
  | M | 0/8 (1.6) | 17/143, 12% (3.6) | 16/84, 19% (4.8) |
  | L | 0/1 | 11/38, 29% (5.5) | 12/41, 29% (6.4) |
  | XL | none | 4/5 (7.5) | 3/3 (7.5) |

  By size alone: XS 0%, S 4%, M 9%, L 22%, XL 11 of 19. Tier adds no
  signal once size is known (likelihood ratio 10.4 on 9 degrees of freedom,
  p about 0.3), against 89 on 4 for size alone.
- Escapes by review rounds: 1 round 2%, 2 5%, 3 11%, 4 6%, 5 26%, 6 or
  more 36%. PRs with 5 or more rounds were 18% of reviewed PRs and held 57%
  of reviewed escapes, almost all before #882's `next decide` stop.
- Writers within size (escapes; median writing cost per merged PR with
  attributed sessions): S Sonnet high 6/53 ($1.35), Opus low 5/123 ($1.11),
  Opus medium 6/120 ($2.69), Opus high 2/76 ($5.72); M Opus medium 25/221
  ($5.83), Opus high 12/118 ($8.93); L Opus high 26/99 ($16.47).
- Local reviewer seats, first-round findings per PR and cost per PR. Sol
  6.2 against 6.1 at one effort: S medium 1.51 against 0.26 ($0.93 against
  $0.30), M high 2.56 against 0.89 ($1.41 against $0.82), L xhigh 3.77
  against 2.05 ($2.84 against $1.61), with refuted findings 15-18% against
  6-10%; the 11-24 and 11-25 prompt changes share the credit. Second seats:
  Opus high 2.2 at M for $4.03 and 3.7 at L for $5.19, a quarter refuted;
  Sonnet medium 6.0-6.5 at S and M for under $0.45, half or more refuted;
  Fable xhigh 10-11 at S and M for $14-18.
- Mean cost per merged PR since 11-09, writing, review, other roles, and
  later fixes: XS $7.85, $0.53, $1.62, $0.02; S $6.91, $0.84, $0.48, $0.84;
  M $11.32, $1.60, $0.76, $1.15; L $25.40, $2.83, $2.18, $4.22; XL (11 PRs)
  $48.47, $1.81, $0.16, $36.04. Median writing cost XS $0.95, S $2.10, M
  $6.65, L $15.77, XL $31.64.
- Coverage of merged non-bot PRs since 11-01: size 68%, tier 43%, review
  tally 46%, writer effort known 27%, any session cost 43%. About $12.6k of
  about $67k of host spend traced to a PR. On the busiest agent host, sessions
  with deleted checkouts and a recorded branch accounted for 86% of Claude
  spend, with no resolved repository.
- Decided 2026-11-28 (maintainer, `/quest-plan` of the audit's follow-ups):
  - Risk tier? ✅ Keep it, and let the
    [second-seat ablation](/quest/m1/second-seat-ablation.md) decide what
    its extra seat buys (rejected: a size-only ladder now; keeping it with
    no test).
  - New arms? ✅ The second-seat ablation, now, and
    [M writer effort](/quest/m1/m-writer-effort-readout.md) after the advisor
    readout (rejected: S on Opus low against medium; plan-time splitting at
    L and XL; escalating at review round 5, which #882's round-3 stop
    already covers).
  - Metric for those arms? ✅ 7-day escapes, with first-round findings and
    cost beside them (rejected: first-round findings at 0.25 per PR, which
    stays the rule for the other arms).
  - Severity? ✅ [`## Caused by` lines carry one](/quest/m1/caused-by-severity.md)
    (rejected: dropping it; a mistake-audit tally only).
- Amended 2026-11-28 (maintainer, `/quest-plan` raising the bar): ✅ Park [second-seat ablation](/quest/m1/second-seat-ablation.md) ("never lower rungs" while raising the bar), replace `#882`'s fixed round-3 stop with [score-progress and dispute stall detection](/quest/m0/advise-stop.md), delete `advise-replay.md` and `advise-trigger.md`, add [Level-escalation A/B test](/quest/m1/rung-escalation-ab.md) (stepping up `+1` level vs. handing back on stall), and calibrate gates with decision and maintainer-agreement telemetry (asked decisions landed in [kixel-ai/quest#1053](https://github.com/kixel-ai/quest/pull/1053); remaining: [unasked decisions](/quest/m0/telemetry/unasked-decisions.md), [dispute rulings](/quest/m0/telemetry/dispute-rulings.md)).
- Decided 2026-11-28 (maintainer, `/quest-plan` raising the bar), moved here 2026-11-30 from the decision telemetry quest (maintainer, /quest-run on [kixel-ai/quest#1061](https://github.com/kixel-ai/quest/pull/1061#issuecomment-7270318738)): ✅ any recommendation to relax or remove a gate states, per decision category, a pre-registered minimum sample size N and a confidence bound, such as the Wilson 95% lower bound on maintainer agreement and the upper bound on the 7-day escape rate, never a bare percentage; and no gate is lowered or removed without the maintainer's sign-off. `quest usage`'s `Decisions asked` table reports both bounds, counting escapes once per PR.

Baseline from the 2026-11-11 audit, at API list price:

- Host spend 2026-11-01 to 11-11: about $18.6k. Claude $15.7k, Codex
  $2.6k, Grok $0.2k (stopped 11-05), DeepSeek $14. `quest usage` traced
  only $5.2k (28%) to a PR. Sub-agent transcripts it does not read held
  about $1.5k of quest-branch work. Coordinator main sessions cost about
  $1.5k.
- Median writer cost per merged PR: XS $0.7, S $1.6, M $5.2, L $10.6, XL
  $21.7. Review cost per PR: Sol low $0.10, medium $0.20, high $0.67,
  xhigh $0.69. Local reviews were under 3% of spend.
- Sol findings per reviewed branch: low 0.03 (XS, 68 branches); S medium
  0.30 (176) against S high 0.67 (12); M medium 0.41 (177) against M high
  0.67 (3) and M xhigh 1.44 (9); L high 1.43 (35). Read from each branch's
  saved review rounds under the clones' `.git/quest/review/`, by the size
  and effort of its last round. About 90% of findings were fixed and 3-5%
  refuted.
- Escapes: 42 of 1,983 merged PRs (2.1%) were later named under
  `## Caused by`. That is a floor, since the convention began 11-04 to
  11-08. Of 30 sampled escapes, 6 were catchable from the diff, 17 maybe,
  and 7 needed runtime (nightly or platform lanes); 5 were races. Review
  scores are saturated: about 90% of PRs scored 9 or 10.
- Online reviewers:

  | Reviewer | Coverage of merged PRs | Findings accepted |
  |---|---|---|
  | CodeRabbit, moq | 44% (hourly cap) | 74%, 17% declined |
  | CodeRabbit, a private deployment | 0% (summaries only on the free plan) | none |
  | Pullfrog DeepSeek, moq | 88% | 89% |
  | Pullfrog GLM, a private deployment and quest | under 30% | mostly nits; removed |
  | The Dot (OpenAI, posts as the maintainer), moq | 95% | not measured |

  The Dot's model is undisclosed. About 11% of the PRs it reviews get
  `[P1]`-`[P3]` findings in its review body. About 40% of those PRs merged
  while its latest review still listed findings.

  The table predates Pullfrog's move to Claude (2026-11-12) and its review
  replacing the DeepSeek one in `quest review`
  (the token waste epic, 2026-11-13).

The [model-check baseline](/quest/m1/model-check.md#frozen-xs-and-s-writer-trial)
records the December 1 readout of the legacy writer draw, including its final
sample sizes, detectable differences and costs. The draw ended when the advisor
trial shipped. The two routing decisions remain with the maintainer.

## Waiting

- Maintainer: Which XS writer should lead the ladder after the temporary Codex override? The frozen trial found 4 first-round findings in 34 Sol medium reviews of Sonnet high work and 5 in 19 of Opus medium work. It could detect a difference of about 0.39 findings per PR, above the 0.25 decision threshold.
  - Keep Sonnet high (Recommended) - Sonnet had fewer findings and a lower median cost ($0.33 vs $0.58). The small trial leaves the quality difference uncertain.
  - Switch to Opus medium - prioritize its lower observed mean cost ($1.22 vs $2.63 per priced merge). The cost intervals overlap.
- Maintainer: Which S writer should lead the ladder after the temporary Codex override? Sol medium found 32 findings in 80 first rounds for Opus medium and 58 in 80 for Sonnet high. The estimated difference of 0.325 favors Opus, with a 95% interval of about 0.04 to 0.61.
  - Keep Opus medium (Recommended) - fewer findings, fewer 7-day escapes (4/87 vs 12/84) and lower mean cost including fixes ($4.59 vs $11.88 per priced merge). The quality interval includes gains below 0.25.
  - Switch to Sonnet high - prioritize its lower median cost ($0.84 vs $1.91) despite the extra findings and higher mean.

## Related

- [Model check](/quest/m1/model-check.md) - retunes the tables each
  milestone from these tallies
- [Second-seat ablation](/quest/m1/second-seat-ablation.md) (parked 2026-11-28 while raising the review bar),
  [M writer effort readout](/quest/m1/m-writer-effort-readout.md), and [Level-escalation A/B](/quest/m1/rung-escalation-ab.md) - the active and parked experiments from the 2026-11-28 audits
