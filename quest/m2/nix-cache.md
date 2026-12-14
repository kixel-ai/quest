# [S] Alias nix.moq.dev onto nix.kixel.quest after moq-dev/moq migrates

## Goal

Alias `nix.moq.dev` onto `kixel-quest-cache` (`nix.kixel.quest`) once `moq-dev/moq` pushes through the OIDC exchange and trusts `nix.kixel.quest-2`, copying and dual-signing any late `nix-moq-dev` releases so existing external users substituting from `nix.moq.dev` keep working uninterrupted while `moq-dev/moq` retires its `infra/nix` Worker.

Non-goals: provisioning `nix.kixel.quest` public buckets or per-account private buckets (`nix.kixel.quest` public and per-account private buckets are already live via `packages/cache` and tracked in [nix-private-per-org.md](/quest/m0/nix-private-per-org.md)).

## Plan

Moved to `m2` on 2026-12-10 (maintainer, `/quest-plan` backlog audit) to match `moq-dev/moq`'s `m3` timeline, replacing scrubbed hostname placeholders with the public `nix.moq.dev` domain from `moq-dev/moq`'s `flake.nix`.

Already completed (2026-11-27..12-03):

- `packages/cache` serves `nix.kixel.quest` (public `nix-public-release` / `nix-public-ci` signed by `nix.kixel.quest-2`, plus per-account private buckets in [nix-private-per-org.md](/quest/m0/nix-private-per-org.md)) with OIDC push exchange, `POST /push/refresh`, and `tagGuarded` (`packages/cache/src/tags.ts`) for `moq-relay-v*` tags.
- `nix-public-release` already holds a server-side copy of `nix-moq-dev` as of 2026-11-28 (807 NARs and 821 narinfos), all dual-signed with `nix.moq.dev-1` and `nix.kixel.quest-2` and verified via `nix store verify`.

Remaining once `moq-dev/moq` clears `## Waiting`:

1. Copy whatever `nix-moq-dev` gained since 2026-11-28 into the active `nix-public-release`, NARs before narinfos. After the R2 cutover, use separate scoped B2 read and R2 write keys and upload each missing NAR with its SHA-256. Server-side S3 `CopyObject` works only while both buckets are on B2. For any narinfo `nix-public-release` already holds with matching `StorePath`, `NarHash`, `NarSize`, and `References`, add the source's `nix.moq.dev-1` `Sig` line if absent so both `nix.moq.dev-1` and `nix.kixel.quest-2` signatures are present (reporting any mismatch as a conflict rather than overwriting).
2. From an allowed public repository's `.github/workflows/nix-cache.yml` running on a protected tag, re-sign the newly copied narinfos with `nix.kixel.quest-2` through `/push/narinfo` and verify every `nix-moq-dev` path in `nix-public-release` carries valid `nix.moq.dev-1` and `nix.kixel.quest-2` signatures.
3. Add `{ "pattern": "nix.moq.dev", "custom_domain": true }` to `packages/cache/wrangler.jsonc` and accept `nix.moq.dev` beside `nix.HOST` in `packages/cache/src/index.ts`, deploy `packages/cache`, and verify a released `moq` path substitutes from `https://nix.moq.dev` trusting only `nix.moq.dev-1`.

## Waiting

- moq-dev/moq: push through the exchange with `quest cache push` (planned in its `quest/m3/ci/retire-infra-nix.md`) and trust `nix.kixel.quest-2` in `flake.nix`. Check that `moq-dev/moq` has consolidated publishing into `.github/workflows/nix-cache.yml`, that `cache.yml`, `cache-warm.yml`, and `release-nix.yml` no longer read `NIX_SIGNING_KEY` or `NIX_B2_*` and its `flake.nix` lists `nix.kixel.quest-2` in `extra-trusted-public-keys`.
