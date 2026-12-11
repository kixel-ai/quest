# [S] Measure isolated B2 self-copy latency for huge nix-public-ci NARs

## Goal

Measure uncontended B2 S3 `CopyObject` latency by NAR size against `nix-public-ci`, and add S3 multipart copy to `refresh()` in `packages/cache/src/nix.ts` only if an isolated huge NAR's self-copy still approaches or exceeds the 100 s edge budget that answered `524`.

Non-goals: B2 `429`/`500`/`503` burst retries ([nix-cold-publish.md](/quest/m1/nix-cold-publish.md)) and Backblaze's native `b2_copy_part` API (`packages/cache` talks to B2 through S3 `aws4fetch`).

## Plan

Decided 2026-12-08 (maintainer, `/quest-import` of [kixel-ai/quest#1626](https://github.com/kixel-ai/quest/issues/1626)): ✅ skip self-copying objects whose NAR and narinfo `Last-Modified` are `<= 7` days old on the 30-day lifecycle, and add S3 `UploadPartCopy` only if uncontended measurement shows an isolated huge NAR still exceeds 100 s (rejected: 14-day window; continuing to self-copy every reused hash on every push and switching straight to per-hash progress plus `UploadPartCopy`).

`refresh()` already skips copying a path whose NAR and narinfo were both uploaded within 7 days, which removes most of the per-push copy volume behind the reported `524`s (one of which hit a tiny narinfo, so contention, not size, caused at least that one).

Amended 2026-12-10 (maintainer, `/quest-plan` backlog audit): ✅ gate this quest behind [nix-cold-publish.md](/quest/m1/nix-cold-publish.md)'s 1-week Workers Logs observation (`2026-12-10`–`17`) after the 7-day freshness skip and `#1701` B2 retries deployed; if zero post-2026-12-10 `/push/refresh` `524`s appear, delete this quest and close `#1626` without asking the maintainer to mint a temporary B2 key. Only if `524`s still recur, request the short-lived `nix-public-ci` key below and measure isolated `CopyObject` latency (rejected: asking for a B2 key immediately before checking post-deploy logs; dropping immediately).

- First check the post-2026-12-10 `/push/refresh` `524` count recorded by [nix-cold-publish.md](/quest/m1/nix-cold-publish.md) (and failed `Publish Nix cache` GitHub Actions run logs, which are retained longer than Workers Logs). If zero post-2026-12-10 `524`s occurred, delete this quest and close `#1626`.
- Only if `524`s still recur: ask the maintainer for a short-lived `nix-public-ci` B2 key (`listFiles`, `readFiles`, `writeFiles`, expiring within a day), list `nix-public-ci`'s `nar/` keys (`ListObjectsV2`), and time one sequential self-copy (`PUT` with `x-amz-copy-source`) each for NARs near the median, 99th percentile, and largest few.
- If an isolated large NAR's copy approaches 100 s, copy NARs above the measured size threshold with `CreateMultipartUpload` + `UploadPartCopy` + `CompleteMultipartUpload`, aborting the upload on failure, and cover it in `packages/cache/test/cache.test.ts`. Otherwise delete this quest and close the issue with the numbers.
- Verification: `just check` and `just test` pass.

## Required

- [Verify cold Nix cache publishes after the B2 retry repair](/quest/m1/nix-cold-publish.md) - checks Workers Logs over 2026-12-10..17 after the 7-day freshness skip and `#1701` retries deployed

## Closes

- [#1626](https://github.com/kixel-ai/quest/issues/1626)
