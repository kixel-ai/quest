# [M] Stop /push/refresh self-copy storms and B2 524 timeouts

## Goal

Stop `POST /push/refresh` in `packages/cache/src/nix.ts` from triggering Backblaze B2 `524` copy timeouts and redundant per-push self-copy storms by skipping objects whose NAR and narinfo `Last-Modified` are both `<= 7` days old (within the 30-day `nix-public-ci` lifecycle), updating CLI help and `README.md` retention wording to match, and measuring whether isolated uncontended huge NARs still exceed the 100 s edge budget before adding S3 `UploadPartCopy`.

Non-goals: conflating this with B2 `429`/`500`/`503` burst retries in [nix-cold-publish.md](/quest/m1/nix-cold-publish.md) or using Backblaze's native `b2_copy_part` API (`packages/cache` talks to B2 through S3 `aws4fetch`).

## Plan

Decided 2026-12-08 (maintainer, `/quest-import` of [kixel-ai/quest#1626](https://github.com/kixel-ai/quest/issues/1626)): ✅ skip self-copying objects whose NAR and narinfo `Last-Modified` are `<= 7` days old on the 30-day lifecycle, and add S3 `UploadPartCopy` only if uncontended measurement shows an isolated huge NAR still exceeds 100 s (rejected: 14-day window; continuing to self-copy every reused hash on every push and switching straight to per-hash progress plus `UploadPartCopy`).

`refresh()` in `packages/cache/src/nix.ts` currently copies every reused NAR and `.narinfo` in `nix-public-ci` onto itself on every `main` push (`HASH_BATCH = 100`, `QUERIES = 6` concurrent requests, `PARALLEL = 6` inside the Worker -> up to 36 concurrent B2 `CopyObject` calls per job). That drives B2 S3 `524` timeouts (>100 s on B2's origin), even on tiny `.narinfo` objects during bursts, and `each()` fails the whole batch on the first error so the client resends every hash.

- In `packages/cache/src/nix.ts`'s `refresh()`, inspect `Last-Modified` on both the `.narinfo` (already fetched on line 629) and its NAR (`HEAD`):
  - Skip self-copying whenever **both** the NAR and `.narinfo` have `Last-Modified <= 7` days old (guaranteeing at least 23 days remain on the 30-day lifecycle and eliminating >90% of B2 copy volume across pushes). Do **not** trigger a copy just because the NAR is a few seconds older than its `.narinfo`, since normal uploads write the NAR before its `.narinfo`.
  - When either object is older than 7 days (or lacks a parseable `Last-Modified`), copy the NAR first and then the `.narinfo` so a refreshed `.narinfo` does not outlive its NAR.
  - Preserve existing `missing` and `release` classification outcomes (if a NAR is missing or expired first, existing `HEAD`/lookup logic already classifies the hash as `missing` so the client re-uploads it).
- Update CLI help text and `README.md` retention descriptions so they accurately state that reused paths are refreshed when older than 7 days (guaranteeing at least 23 days of the 30-day retention window) instead of promising a full 30-day reset on every push.
- Measure uncontended `CopyObject` latency by NAR size against `nix-public-ci` (documenting the measurement script and numbers). If an isolated large NAR still approaches or exceeds B2's 100 s timeout when uncontended, implement S3 multipart copy (`CreateMultipartUpload` + `UploadPartCopy` + `CompleteMultipartUpload`, with `AbortMultipartUpload` cleanup on failure) for NARs above the measured threshold, and/or return per-hash progress so partial batches do not replay completed copies.
- Cover fresh-pair skip (including NAR written a few seconds before `.narinfo`), stale-NAR-only (copies NAR then `.narinfo`), stale-narinfo-only (copies NAR then `.narinfo`), `missing`, and `release` paths in `packages/cache/test/cache.test.ts`.
- Verification: `just check` and `just test` pass.

## Related

- [Investigate and harden Nix cache cold publishes](/quest/m1/nix-cold-publish.md) - covers B2 `429`/`500`/`503` burst retries rather than `/push/refresh` `524` self-copy timeouts

## Closes

- [#1626](https://github.com/kixel-ai/quest/issues/1626)
