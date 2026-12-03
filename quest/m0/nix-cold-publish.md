# [M] Finish cold private Nix cache publishes

## Goal

A protected private build can publish a previously uncached closure through the shared Nix publisher and substitute the result.

## Plan

The five reported runs failed inside `/push/narinfo`. Its outer handler catches several storage operations and the decreasing count of missing paths does not identify which failed. Correlate the reported times and batch sizes with Worker exceptions. If those logs have expired, capture the failing stage on a fresh publish without recording private paths or credentials. Reproduce the observed failure at that stage and fix its cause.

Exercise a controlled partial batch, repeat the same request and verify that already-written paths remain consistent and dependent batches publish only after their prerequisites. Verify a fresh cold private publish and substitution. A subsequent zero-upload run separately verifies reuse.

## Waiting

- Maintainer: Five cold private Nix publishes failed partway before later runs populated the cache. Should the shared publisher failure be investigated independently of the cache migration? ([issue 1261](https://github.com/kixel-ai/quest/issues/1261))
  - Import the cold-publish repair (Recommended) - a controlled partial write and fresh private publish can verify the failing operation and recovery.
  - Drop the import - warm runs succeed but exercise only deduplication and leave first publishes unreliable.

## Closes

- [#1261](https://github.com/kixel-ai/quest/issues/1261)

## Related

- [Nix cache migration](/quest/m1/nix-cache.md) - its remaining hostname move is independent of the live publish path.
