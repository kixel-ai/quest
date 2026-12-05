# [M] Repair failed cold Nix cache publishes

## Goal

A protected private build can publish and substitute an uncached closure through the shared Nix publisher.

## Plan

Diagnosed 2026-12-03 from Workers Logs (the legacy `kixel-quest` Worker then served `nix.kixel.quest`; `packages/cache` took over later that day). Each of the five failed runs was `/push/narinfo`'s NAR check, where B2 answered `403` to `HEAD nar/…`. Signing and the existing-narinfo reads did not fail: 253 such errors hit `moq-dev/moq.pro` between 05:03 and 06:56 UTC on December 2, plus one `500` to a narinfo `PUT` that a resend absorbed. Each failing NAR appears exactly once and a later request for the same batch passes, so the `403` is transient. The client resends a `500` twice (after 1 s and 5 s); a batch fails the run only when three attempts in a row hit one. It is not private-specific: `kixel-ai/rust2`'s cold `nix-public-ci` publishes logged 45 more between 22:00 December 2 and 03:00 December 3, and `kixel-ai/quest` logged some on December 1. Because the write keys hold `listFiles`, a missing NAR would answer `404`, so the `403` is not a missing object. A `HEAD` has no body, so B2's error code is lost, and this host holds no key that can read the Nix buckets to reproduce it.

The cache Worker now follows a refused NAR `HEAD` with a one-byte ranged `GET` and logs its status and B2's `Code: Message`, and names B2's code on every other failed push read or write. After a partial narinfo write, resending the batch stores the rest and leaves the stored ones unchanged (`packages/cache/test/cache.test.ts`). `quest cache push` keeps dependency order: it starts a new batch before any path that references one already in the batch, and stops at a failed batch (`narinfos` in `packages/cli/src/cache-push.ts`, covered by `test/cache-push.test.ts`).

Remaining: read the logged reason from the next cold publish (`kixel-ai/rust2` hits it on each one), fix that cause, then verify an uncached private publish and substitution.

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan diagnosis of the cold publisher independently of the hostname move. Five protected builds failed, and the publisher survives cutover. Identify the failing operation before choosing a repair. (Rejected: close.) [Maintainer decision](https://github.com/kixel-ai/quest/pull/1308#issuecomment-7367456846)

Decided 2026-12-03 (maintainer, /quest-run): ✅ Land the B2 diagnostics first and keep this quest open; the repair follows once the deployed cache Worker logs B2's reason. (Rejected: grant a B2 read key first; repair blind by trusting a `206` ranged `GET`.) [Maintainer decision](https://github.com/kixel-ai/quest/pull/1327#issuecomment-7382195729)

## Waiting

- Maintainer (action): let a cold publish (an uncached closure, as each `kixel-ai/rust2` `nix-public-ci` publish is) run through the `kixel-quest-cache` Worker, which serves `nix.kixel.quest` since 2026-12-03 (`curl -sI https://nix.kixel.quest/nix-cache-info` shows `X-Cache-Worker-Version`). Verify that it succeeds, or read B2's reason from a Workers Logs entry from `kixel-quest-cache` containing `to a ranged GET`, which it logs only when B2 refuses a NAR `HEAD`.

## Closes

- [#1261](https://github.com/kixel-ai/quest/issues/1261)

## Related

- [Nix cache migration](/quest/m1/nix-cache.md) - tracks the hostname transfer.
