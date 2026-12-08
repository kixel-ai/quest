# [S] Measure isolated B2 self-copy latency for huge nix-public-ci NARs

## Goal

Measure uncontended B2 S3 `CopyObject` latency by NAR size against `nix-public-ci`, and add S3 multipart copy to `refresh()` in `packages/cache/src/nix.ts` only if an isolated huge NAR's self-copy still approaches or exceeds the 100 s edge budget that answered `524`.

Non-goals: B2 `429`/`500`/`503` burst retries ([nix-cold-publish.md](/quest/m1/nix-cold-publish.md)) and Backblaze's native `b2_copy_part` API (`packages/cache` talks to B2 through S3 `aws4fetch`).

## Plan

Decided 2026-12-08 (maintainer, `/quest-import` of [kixel-ai/quest#1626](https://github.com/kixel-ai/quest/issues/1626)): add S3 `UploadPartCopy` only if uncontended measurement shows an isolated huge NAR still exceeds 100 s. `refresh()` already skips copying a path whose NAR and narinfo were both uploaded within 7 days, which removes most of the per-push copy volume behind the reported `524`s (one of which hit a tiny narinfo, so contention, not size, caused at least that one).

- List `nix-public-ci`'s `nar/` keys with their sizes (`ListObjectsV2`), then time one sequential self-copy (`PUT` with `x-amz-copy-source` naming the same key, as `touch()` sends) each for NARs near the median, the 99th percentile, and the largest few. A self-copy is what every refresh already does, so it changes nothing but the object's upload time. Record the script and the numbers in the PR.
- If an isolated large NAR's copy approaches 100 s, copy NARs above the measured size threshold with `CreateMultipartUpload` + `UploadPartCopy` + `CompleteMultipartUpload`, aborting the upload on failure, and cover it in `packages/cache/test/cache.test.ts`. Otherwise delete this quest and close the issue with the numbers.
- Verification: `just check` and `just test` pass.

## Waiting

- Maintainer (action): store a B2 application key that may list, read, and write `nix-public-ci` in Bitwarden Secrets Manager as `NIX_B2_PUBLIC_CI_WRITE_KEY_ID` and `NIX_B2_PUBLIC_CI_WRITE_KEY` (the only B2 keys in `bws` today are denied on every Nix bucket, and the Worker's own key exists only as a Worker secret); verify with `bws secret list | jq -r '.[].key' | grep NIX_B2_PUBLIC_CI`.

## Related

- [Investigate and harden Nix cache cold publishes](/quest/m1/nix-cold-publish.md) - covers B2 `429`/`500`/`503` burst retries rather than `/push/refresh` `524` self-copy timeouts

## Closes

- [#1626](https://github.com/kixel-ai/quest/issues/1626)
