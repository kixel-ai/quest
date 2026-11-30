# [XS] Record where the slow pages' time goes on production

## Goal

The production `Server-Timing` of `/`, `/inbox`, `/factory`, and `/queue` is recorded in this quest's PR, naming the parts and repositories that hold most of each page's time, so the cuts are planned from numbers.

## Plan

Found by the 2026-11-28 browser audit: on production the Worker took about 2.9s to answer the overview, 3.1s the inbox, and 7.1s the factory, the same on every load and with no caching in front, and nothing says which part is slow. Each page asks every repository's `Repository` object in parallel ([d1-exit](/quest/m0/d1-exit/README.md)), and the overview waits on four of those fan-outs at once (`summary`, `tally`, `pulse`, `anomalies` in `src/index.tsx`), so the slowest repository's slowest part sets the pace.

Decided 2026-11-28 (maintainer, `/quest-plan`): ✅ measure first, with no latency target (rejected: under 1s for the overview and inbox and 2s for the factory; under 1s for all three). Amended later 2026-11-28 (maintainer, `/quest-plan`): ✅ target ~30-70ms signed-in (~5-15ms signed-out public) through [fast-pages](/quest/m0/fast-pages/README.md) (query/cache/index quick wins + a shared co-located `ReadHub` Durable Object + public edge caching and persistent-WS nav), keeping this quest first so production `Server-Timing` captures the real baseline before and after each cut.

- `/`, `/inbox`, `/factory`, and `/queue` send a `Server-Timing` header (`src/timing.ts`): each top-level read as a part and, for a fan-out that times each repository, its longest repository read in the description, plus `session`, `header` (the layout's inbox count), and `total`. Parts that run in parallel tend to share one duration, since the Worker's clock advances only across I/O, so the longest repository read names what holds the page.
- Remaining: once that header deploys, load each page a few times on production signed in (an agent drives Chrome with `agent-browser` on the maintainer's session) and signed out, and record in this quest's PR the parts and repositories that hold most of each page's time, so [fast-pages](/quest/m0/fast-pages/README.md) verifies every cut against real numbers.

## Related

- [Make kixel.quest pages 100x faster](/quest/m0/fast-pages/README.md) - uses this baseline to verify the quick wins, `ReadHub` DO, and edge/nav cuts
- [Keep only global state in D1](/quest/m0/d1-exit/README.md) - made the pages fan out to each repository's object
- [Factory drill-downs](/quest/m0/factory-drilldowns.md) - shrinks what `/factory` computes
