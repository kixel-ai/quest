# [M] Give each organization its own private Nix cache bucket

## Goal

A member of one allowed account cannot read another account's private build outputs through `https://nix.kixel.quest/private`: each account's private repositories push to, and its members read from, a bucket and signing key of its own. Public buckets, `POST /mbx/credentials`, and the hostname isolation of `src/nix.ts` stay as they are.

## Plan

Decided 2026-11-29 (maintainer, PR 311): ✅ split per org in this follow-up, keeping the shared `nix-private` bucket until it lands (rejected: holding the internal-only PR for the split; keeping one bucket for good). Amended 2026-12-01 in [stateless B2 cache Worker](/packages/cache/README.md): implement this split in `packages/cache` using read-only static per-org bearer tokens and OIDC JWT org claims (zero D1 index or GitHub membership lookups).

The cache Worker scopes `/private` to the accounts on the static token and `/push` to the account of the signed GitHub Actions job. The shared `nix-private` bucket's narinfos contain store paths, archive information, references, and signatures. The legacy writer stores neither the name nor the ID of the pushing account in the narinfo or its object metadata. A store path or archive hash alone cannot establish which account may read the closure.

## Waiting

- Maintainer: How should the account buckets replace objects in the shared cache that carry no account provenance?
  - Republish from each account's protected builds (Recommended) - Those jobs authorize their own closures and the Worker signs them with the new keys. Paths that cannot be rebuilt or republished will miss after cutover.
  - Preserve legacy closures with a verified manifest - Supply an owner-to-path inventory from trusted build records, check every closure reference against the destination account's inventory or the public cache, then copy the authorized NARs and re-sign their narinfos. Unattributed paths stay in the legacy bucket until resolved.
- Maintainer (action): Provision the private, keep-every-file B2 buckets `nix-private-kixel-ai`, `nix-private-kixelated`, and `nix-private-moq-dev` in `us-east-005`. Give each a bucket-scoped read key (`listBuckets`, `listFiles`, `readFiles`) and a separate write key with `writeFiles` as well. Populate the per-account B2 bindings in `packages/cache/wrangler.jsonc` and verify the names with `wrangler secret list`.
- Maintainer (action): Generate a signing key pair per account with `nix key generate-secret --key-name nix.kixel.quest-private-<owner>-1`, bind the secret keys in the Worker, and distribute the public keys and account read tokens to authorized clients. Verify the signing bindings with `wrangler secret list` and the token coverage against `ORG_READ_TOKEN_SHA256`.
- Maintainer (action): Deploy `kixel-quest-cache` after provisioning and approving the cutover plan. Confirm `X-Cache-Worker-Version` names the new version. Exercise a protected private push and a fresh Nix substitute with each account's key, check that a different account's token misses the private narinfo and NAR, and verify public substitution.
- Maintainer (action): Retire the shared `nix-private` bucket and its old keys after the approved data cutover and the deployed checks succeed. Remove legacy route access and check that the new Worker is the sole handler for the cache hostname before revoking keys.
