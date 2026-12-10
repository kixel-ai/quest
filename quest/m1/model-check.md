# [M] Model check

## Goal

Each milestone, `quest`'s built-in model tables, which harness, model, and
effort each quest size and each PR size's review rank, in order, use each
vendor's newest models at efforts retuned from how the last milestone's PRs
went, and the reviewers still run nothing from a reviewed head.

## Plan

Amended 2026-12-01 (maintainer, `/quest-plan`, see [visibility epic](/quest/m0/visibility/README.md)): inbox-prompt readouts were cut; read the milestone's routing tallies directly from ClickHouse via `quest query` (or `quest usage` until backfilled), bump stale model ids, and run `just review-sandbox` with the installed CLIs.

Recurring, decided 2026-10-28 (user, /quest-plan of the follow-ups from
[kixel-ai/quest#271](https://github.com/kixel-ai/quest/pull/271)) as the
review harness check. The m0 run was
[kixel-ai/quest#426](https://github.com/kixel-ai/quest/pull/426). Extended on
2026-11-04 (user, /quest-plan follow-up of
[kixel-ai/quest#487](https://github.com/kixel-ai/quest/pull/487)) to audit
the size tables of model routing (`packages/cli/src/models.ts`):

- Should the routing audit be its own recurring quest?
  - ✅ Merge it into this check, so one quest owns the tables
  - A separate audit owning the tables
  - A separate audit of efforts only
- When does it run? ✅ First in m0 once routing lands
  ([kixel-ai/quest#584](https://github.com/kixel-ai/quest/pull/584)), then
  each milestone (rejected: each milestone only)

Audit the routing from the records of the PRs merged since the last run,
with `quest usage --since <the last run's date>`, whose accuracy rollup reads each body's
`## Models` size and implementers and its `## Review` reviewer. It tallies each implementer by the size
on its own `Implementer:` line where it carries one, such as `(iterate, XS)`,
not the PR's `## Models` size, so a small iterate on a large PR counts as the
work it was routed for. It counts each reviewer's findings, fixed, refuted, settled (a merged PR's last all-low round), and open,
across every round on the branch, from the tally its record keeps, and leaves design
checkpoints and outages to count by hand:

- Tally by size and by implementing harness, model, and effort: review
  scores, review rounds, findings fixed versus refuted, design checkpoints reached, PRs
  handed back as drafts, and later PRs that name it under `## Caused by`
  (`quest context`'s Pull requests section). Tally
  outages that skipped quests by harness.
- Move a size to a stronger model or effort where its PRs needed clearly
  more rounds or fixes than the size above, and to a cheaper one where its
  reviews come back clean. Do the same for the review efforts in `packages/cli/src/models.ts`
  from what later reviews and follow-ups found that a review missed: the
  `## Caused by` escapes `quest usage` lists against each culprit's
  reviewers. Record the tallies in the next run's Plan as its baseline.
- Recommend each change to a list's order, harness, or effort to the
  maintainer with its tally, as a decision in the PR, rather than changing
  it unasked. Replacing a stale model id with the same vendor's newer one,
  below, needs no decision, as this check always did.
- Chart cost against quality for every writer and reviewer cell, as decided
  2026-11-11 (user, /quest-plan, kixel-ai/quest#642's follow-ups), so a
  routing change is read off the frontier rather than tables. The agent
  running the check makes the charts itself, from the saved
  `quest usage --since <date> --json` (with `--ssh` for each host that runs
  agents) and the benchmark table below. The charts are an artifact of the
  run, and no chart code goes into `quest`. It draws them as Mermaid
  charts in its PR body, which GitHub renders and any harness can write
  (user, 2026-11-14, /quest-run on
  [kixel-ai/quest#721](https://github.com/kixel-ai/quest/pull/721); rejected:
  images in a secret gist, a claude.ai page made by hand). Mermaid's
  quadrant charts scale both axes to 0-1, so each title gives the scales
  and each point's label carries its PR count. The body also puts every
  plotted number in tables, so a reviewer can check the charts. Each
  chart names its date range, the command, and each point's PR count.
  Points too thin for the run's variance estimate stay on the chart,
  marked thin in their label, never dropped. Cells whose
  `Implementer:` effort is `unknown` stay separate points. The charts:
  - Writers, one point per `accuracy` row (size, model, effort, advisor): cost per
    merged PR, `spent.cost / spent.pulls`, against each quality measure
    on its own chart. The measures are first-round findings per PR
    (`firstRounds.findings` over `firstRounds.pulls`), review rounds per
    reviewed PR (`tally.rounds / reviewed`), hand-backs per PR
    (`handedBack / pulls`, merged PRs included), and later
    `## Caused by` escapes per merged PR (`fixes / merged`). A row whose
    `spent` is incomplete, as an advised writer's is while token-max leaves
    advisor iterations unpriced
    ([kixel-ai/token-max#281](https://github.com/kixel-ai/token-max/pull/281)),
    marks its cost `or more`, as `quest usage` does, in its label and
    table, so no reader takes it for a point on the cost frontier.
  - Local reviewers, one point per `reviewers` row (review level, `-`
    where unknown, harness, model, effort, seat): cost per PR reviewed, `spent.cost /
    spent.pulls`, against findings per reviewed PR (`tally.findings` over
    `reviewed`) and the share fixed, `tally.fixed` over the findings
    settled one way or another (fixed, refuted, or settled).
  - Online reviewers, which run on flat plans and so have no cost per
    review, on a chart of their own: one point per `online` row, coverage
    (`reviewed / merged`) against findings per reviewed PR, labelled with
    its acceptance (`accepted / findings`).
  - Published benchmarks, one chart per suite in the table below: score
    against that suite's cost per task, for the same models and efforts,
    with the frontier drawn. Benchmark and PR metrics differ, so compare
    where each cell sits on each chart's frontier, not its values; flag a
    cell on the frontier in one and not the other.
- Published benchmarks, refreshed each run: rows with a stated effort, each
  with its source and the date it was read. Cost is per task in the suite's
  own terms; `~` marks a value derived from the source's prose.

  | Suite | Model | Effort | Score | $ per task | Read |
  |---|---|---|---|---|---|
  | [mypriors](https://mypriors.com/adamholter) 10-benchmark index, subscription cost | Haiku 5.5 | high | 30 | 0.0034 | 2026-11-09 |
  | mypriors | Haiku 5.5 | xhigh | 34.6 | 0.0053 | 2026-11-09 |
  | mypriors | Sonnet 5.5 | medium | 30.7 | 0.012 | 2026-11-09 |
  | mypriors | Opus 5.5 | low | 34.7 | 0.015 | 2026-11-09 |
  | mypriors | Opus 5.5 | medium | 48 | 0.037 | 2026-11-09 |
  | mypriors | Opus 5.5 | high | 51.7 | 0.052 | 2026-11-09 |
  | mypriors | Opus 5.5 | xhigh | 57.3 | 0.092 | 2026-11-09 |
  | mypriors | gpt-6.1-sol | low | 34.8 | 0.0094 | 2026-11-09 |
  | mypriors | gpt-6.1-sol | medium | 46.3 | 0.021 | 2026-11-09 |
  | mypriors | gpt-6.1-sol | high | 50.3 | 0.034 | 2026-11-09 |
  | mypriors | gpt-6.1-sol | xhigh | 52.5 | 0.045 | 2026-11-09 |
  | mypriors | Fable 5.2 | medium | 56 | 3.8 | 2026-11-09 |
  | [Anthropic's cost guide](https://platform.claude.com/docs/en/about-claude/models/optimizing-for-cost-and-intelligence), SWE-bench Pro 478-problem subset, % solved | Sonnet 5.5 | medium | ~80.6 | ~0.057 | 2026-11-13 |
  | Anthropic, SWE-bench Pro | Sonnet 5.5 | high | 87.6 | ~0.096 | 2026-11-13 |
  | Anthropic, SWE-bench Pro | Opus 5.5 | low | 87.4 | 0.11 | 2026-11-13 |
  | Anthropic, SWE-bench Pro | Opus 5.5 | medium | 92.8 | 0.21 | 2026-11-13 |
  | Anthropic, SWE-bench Pro | Opus 5.5 | high | 95.3 | 0.29 | 2026-11-13 |
  | Anthropic, SWE-bench Pro | Opus 5.5 | xhigh | 96.7 | 0.74 | 2026-11-13 |
  | [Artificial Analysis](https://artificialanalysis.ai/models/comparisons/claude-sonnet-5-5-high-vs-claude-opus-5-5-low), Terminal-Bench 4.0, % | Haiku 5.5 | xhigh | 29.3 | 0.25 | 2026-11-11 |
  | Artificial Analysis, Terminal-Bench 4.0 | Sonnet 5.5 | medium | 29.8 | 0.78 | 2026-11-11 |
  | Artificial Analysis, Terminal-Bench 4.0 | Sonnet 5.5 | high | 43.9 | 1.64 | 2026-11-13 |
  | Artificial Analysis, Terminal-Bench 4.0 | Opus 5.5 | low | 31.3 | 0.98 | 2026-11-13 |

  Anthropic gives Sonnet high's cost per solved task ($0.11), Sonnet
  medium as about 7 points lower at about 59% of high's cost per task, and
  calls its figures directional. Its guide also has rows on internal
  suites without a cost per task, which stay out. The `max` rows stay out
  too, since `quest agent` and `quest review` refuse `max`.

- Read the frozen writer and reviewer trials below for the controlled comparisons.
  The [routing evidence archive](https://github.com/kixel-ai/quest/blob/00ccce59737cbe982152be3e9d2916aebf9520eb/quest/m1/routing-evidence/README.md)
  preserves the earlier audits and experiment decisions.
- Any proposal to relax or remove a gate needs a preregistered minimum sample
  size and confidence bounds per decision category, plus maintainer sign-off
  before changing the gate. `quest usage`'s `Decisions asked` table reports
  the lower bound on maintainer agreement and the upper bound on 7-day
  escapes, counting escapes once per PR.
  [Maintainer decision](https://github.com/kixel-ai/quest/pull/1061#issuecomment-7270318738)
- Baseline from m0's routing audit
  ([kixel-ai/quest#584](https://github.com/kixel-ai/quest/pull/584)): the 25
  PRs merged from 2026-11-07T22:30:45Z, when routing landed in
  [kixel-ai/quest#558](https://github.com/kixel-ai/quest/pull/558), to
  2026-11-09T17:00Z, by GitHub's `merged_at`, with their records from
  `quest usage --since 2026-11-06 --json`. `quest usage` selects by update
  time with open PRs included, so filter its PRs by merge time. Writers on
  their table entry:
  - XS Haiku high: none; both merged XS PRs ran another model.
  - S Opus low: 4 PRs, 0 handed back, score 10.0, 1.3 rounds, 1 fixed.
  - M Opus medium: 2 PRs, 0 handed back, score 9.5, 2.0 rounds, 0 fixed.
  - L Opus high: 3 PRs, 0 handed back, score 10.0, 3.0 rounds, 4 fixed.
  - Sol reviews, latest round's fixes: low 1 PR, 0 fixed; medium 17 PRs,
    4 with fixes, 4 fixed; high 3 PRs, 2 with fixes, 4 fixed; xhigh 1 PR,
    0 fixed. No PR names a routed PR under `## Caused by`, so no review
    miss showed, and no outage skipped a quest.
  - Unfinished then, not counted: open
    [kixel-ai/quest#583](https://github.com/kixel-ai/quest/pull/583),
    [kixel-ai/quest#586](https://github.com/kixel-ai/quest/pull/586), and
    [kixel-ai/quest#588](https://github.com/kixel-ai/quest/pull/588), and
    [kixel-ai/quest#553](https://github.com/kixel-ai/quest/pull/553) (M,
    merged 2026-11-09T17:33Z after a hand-back). Count those that merged
    in m1's run.
  - Too thin (0-4 PRs per cell) to move a size; no table changed. Watch
    iterates below the size's effort, and `Implementer:` lines without an
    effort (6 of the 20 lines said `unknown`).
  - Changed after that run rather than on tallies (maintainer, 2026-11-09):
    XS writes on Haiku xhigh instead of high. Tally that cell fresh. The
    source was the mypriors rows of the benchmark table above:
    - Sonnet 5.5 sat below the frontier at every effort, so it was rejected
      for XS then, though Anthropic's
      [model guide](https://claude.dev/blog/which-claude-model-should-you-build-with/)
      favors it for scoped coding.
    - Fable 5.2 was rejected for XL, which stays on Opus xhigh, on the
      frontier; zero-data-retention organizations may also be refused
      Fable.
    - S looked lopsided: Opus low scored well below its Sol medium fallback
      (34.7 against 46.3) for $0.006 less a task.
  - Changed again (maintainer, 2026-11-11): XS writes on Sonnet high
    instead of Haiku xhigh, since two Haiku XS agents in a row on
    [kixel-ai/quest#643](https://github.com/kixel-ai/quest/pull/643) died
    refilling context right after compaction: Haiku 5.5 bills 5x past 100k
    input, so the maintainer caps its auto-compact window there, barely above an
    agent's 40-60k fixed load. Sonnet 5.5's price is flat over its 1M
    window. mypriors has no Sonnet high row, so tally this cell rather than
    compare it there. Anthropic's
    [cost guide](https://platform.claude.com/docs/en/about-claude/models/optimizing-for-cost-and-intelligence)
    puts Sonnet 5.5 high level with Opus 5.5 low (87.6% against 87.4%) at
    about the same cost per solved task, and medium about 7 points below
    high on its SWE-bench Pro subset.
  - Changed again (maintainer, 2026-11-13), on Anthropic's
    [model guide](https://claude.dev/blog/which-claude-model-should-you-build-with/),
    which puts scoped coding on Sonnet 5.5 and advises moving up a model
    rather than past `high`: S writes on Opus 5.5 medium instead of low,
    whose S PRs averaged 4.7 review rounds over 6 reviewed; and nothing
    runs `max`, which `quest agent` and `quest review` refuse. XL stays on
    Opus xhigh: the maintainer first moved it to Fable 5.2 medium, then
    kept Opus, since a Max or Ultra plan caps Fable at half its weekly
    limit and Fable uses that limit faster (Theo Browne's
    [video](https://www.youtube.com/watch?v=XtykeVoSmP8) estimates about
    $3k a month of Fable against $14k of Opus on the $200 plan). XS stays Sonnet high, since `quest usage` had no
    Sonnet medium runs to compare. The
    writer A/B ([kixel-ai/quest#720](https://github.com/kixel-ai/quest/pull/720)) tests each change
    against its alternative, Fable medium on XL included; tally the S cell
    fresh.
- Compare both tables' models (in `packages/cli/src/models.ts`) with each vendor's current models: the newest
  model of each tier the tables pin. Bump any that are stale, and check that both CLIs
  accept the new ids and the pinned efforts. `--deep` and its strongest-model
  tier were dropped in
  [kixel-ai/quest#361](https://github.com/kixel-ai/quest/pull/361).
  - The review efforts follow the PR's size since
    [kixel-ai/quest#493](https://github.com/kixel-ai/quest/pull/493) (user,
    2026-11-04): Sol medium, medium, high, xhigh, and xhigh for XS to XL
    (user, 2026-11-11). It restores the efforts the
    token waste audit lowered to low,
    medium, medium, high, and xhigh on 2026-11-05, raising XS, M, and L. Opus
    low, low, medium, high, and xhigh when Sol wrote the code (agent's choice).
    They replaced Codex `xhigh` and Claude `high` (maintainer, 2026-11-03), for
    which Claude Code 2.1.316 ran `claude-opus-5-5` with `--effort high` and
    `/code-review high`, and codex-cli 0.166.0 ran `gpt-6.1-sol` with
    `model_reasoning_effort="xhigh"`, both with `quest review`'s flags.
  - m0 found, with Claude Code 2.1.316 and codex-cli 0.166.0:
    `claude-opus-5-5` is Anthropic's default general model, above it only the
    premium Fable tier (`claude-fable-5-1`); `gpt-6.1-sol` is Codex's
    first-listed "latest workhorse" in `~/.codex/models_cache.json`, beside
    the frontier `gpt-6-astra`. Neither pin changed.
  - Check that the pinned Claude Code maps the Claude id to each cloud
    provider. `quest review` keeps Bedrock, Vertex and Foundry routing
    ([kixel-ai/quest#424](https://github.com/kixel-ai/quest/pull/424)) but
    strips `ANTHROPIC_MODEL`, so the pin must resolve on each route.
    Claude Code 2.1.316's model catalog lists `claude-opus-5-5` with
    `provider_ids` (Bedrock `us.anthropic.claude-opus-5-5`; Vertex and
    Foundry `claude-opus-5-5`). Find the new pin's entry the same way, and
    plan a quest if a provider has none (coordinator, /quest-complete
    follow-ups, 2026-11-03).
- Run the live sandbox test, `just review-sandbox`, with the CLIs installed
  at the time, through `quest gate`, and plan a quest for any failure.
- Check first:
  - [openai/codex#49333](https://github.com/openai/codex/issues/49333):
    Codex calls `--ignore-user-config` skipping the project layer intended,
    since project trust lives in the user config. If a release changes that,
    the Codex review's plants fire in the trusted-home case.
  - The test runs a login with no file to copy, such as one in the macOS
    keychain, on the credentials its CLI reads from the environment
    (`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `CODEX_API_KEY`). m0
    built that on Linux only; run it once on macOS with a keychain login.
  - Claude Code draws its status line only in an interactive session, so the
    planted `statusLine` has no control. Check whether print mode runs it now.
  - Codex reads a linked worktree's hooks from the main checkout's
    `.codex/hooks.json`. In m0 `quest agent` used no Codex hooks, the land
    fixer (`packages/cli/src/land-fix.ts`) runs Claude Code, not Codex, and
    `quest init` installs none. Recheck if either starts to.
- The PR that finishes this run creates the next milestone's run the same
  way: in that milestone's directory, requiring this milestone's README,
  carrying forward the model ids and efforts it found, the routing tallies
  as a baseline, and anything to check first.

### Frozen XS and S writer trial

The [legacy draw](https://github.com/kixel-ai/quest/pull/720) opened on November 14 and froze when the [advisor trial](https://github.com/kixel-ai/quest/pull/934)
landed at 03:52:58 UTC on November 27, 2026. The December 1 readout uses the same three repositories as the November 22 readout
(moq-dev/moq, a private deployment repository, and kixel-ai/quest). Outcomes were read on December 2. Each PR opened
before the freeze enters once if its writer records agree on the legacy arm, have a null cohort and no advisor, and
name the assigned model. A missing effort counts under the assigned arm. Conflicting efforts are excluded, as are
nine otherwise eligible records that specified a different effort or `default` (XS A/B 2/1, S A/B 5/1).
The temporary all-size Codex dispatch override began December 2 and supplies no observations about the default ladder.

| Size | Assigned writer | PRs | Effort unreported on ≥1 line | Sol medium first-round findings / PRs | Findings per PR | Sample variance |
|---|---|---:|---:|---:|---:|---:|
| XS | A · Sonnet high | 44 | 36 | 4 / 34 | 0.118 | 0.107 |
| XS | B · Opus medium | 20 | 16 | 5 / 19 | 0.263 | 0.316 |
| S | A · Opus medium | 91 | 77 | 31 / 78 | 0.397 | 0.528 |
| S | B · Sonnet high | 90 | 66 | 50 / 77 | 0.649 | 0.941 |

Count zero findings and use one PR per branch, as in `quest usage`. For each primary Codex seat with a
[first-round tally](https://github.com/kixel-ai/quest/pull/721), take the model, effort, and findings together
from the earliest PR-body revision recording that seat at one cumulative round. Two S records came instead
from saved review sessions covering every round of the seat, matched by session ID and first-round count.
Four S PRs (two per arm) lacked a verified original model and effort and are excluded from this endpoint.
Keep Sol medium, excluding shadow and second seats. The final tally can retain the first count while naming
a later model or effort. Using its labels gave the original S readout of 32/80 against 58/80.
Restricting to verified Sol 6.1 medium first rounds gives 18/69 against 27/59 at S. Two repositories favored
Opus on first-round findings at S, while one favored Sonnet by 0.09 per PR. Restricting to explicitly confirmed writer efforts leaves only
5/13 against 7/20 at S, and 2/6 against 2/4 at XS. Interpret these as results for the assigned writers.

| Size | Observed B minus A | Approx. 95% interval | Detectable difference at 80% power |
|---|---:|---:|---:|
| XS | +0.146 | −0.130 to +0.421 | 0.394 findings/PR |
| S | +0.252 | −0.018 to +0.522 | 0.386 findings/PR |

Each difference uses the two arms' per-PR sample variances and first-round counts:
`SE = sqrt(varA/nA + varB/nB)`. The two-sided normal approximation gives the interval as the observed difference
± 1.96 SE and the detectable difference as (1.96 + 0.842) SE, treating PRs as independent. Both detectable differences exceed the prespecified
0.25 findings/PR. The XS and S intervals both include zero. The S point estimate favors Opus medium and is
close to the prespecified difference. On December 3 the maintainer closed the legacy trial and kept
Sonnet high as the XS lead writer and Opus medium as the S lead writer. [Decision](https://github.com/kixel-ai/quest/pull/1287#issuecomment-7363840290)

As a cutoff check, 20 later PRs still carried otherwise eligible null-cohort labels. Counting by label alone gives
45/21 enrolled at XS and 108/91 at S (A/B).
Including them leaves the XS endpoint unchanged. S becomes 41/90 against 50/78, a difference of +0.185
(95% interval −0.078 to +0.449, detectable difference 0.376). The labels alone cannot establish when those draws occurred.

| Size / arm | Merged / enrolled | Rounds / reviewed | Hand-backs / enrolled | Later culprits / merged | 7-day escapes / judged |
|---|---:|---:|---:|---:|---:|
| XS A | 44/44 | 53/40 | 6/44 | 0/44 | 0/44 |
| XS B | 20/20 | 34/20 | 3/20 | 0/20 | 0/19 |
| S A | 89/91 | 183/84 | 13/91 | 4/89 | 4/87 |
| S B | 88/90 | 227/84 | 18/90 | 14/88 | 12/84 |

S B's 14 culprits drew 15 merged fixes. The 7-day denominator includes merged PRs with a full observation window
and readable attribution. These outcomes are secondary to first-round findings.

| Size / arm | Priced / merged | Mean observed cost incl. fixes (bootstrap 95%) | Median incl. fixes | Mean fix share |
|---|---:|---:|---:|---:|
| XS A | 33/44 | $2.63 ($0.49–$5.35) | $0.33 | $0.00 |
| XS B | 16/20 | $1.22 ($0.50–$2.44) | $0.58 | $0.00 |
| S A | 82/89 | $4.59 ($2.91–$6.62) | $1.91 | $0.28 |
| S B | 81/88 | $11.88 ($1.93–$28.53) | $0.84 | $0.87 |

Costs use all attributed roles at API list prices across six hosts. Each merged PR with an attributed session contributes its observed spend plus its share of any later merged fix, split evenly among the culprits the fix names. Unpriced PRs stay out of the cost denominator. Some sessions or fixes have incomplete spend, so each mean is a lower bound for its priced subset. The 95% percentile intervals resample whole priced PRs within each arm 10,000 times (seed 1287) and describe sampling uncertainty in the observed spend. Missing attribution can change the cost ranking.

The [readout charts](https://github.com/kixel-ai/quest/pull/1287#cost-and-quality) plot these means against first-round findings, rounds, hand-backs and later culprits.

### Frozen reviewer readout

The December 3 readout closes the shadow sample at
[kixel-ai/quest#876](https://github.com/kixel-ai/quest/pull/876), 05:26:57 UTC
on November 25. It uses saved review state from four hosts for moq-dev/moq,
kixel-ai/quest, and the private deployment repository in the November 22
readout. A PR enters once, on the earliest head both seats reviewed in their
first round. Among 542 branch records with a shadow in the window, 465 had an
eligible shared first head and 460 matched a unique PR. Efforts and model
versions are the ones that ran. Older installations still ran some of the
original steps after the [November 22 retarget](https://github.com/kixel-ai/quest/pull/801).
Later rounds and branches without a recoverable pair are outside this sample.

Match findings one to one on the same file within 10 lines. All 15 matches in
a random spot check describe the same defect. An exact-line match gives 80
shared findings, within 3 lines gives 96, and within 10 gives 105. The paired
effect is routed minus shadow first-round findings per PR. The 95% normal
interval is the mean paired difference ± 1.96 standard errors. The last column
gives the difference this sample can detect at 80% power and two-sided 5% size
using the observed variance (2.802 standard errors). XL has one observation.

| Size | Sol | Routed / shadow effort | PRs | Routed / shadow findings | Routed only / both / shadow only | Effect and 95% interval | Detectable difference |
|---|---|---|---:|---:|---:|---|---:|
| XS | 6.1 | medium / low | 94 | 4 / 0 | 4 / 0 / 0 | +0.043 [+0.002, +0.084] | 0.059 |
| S | 6.1 | medium / low | 164 | 36 / 13 | 27 / 9 / 4 | +0.140 [+0.082, +0.199] | 0.084 |
| S | 6.1 | medium / high | 30 | 11 / 14 | 4 / 7 / 7 | −0.100 [−0.296, +0.096] | 0.280 |
| S | 6.2 | medium / high | 10 | 31 / 34 | 11 / 20 / 14 | −0.300 [−1.019, +0.419] | 1.027 |
| M | 6.1 | high / medium | 92 | 49 / 24 | 32 / 17 / 7 | +0.272 [+0.150, +0.393] | 0.174 |
| M | 6.1 | high / xhigh | 26 | 13 / 16 | 6 / 7 / 9 | −0.115 [−0.389, +0.158] | 0.391 |
| M | 6.2 | high / xhigh | 6 | 24 / 23 | 10 / 14 / 9 | +0.167 [−0.436, +0.769] | 0.861 |
| L | 6.1 | xhigh / high | 37 | 54 / 44 | 25 / 29 / 15 | +0.270 [−0.020, +0.561] | 0.415 |
| XL | 6.1 | xhigh / high | 1 | 3 / 2 | 1 / 2 / 0 | +1.000 | |

The paired cost slice uses `token-max sessions --since 2026-11-13`, joined
by reviewer session ID with observed child sessions. It uses the costliest
copy of each session and requires both sides to have complete observed
prices. Cost is mean list-price spend across all rounds of those sessions.
The findings column restricts the first-round counts to the same priced PRs
used in the [cost and quality chart](https://github.com/kixel-ai/quest/pull/1354#cost-and-quality).

| Size | Sol | Routed / shadow effort | Priced PRs | Routed / shadow findings | Routed / shadow cost per PR |
|---|---|---|---:|---:|---:|
| XS | 6.1 | medium / low | 67 | 4 / 0 | $0.124 / $0.096 |
| S | 6.1 | medium / low | 116 | 24 / 9 | $0.185 / $0.118 |
| S | 6.1 | medium / high | 30 | 11 / 14 | $0.198 / $0.276 |
| S | 6.2 | medium / high | 10 | 31 / 34 | $0.546 / $0.902 |
| M | 6.1 | high / medium | 68 | 41 / 19 | $0.465 / $0.206 |
| M | 6.1 | high / xhigh | 26 | 13 / 16 | $0.528 / $0.659 |
| M | 6.2 | high / xhigh | 6 | 24 / 23 | $0.915 / $1.129 |
| L | 6.1 | xhigh / high | 25 | 37 / 31 | $1.073 / $0.613 |
| XL | 6.1 | xhigh / high | 1 | 3 / 2 | $1.791 / $1.064 |

**Recommendation.** Keep the shadow retired. The older Sol 6.1 comparison
found 0.272 more first-round findings per PR at M with high effort than with
medium. Whether the additional findings justified the spend remains unmeasured
on those pairs. XS has at most four pairs with different counts, so its normal
interval is unreliable. The S and M step-up samples could miss effects of
0.25 findings/PR. At L the point estimate favors xhigh, the interval includes
zero, and the sample can only detect about 0.42 findings/PR. XL has one pair
and XXL has none. These pairs offer no basis to retune the maintainer's newer
Sol, Opus, and Astra ladder under
[kixel-ai/quest#1345](https://github.com/kixel-ai/quest/pull/1345).

**Local outcomes.** The November 25–29 seat-session slice ends before the
[separate ladder analysis](https://github.com/kixel-ai/quest/pull/1345).
The saved states fill the gap while `quest usage` still lacks posted rounds.
It includes only matched PRs where the saved tally and retained session name
the same model, effort, session ID, and round count. Fixed and refuted are
tallied across the session. The gap between their sum and all findings has
no recorded outcome in these tallies. Escape counts are PRs with a later
merged fix that names them in its merge-time `## Caused by` body and opened
within seven days. Only mature merged PRs enter that denominator. Counts
exclude unmerged fixes and fixes whose current body no longer carries an
attribution. A PR can enter several seats' rows. The periods, PRs, and risk
mix differ across rows, and several effort cells have no mature merges.

| Size | Model and effort | PRs / sessions | High / medium / low | Fixed / refuted | Cost per session | Observed merged-fix escapes / mature merges |
|---|---|---:|---:|---:|---:|---:|
| XS | Sol 6.2 low | 27 / 27 | 2 / 1 / 0 | 1 / 1 | $0.13 | 1 / 10 |
| XS | Sol 6.2 medium | 10 / 10 | 0 / 3 / 0 | 2 / 0 | $0.22 | 0 / 0 |
| XS | Sol 6.2 high | 29 / 30 | 3 / 34 / 0 | 33 / 2 | $0.37 | 0 / 0 |
| XS | Sol 6.2 xhigh | 2 / 2 | 0 / 0 / 0 | 0 / 0 | $0.22 | 0 / 0 |
| XS | Opus 5.5 medium | 6 / 6 | 0 / 4 / 0 | 2 / 2 | $0.22 | 1 / 2 |
| S | Sol 6.1 medium | 1 / 1 | 0 / 0 / 0 | 0 / 0 | $0.15 | 0 / 0 |
| S | Sol 6.2 medium | 92 / 95 | 17 / 156 / 2 | 124 / 31 | $0.47 | 6 / 38 |
| S | Sol 6.2 high | 12 / 12 | 0 / 4 / 0 | 4 / 0 | $0.33 | 0 / 0 |
| S | Sol 6.2 xhigh | 64 / 65 | 17 / 169 / 0 | 155 / 12 | $0.82 | 0 / 0 |
| S | Opus 5.5 medium | 42 / 44 | 14 / 51 / 0 | 41 / 24 | $0.64 | 2 / 8 |
| S | Opus 5.5 high | 1 / 1 | 0 / 5 / 0 | 5 / 0 | $0.44 | 0 / 0 |
| S | Astra 6.2 xhigh | 1 / 1 | 0 / 2 / 0 | 2 / 0 | $4.24 | 0 / 0 |
| S | Fable 5.2 xhigh | 1 / 1 | 0 / 2 / 11 | 10 / 2 | $7.99 | 1 / 1 |
| M | Sol 6.2 high | 59 / 63 | 14 / 217 / 0 | 175 / 38 | $1.07 | 3 / 11 |
| M | Sol 6.2 xhigh | 47 / 47 | 22 / 185 / 0 | 177 / 15 | $1.22 | 0 / 0 |
| M | Opus 5.5 medium | 28 / 28 | 15 / 60 / 0 | 65 / 6 | $1.05 | 0 / 0 |
| M | Opus 5.5 high | 34 / 36 | 10 / 61 / 0 | 61 / 9 | $1.51 | 3 / 7 |
| L | Sol 6.2 xhigh | 19 / 19 | 7 / 124 / 0 | 106 / 13 | $2.61 | 3 / 6 |
| L | Opus 5.5 high | 17 / 17 | 7 / 43 / 0 | 37 / 12 | $2.33 | 3 / 4 |
| L | Astra 6.2 high | 1 / 1 | 0 / 4 / 0 | 2 / 2 | $6.06 | 0 / 0 |
| XL | Sol 6.2 xhigh | 1 / 1 | 2 / 4 / 0 | 2 / 1 | $2.03 | 0 / 0 |
| XL | Opus 5.5 xhigh | 1 / 1 | 1 / 4 / 0 | 2 / 3 | $2.86 | 0 / 0 |

**Pullfrog.** The public moq [workflow history](https://github.com/moq-dev/moq/actions/workflows/pullfrog.yml)
contains 429 runs from the November 22 two-seat cutover through the November
24 shutdown. Of 405 successful runs, 404 name a PR head and include cost.
The final success was at 07:25 UTC. Of 24 failures, 22 logged a quota or usage
limit. The sample below keeps merged PRs, joins the workflow's reviewed head
to the review and thread author on GitHub, and requires an inline body
receipt on that head before the Pullfrog run starts. Counts follow
`quest usage`'s acceptance rule, with explicit accepting replies also shown.
The dollar amounts are from Pullfrog's per-run cost table.

| Prior inline review | Heads | Findings | Accepted (explicit) | Pullfrog cost | Accepted per dollar |
|---|---:|---:|---:|---:|---:|
| Sol, low tier | 33 | 1 | 0 (0) | $8.81 | 0.00 |
| Sol, medium tier | 93 | 30 | 24 (22) | $90.42 | 0.27 |
| Sol, high tier | 78 | 35 | 30 (30) | $86.25 | 0.35 |
| Sol, all tiers | 204 | 66 | 54 (52) | $185.48 | 0.29 |
| Sol and any other inline seat | 6 | 2 | 1 (1) | $4.79 | 0.21 |
| Sol and Opus | 0 | | | | |

In the 204-head sample Pullfrog ran Opus 5.5 high on 119 heads (52 accepted,
$156.69), Opus medium on 33 (2 accepted, $18.39), and Sonnet 5.5 on 52
(0 accepted, $10.40). The six heads with two earlier inline reviews had
Sonnet or Fable beside Sol. Acceptance measures what authors took after the
inline review. Proving the findings were incremental would also require
comparing their locations and substance against both seats' saved findings.
The distinct cohorts and the zero Sol-plus-Opus overlap preclude a relative
ROI estimate for the new ladder.

On December 3, the maintainer chose to retire Pullfrog operationally and
close the routing-evidence quest. The same-head comparison against the new
inline seats remains unmeasured. The maintainer rejected keeping Pullfrog
inactive under the evidence threshold and restoring it for a matched trial.
[Maintainer decision](https://github.com/kixel-ai/quest/pull/1354#issuecomment-7388949214)

## Required

- [moq-dev adoption](/quest/m0/README.md) - m0 completes first
