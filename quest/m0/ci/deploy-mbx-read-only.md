# [XS] Deploy read-only mbx key requests

## Goal

Release the cache Worker from [the setup-mbx change](https://github.com/kixel-ai/quest/pull/1858) before protected `main` writers adopt `mbx-write: false`. The previous Worker ignores the request body and the action refuses its write key.

## Waiting

- Maintainer (action): Deploy `kixel-quest-cache` from merged `main` with Wrangler, confirm `X-Cache-Worker-Version` on `https://nix.kixel.quest/nix-cache-info` matches the release, and verify a protected `main` push or schedule using `auth: oidc` and `mbx-write: false` reports read-only access.
