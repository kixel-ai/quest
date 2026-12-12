# [XS] Deploy the B2 read resends and confirm Nix keeps the cache under parallel builds

## Goal

Release the cache Worker with the read-side B2 resends, so `nix.kixel.quest` stops answering Nix `503 Storage is unavailable` on B2's brief refusals and a parallel cold build no longer disables the substituter mid-run.

## Waiting

- Maintainer (action): After the code merges, use the Cloudflare account with deployment access to run `wrangler versions upload` from `packages/cache` on updated `main`, then `wrangler versions deploy <version-id>@100%` for `kixel-quest-cache`. Confirm `X-Cache-Worker-Version` on `https://nix.kixel.quest/nix-cache-info` matches the uploaded ID and that a narinfo miss still answers 404. Then rerun a cold parallel prebuild against `nix.kixel.quest/private` and confirm Nix logs no `substituter … is disabled`, comparing its `HTTP error 503` count and Workers Logs' `B2 answered …, resending` and `Nix cache read unavailable` counts with the issue's runs. Delete this quest once verified.

## Closes

- [#1902](https://github.com/kixel-ai/quest/issues/1902)

## Related

- [Verify cold Nix cache publishes after the B2 retry repair](/quest/m1/nix-cold-publish.md) - the push-side resends this extends to reads
