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

The maintainer first set these measurement rules on 2026-11-22. Later decisions are dated below. [Insight epic](/quest/m0/insight/README.md) · [Routing evidence archive](https://github.com/kixel-ai/quest/blob/00ccce59737cbe982152be3e9d2916aebf9520eb/quest/m1/routing-evidence/README.md)

- Cost is the mean per merged PR including later fix PRs, with a bootstrap interval and the median beside it, not the median alone. At M the median ranked Opus medium cheaper ($1.55 against $5.41) while the mean ranked it dearer ($8.45 against $7.00, plus $1.89 against $0.15 of fixes).
- Decide writer arms on first-round findings, with 0.25 per PR as the difference worth acting on, and report cost beside them; per-PR cost is too heavy-tailed to separate arms within months. Escapes are too rare to decide on, so show them alongside. Amended 2026-11-28 (maintainer, kixel-ai/quest's `/quest-plan` of its agent audit, [kixel-ai/quest#988](https://github.com/kixel-ai/quest/pull/988)): ✅ the second-seat ablation, the M writer A/B, and the advisor trigger A/B decide on 7-day escapes, with findings and cost beside them (rejected: first-round findings at 0.25 per PR for those arms); every other writer arm keeps this rule. An experiment whose own quest names its decision rule decides by that instead.
- Match `quest usage`'s 7- and 28-day escape windows and the attribution rules below. The 2026-11-28 audit measured detection lag at a median of 6 days and a 75th percentile of 25, so an unwindowed rate flatters recent cells.
- ✅ Decided 2026-11-28 (maintainer, kixel-ai/quest's `/quest-run`, [kixel-ai/quest#1014](https://github.com/kixel-ai/quest/pull/1014#issuecomment-7248801040)): "we quantify results by the reviewer that ran not what was supposed to run". Every writer, reviewer, and advisor result counts under the model and effort that ran, fall-throughs, overrides, and runs by older releases included. Any exploration shifts on a `quest` ladder (amended 2026-12-06: `reviewShift` only after writer and advice skips were removed in [kixel-ai/quest#1526](https://github.com/kixel-ai/quest/pull/1526)) only add samples for adjacent rungs or fallback models: they are no arm here, and no view recomputes them from a PR's identity. Arms are only experiments whose treatments differ in behavior, such as the M writer A/B. Each tallies its arms by the rule `quest usage` applies, so the inbox and the CLI count the same sample: a PR whose later iteration another model wrote counts in neither advisor arm, yet still counts in the per-model cells of each model that wrote it. Each decides by its own rule, as below (rejected: leaving a PR out of the per-model cells because its arm's model didn't write it).
- Keep axes apart, with no blended score.
- Read outcomes from `v_finding_outcomes`, and exclude `superseded` findings from reviewer precision and ROI numerators and denominators. Keep findings with no recorded outcome visible separately, including on merged PRs.
- No review-score axis, as the review scores quest (the earlier change) decided.

Agent's choices (aligned with the 2026-12-07 Grafana switch in [grafana-dashboards.md](/quest/m0/visibility/grafana-dashboards.md)):

- Render the routing cost-vs-quality scatter/frontier plots, experiment tallies, coverage breakdown, and drill-down tables as provisioned **Grafana** panels on the Cost & Routing dashboard (`packages/server/dashboards/`), filtered via ClickHouse template variables (`$days` limited to `1, 7, 30` and `$repo`).
- Because stock Grafana XY charts do not render error bars natively, plot each cell's mean cost vs. quality on the XY chart (with cell PR count and thin-cell label/series separation) and pair it directly with a companion table panel showing the deterministic 95% bootstrap interval, median, sample size, and thin-cell flag from the same ClickHouse SQL view (computed deterministically in SQL so Grafana and `quest query` read identical numbers without server-side page computation).
- Take each closed PR's writers, and whether an advisor ran, from its `sessions` rows in ClickHouse; charge its fixes' total cost to its writers' cells by their writing sessions' shares (via `v_pr_cost`), with an advisor's spend in the advised writer's cell.

Agent's choices:

- For merged fixes, use the effective breakages behind `v_escaped_bugs`, including maintainer corrections. Show eligible unmerged reports separately from confirmed breakages so their contribution to the windowed rate remains visible. Only a merged fix records a breakage, since a breakage closes its incident.
- Count an open or closed-unmerged fix only when it is in the culprit's own repository and its author can push there, taking its attribution (culprit, incident, `replaces`, severity) from its current body, which only that repository's writers and its author can edit. A fix in another repository, or by an outside contributor, counts only once merged, from its opening date, with its body as merged, since a maintainer landed that body. Decided 2026-11-28 (maintainer, review of the earlier change): ✅ outside fixes count once merged (rejected: counting one once a writer approves it, which needs trust tracked through every body edit, since GitHub keeps an approval across them). Why: only writers post breakages, and an outside contributor's unreviewed claim could otherwise move an experiment's readout; outside contributors are rare in these repositories.
- The body as merged supplies the original evidence. Only a maintainer correction can override it.
- An eligible fix whose `replaces` names a closed fix takes that fix's opening date, whatever the closed fix's own eligibility, keeping its own body for attribution.
- Align kixel-ai/quest's escape window with these rules.

Tests: with seeded PRs, a fix opened on day 6 and still open counts as a 7-day escape and still counts once merged, an open fix by an author without push access to the culprit's repository counts only once merged, from its opening date, as does a fix in another repository than its culprit's, an edit to a merged fix's attribution changes nothing, a closed fix replaced by one carrying `replaces` keeps its day, even when the closed fix was in another repository, and a PR younger than a window shows no rate for it; a cell's mean cost equals its sessions' plus its fixes' cost over its merged PRs; a fix's cost moves its culprit's cell; a thin cell is drawn and marked; an arm's PRs-needed matches a hand computation; and a claimed-only cell shows in coverage.

Amended 2026-12-01 (maintainer, `/quest-plan`, see [visibility epic](/quest/m0/visibility/README.md)): build `/routing` directly in the thin ClickHouse visibility web app (`packages/server`, client charting library over `v_model_cells` and `v_pr_cost`) rather than server-side SVG in the retired Cloudflare Worker.

Amended 2026-12-07 (maintainer, `/quest-plan`): ✅ render the routing cost-vs-quality scatter/frontier charts, experiment tallies, and tables as provisioned **Grafana** panels in `packages/server/dashboards/` via [grafana-dashboards.md](/quest/m0/visibility/grafana-dashboards.md) (superseding the custom ECharts/Hono UI plan). Keep bootstrap interval and sample-size/power computations in ClickHouse SQL views (or a read-only ClickHouse query) so both Grafana panels and `quest query` read the same numbers.

For eligible unmerged fixes, resolve push access with the existing forge permission check outside webhook processing. Test that a missing or unknown permission cannot qualify an unmerged fix. Keep the ClickHouse merged-fix series as the confirmed count. [Retrospective](https://github.com/kixel-ai/quest/issues/1238)

## Required

- [Finder](/quest/m0/insight/finder.md) - which seat missed each escape
- [Replace packages/server custom UI with provisioned Grafana dashboards and JWT reverse proxy](/quest/m0/visibility/grafana-dashboards.md) - provides the typed Grafana dashboard generator and ClickHouse SQL validation harness
