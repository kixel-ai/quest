# [M] Attribute prepared landings to their reviewed head

## Goal

A prepared landing displays its recorded review tier when an exact review of the landed or queue-approved head exists.

## Plan

The queue entry retains `approved` and its tested `head`, including restart recovery. `QueueEvent` sends only `candidate`. The [current dashboard branch](https://github.com/kixel-ai/quest/pull/1260) joins tiers on the landed head and already removed its earlier latest-review fallback. If approved, record the queue-approved SHA with the trusted landed event across normal and recovery paths. Preserve both SHAs through ingest and storage. Prefer the exact landed SHA, then the approved SHA from an event matching the repository, base, PR and landed candidate. A different pick, an unrelated later review, missing evidence or a historical landing without a match must yield no inferred tier. Compare normal, prepared, restarted and historical landing fixtures in the dashboard query.

## Waiting

- Maintainer: Should landing telemetry identify the queue-approved head when the queue prepares a different head? [1278](https://github.com/kixel-ai/quest/issues/1278)
  - Plan an approved SHA on landed events (Recommended) - The queue entry knows both SHAs. An exact landed-head review, then an exact approved-head review for that landing, gives a defensible tier.
  - Close and retain unknown tiers - Avoids a wire and storage change but leaves prepared landings unclassified when only the approved head was reviewed.

## Closes

- [#1278](https://github.com/kixel-ai/quest/issues/1278)
