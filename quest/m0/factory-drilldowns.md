# [M] Keep the factory page to distilled metrics, with each list a drill-down

## Goal

`/factory` shows only distilled operator metrics (top-line KPI tiles, compact trend charts without embedded raw day-by-day `<details>` HTML tables, and active anomalies) plus one summary line per breakdown section linking to a lazy drill-down page, bringing HTML size from 479 KB down to <25 KB so the page loads fast and reads at a glance on a phone.

## Plan

Found by the 2026-11-28 browser audit and 2026-11-29 operator audit: production's `/factory` was 479 KB of HTML, 13,600 elements, and 22,000 px tall, bloated by per-repository Bottlenecks tables (removed by drop auto-filers), embedded day-by-day `<details>` tables inside all 7 SVG trend charts (`Numbers` in `src/trends.tsx:1169-1222`), up to 12 hourly quota SVGs, What broke cards, guardrail/risk-tier tables, and unpaginated per-repo spend/milestone/host tables. AGENTS.md asks for metrics first and raw lists behind drill-downs.

Decided 2026-11-28 (maintainer, `/quest-plan`): ✅ summary rows linking to drill-down pages (rejected: collapsing sections in place, which keeps the page's size and the server time building it; moving only Bottlenecks).

- Each drill-down page takes the same period and repository filter as `/factory`, so links between them keep the view.
- The main page computes only what it shows, so moving a section out also stops its queries there; measure `/factory`'s server time and HTML byte size before and after with [page timing](/quest/m0/page-timing.md) if it has landed.
- Remove embedded raw `<details>` data tables from the main `/factory` SVG charts (keep tabular numbers on dedicated drill-downs only), and move the 12-chart GitHub quota grid exclusively to `/factory/quota`.
- Check at 390 px and 1440 px, in dark and light, with no horizontal overflow.

## Related

- [Record where the slow pages' time goes on production](/quest/m0/page-timing.md) - measures what this saves
