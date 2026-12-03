# [M] Diagnose failed cold private Nix cache publishes

## Goal

A protected private build can publish and substitute an uncached closure through the shared Nix publisher.

## Plan

The [stateless publisher](https://github.com/kixel-ai/quest/pull/1180) survives the visibility cutover. Its `/push/narinfo` handler can fail during NAR checks, existing narinfo reads, signing, or storage writes. Correlate the reported failures with the Worker exception and failing operation. If the logs have expired, establish whether a fresh cold publish still fails before changing retry or batch behavior. The reported warm run establishes reuse.

Fix the diagnosed cause. Verify an uncached private publish and substitution. If there is a partial-write failure, check replay of the same batch and preservation of dependency order.

## Waiting

- Maintainer: Five cold protected builds failed in `/push/narinfo` before the cache warmed. Should Quest investigate the live publisher independently of the hostname move? ([issue 1261](https://github.com/kixel-ai/quest/issues/1261))
  - Plan (Recommended) - Repeated first-publish failures interrupt protected builds, and the cache Worker survives the visibility cutover.
  - Close - The closure eventually populated, retries already exist, and without a recurring failure or usable logs a speculative repair could add complexity for a transient B2 incident.

## Closes

- [#1261](https://github.com/kixel-ai/quest/issues/1261)

## Related

- [Nix cache migration](/quest/m1/nix-cache.md) - tracks the hostname transfer.
