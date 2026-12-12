# [XS] Deploy and verify the Nix push workflow and tag restrictions

## Goal

Enforce [the Nix push restrictions](https://github.com/kixel-ai/quest/pull/1862) on `nix.kixel.quest`. Only the repository's own `.github/workflows/nix-cache.yml` may publish, and only tags may write to `public-release`.

## Waiting

- Maintainer (action): After the code merges, use the Cloudflare account with deployment access to run `wrangler versions upload` from `packages/cache` on updated `main`, then `wrangler versions deploy <version-id>@100%` for `kixel-quest-cache`. Confirm `X-Cache-Worker-Version` on `https://nix.kixel.quest/nix-cache-info` matches the uploaded ID and subsequent `nix-cache.yml` runs publish successfully in [Quest](https://github.com/kixel-ai/quest/actions/workflows/nix-cache.yml), [rust2](https://github.com/kixel-ai/rust2/actions/workflows/nix-cache.yml), and the private `moq-dev` publisher. Delete this quest once verified.

## Closes

- [#1797](https://github.com/kixel-ai/quest/issues/1797)

## Related

- [Alias nix.moq.dev onto nix.kixel.quest after moq-dev/moq migrates](/quest/m2/nix-cache.md) - `moq-dev/moq` folds its Nix publishers into `.github/workflows/nix-cache.yml` when adopting OIDC
- [Give each organization its own private Nix cache bucket](/quest/m0/nix-private-per-org.md) - shares `packages/cache` Nix push admission and manual Worker deploys
- [Add write: false, shallow-writer refusal, and probe retries to setup-mbx](/quest/m0/ci/setup-mbx-guards.md) - related OIDC tightening on the `mbx` surface
