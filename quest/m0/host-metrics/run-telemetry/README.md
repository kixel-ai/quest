# Preserve task results, consent and cache savings during telemetry failures

## Goal

Optional telemetry preserves the task outcome and withdrawn consent, and valid samples remain useful across collection failures.

## Plan

The [host-metrics change](https://github.com/kixel-ai/quest/pull/1166) introduced the five reported cases. Keep one closing issue across fixes to the runner, cache-result writer and periodic scraper. Verify all five on their producing paths.

## Waiting

- Maintainer: Should Quest repair all five run and cache telemetry failures introduced with host metrics? ([issue 1236](https://github.com/kixel-ai/quest/issues/1236))
  - Import all five (Recommended) - isolate task results from collection failures, honor withdrawn consent and preserve usable savings data across gaps.
  - Limit scope to task results and consent - protects execution and privacy sooner but leaves missing setup savings and broken scrape baselines.
  - Drop the import - avoids work on opt-in telemetry but retains a parser crash and stale consent at cache write.

## Closes

- [#1236](https://github.com/kixel-ai/quest/issues/1236)
