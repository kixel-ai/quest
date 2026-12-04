# [XS] Keep optional run metrics from changing task results or outliving consent

## Goal

Tasks keep their outcomes across optional collection failures. Cache writes honor the producer’s current consent.

## Plan

Scope the [host-metrics regressions](https://github.com/kixel-ai/quest/pull/1166) to execution and consent. A failed setup’s missing savings record and a scrape’s lost baseline interval have lower impact and can be revisited if they affect an actual report.

When the last child is removed, give this README an `[XS]` title in the same PR. Its remaining work is to verify together that a task result survives a collection failure and that publishing the pass after consent withdrawal omits its measurements. The PR that completes this verification removes this README and closes the tracking issue.

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan the task-result and cache-consent fixes. Optional collection can change task outcomes or publish measurements after consent is withdrawn. Leave failed-setup savings and scrape-baseline work out of this import. (Rejected: close.) [Maintainer decision](https://github.com/kixel-ai/quest/pull/1308#issuecomment-7367456846)

## Closes

- [#1236](https://github.com/kixel-ai/quest/issues/1236)
