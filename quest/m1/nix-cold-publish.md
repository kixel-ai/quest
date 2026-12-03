# [M] Diagnose failed cold private Nix cache publishes

## Goal

A protected private build can publish and substitute an uncached closure through the shared Nix publisher.

## Plan

The [stateless publisher](https://github.com/kixel-ai/quest/pull/1180) survives the visibility cutover. Its `/push/narinfo` handler can fail during NAR checks, existing narinfo reads, signing, or storage writes. Correlate the reported failures with the Worker exception and failing operation. If the logs have expired, establish whether a fresh cold publish still fails before changing retry or batch behavior. The reported warm run establishes reuse.

Fix the diagnosed cause. Verify an uncached private publish and substitution. If there is a partial-write failure, check replay of the same batch and preservation of dependency order.

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan diagnosis of the cold publisher independently of the hostname move. Five protected builds failed, and the publisher survives cutover. Identify the failing operation before choosing a repair. (Rejected: close.) [Maintainer decision](https://github.com/kixel-ai/quest/pull/1308#issuecomment-7367456846)

## Closes

- [#1261](https://github.com/kixel-ai/quest/issues/1261)

## Related

- [Nix cache migration](/quest/m1/nix-cache.md) - tracks the hostname transfer.
