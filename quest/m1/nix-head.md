# [S] Avoid opening NAR bodies for R2 existence checks

## Goal

Reduce bytes read during Nix probes and repeat pushes without changing miss, outage or access behavior.

## Plan

The [R2 review](https://github.com/kixel-ai/quest/pull/2080) found that `serve`, `serves` and `refresh` in `packages/cache/src/nix.ts` open GET bodies they discard. A bucket-scoped R2 read key returned 404 to HEAD for a missing fixture key. Measure bytes and latency before and after using HEAD where only headers matter. Keep GET where the Worker parses a narinfo. Exercise hits, misses, denied access and outages with the Worker, including useful diagnostics when HEAD has no error body.
