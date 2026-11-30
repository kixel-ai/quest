# [L] Routing view: quality against cost for every cell

## Goal

A routing page charts each routing choice's quality against its cost, for each repository and across them, over a chosen window:
- **Writers:** one point per cell of quest size and the harness, model, and effort that wrote, split by whether an advisor ran, with the advisor's spend in the advised writer's cell. Mean cost per merged PR, every session's plus the later PRs that fixed it, with a bootstrap 95% interval and the median beside it, plotted against first-round findings per PR, review rounds, hand-backs, fall-throughs, and 7- and 28-day escape rates.
- **Review seats:** one point per seat (local and online) by size and risk tier. Cost per reviewed PR against findings per PR, share fixed versus refuted, findings only it raised on the same heads as another seat, and escapes it reviewed and missed.
- **Risk tiers:** per tier, how many reviewers ran, the cost, and the 7- and 28-day escape rates by severity, so a tier that misses bugs or overspends stands out; and the classifier's tier against what later broke.
- **Experiments:** each running A/B arm and shadow pair, with its sample so far, the PRs it needs to detect the difference worth acting on, and when that sample arrives at the current rate.
- **Coverage:** what share of the data behind each chart is measured rather than claimed, parsed, or classified, and what is missing by host.

Every point shows its PR count, opens the PRs behind it, and stays on the chart when thin, marked thin.

## Plan

Decided in the [epic](/quest/m0/insight/README.md) and shared with [routing evidence](/quest/m0/routing-evidence/README.md), which the maintainer decided on 2026-11-22:

- Cost is the mean per merged PR including later fix PRs, with a bootstrap interval and the median beside it, not the median alone. At M the median ranked Opus medium cheaper ($1.55 against $5.41) while the mean ranked it dearer ($8.45 against $7.00, plus $1.89 against $0.15 of fixes).
- Decide writer arms on first-round findings, with 0.25 per PR as the difference worth acting on, and report cost beside them; per-PR cost is too heavy-tailed to separate arms within months. Escapes are too rare to decide on, so show them alongside. Amended 2026-11-28 (maintainer, kixel-ai/quest's `/quest-plan` of its agent audit, [kixel-ai/quest#988](https://github.com/kixel-ai/quest/pull/988)): ✅ the second-seat ablation, the M writer A/B, and the advisor trigger A/B decide on 7-day escapes, with findings and cost beside them (rejected: first-round findings at 0.25 per PR for those arms); every other writer arm keeps this rule. An experiment whose own quest names its decision rule decides by that instead, such as kixel-ai/quest's [level escalation A/B](https://github.com/kixel-ai/quest/blob/main/quest/m0/rung-escalation-ab.md), on the share of stalled PRs that merge without the maintainer stepping in, its 7-day escape guardrail, its 100 enrolled stalled PRs per arm, and its stop date.
- An escape is the one kixel-ai/quest's [escape window](https://github.com/kixel-ai/quest/blob/main/quest/m0/escape-window.md) defines, so this page and `quest usage` agree: a fix naming the PR under `## Caused by`, opened within 7 or 28 days of its merge, counted once that many days have passed, merged and open fixes included, and a fix closed without merging counted only when a later fix replaces it, by a shared incident or a `replaces <PR URL>` field, keeping the earlier opening. Why fixed windows: the 2026-11-28 audit measured detection lag at a median of 6 days and a 75th percentile of 25, so an unwindowed rate flatters recent cells.
- ✅ Decided 2026-11-28 (maintainer, kixel-ai/quest's `/quest-run`, [kixel-ai/quest#1014](https://github.com/kixel-ai/quest/pull/1014#issuecomment-7248801040)): "we quantify results by the reviewer that ran not what was supposed to run". Every writer, reviewer, and advisor result counts under the model and effort that ran, fall-throughs, overrides, and runs by older releases included. The 25% first-model skip on each `quest` ladder only adds samples for the other models: it is no arm here, and no view recomputes it from a PR's identity. Arms are only experiments whose treatments differ in behavior, such as the advisor A/B and the level-escalation A/B. Each tallies its arms by the rule `quest usage` applies, so the inbox and the CLI count the same sample: a PR whose later iteration another model wrote counts in neither advisor arm, yet still counts in the per-model cells of each model that wrote it. Each decides by its own rule, as below (rejected: leaving a PR out of the per-model cells because its arm's model didn't write it).
- Keep axes apart, with no blended score.
- No review-score axis, as the review scores quest (the earlier change) decided.

Agent's choices:

- Draw SVG server-side, as the metrics pages' sparklines are (`src/series.tsx`), with every plotted number also in a table below the chart. No client charting library.
- Serve it as its own page under `/factory`, such as `/factory/routing`, keeping `/factory`'s span and repository filter (`?days=`, `?repo=`), and link it from `/factory`'s guardrails and risk tiers section (`#guardrails`) rather than adding its charts there.
- Compute intervals and power in the Worker from rows, with no model call. Seed the bootstrap per page, so a reload gives the same interval.
- Take each closed PR's writers, and whether an advisor ran, from its writing sessions, not `Closed.writers`, which lists an advisor such as Fable as a writer beside the model it advised; record both apart from the spend breakdown if the posts don't yet carry them. Its fixes' total cost is `Closed.rework` (`attribute()` in `src/records.ts`), charged to its writers' cells by their writing sessions' shares, with an advisor's spend in the advised writer's cell. A session's routing decision, with its passed-over entries, is `session_records.record ->> '$.routing'`.
- `rollup()` in `src/records.ts` already groups by size, role, model, and effort but no page uses it, and the workflow series (`src/workflow.ts`) splits cost by size, role, model, and phase one dimension at a time. Extend these to crossed cells, rather than building beside them.

Agent's choices:

- Count escapes from every PR's `## Caused by` lines, open and closed-unmerged ones included (`closed_pulls` tells them apart by `merged_at`), while only a merged fix records a breakage, since a breakage closes its incident.
- Count an open or closed-unmerged fix only when it is in the culprit's own repository and its author can push there, taking its attribution (culprit, incident, `replaces`, severity) from its current body, which only that repository's writers and its author can edit. A fix in another repository, or by an outside contributor, counts only once merged, from its opening date, with its body as merged, since a maintainer landed that body. Decided 2026-11-28 (maintainer, review of the earlier change): ✅ outside fixes count once merged (rejected: counting one once a writer approves it, which needs trust tracked through every body edit, since GitHub keeps an approval across them). Why: only writers post breakages, and an outside contributor's unreviewed claim could otherwise move an experiment's readout; outside contributors are rare in these repositories.
- A merged fix's attribution is its body as merged, not a later edit.
- An eligible fix whose `replaces` names a closed fix takes that fix's opening date, whatever the closed fix's own eligibility, keeping its own body for attribution.
- Align kixel-ai/quest's escape window with these rules.

Tests: with seeded PRs, a fix opened on day 6 and still open counts as a 7-day escape and still counts once merged, an open fix by an author without push access to the culprit's repository counts only once merged, from its opening date, as does a fix in another repository than its culprit's, an edit to a merged fix's attribution changes nothing, a closed fix replaced by one carrying `replaces` keeps its day, even when the closed fix was in another repository, and a PR younger than a window shows no rate for it; a cell's mean cost equals its sessions' plus its fixes' cost over its merged PRs; a fix's cost moves its culprit's cell; a thin cell is drawn and marked; an arm's PRs-needed matches a hand computation; and a claimed-only cell shows in coverage.

## Required

- [Finder](/quest/m0/insight/finder.md) - which seat missed each escape
