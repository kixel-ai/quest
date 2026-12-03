# Keep optional run metrics from changing task results or outliving consent

## Goal

Tasks keep their outcomes across optional collection failures. Cache writes honor the producer’s current consent.

## Plan

Scope the [host-metrics regressions](https://github.com/kixel-ai/quest/pull/1166) to execution and consent. A failed setup’s missing savings record and a scrape’s lost baseline interval have lower impact and can be revisited if they affect an actual report.

## Waiting

- Maintainer: Optional telemetry can throw on a malformed Nix line or scratch failure and can retain resource data after consent changes. Should Quest plan the task and consent fixes? ([issue 1236](https://github.com/kixel-ai/quest/issues/1236))
  - Plan (Recommended) - Keep task success independent of collection and honor the existing opt-out when publishing cache results.
  - Close - The execution paths require opt-in and unusual inputs, and the remote-cache draft already checks whether metrics are currently enabled at upload.

## Closes

- [#1236](https://github.com/kixel-ai/quest/issues/1236)
