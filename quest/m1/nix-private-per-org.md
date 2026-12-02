# [M] Give each organization its own private Nix cache bucket

## Goal

A member of one allowed account cannot read another account's private build outputs through `https://nix.kixel.quest/private`: each account's private repositories push to, and its members read from, a bucket and signing key of its own. Public buckets, `POST /mbx/credentials`, and the hostname isolation of `src/nix.ts` stay as they are.

## Plan

Decided 2026-11-29 (maintainer, PR 311): ✅ split per org in this follow-up, keeping the shared `nix-private` bucket until it lands (rejected: holding the internal-only PR for the split; keeping one bucket for good). Amended 2026-12-01 in [stateless B2 cache Worker](/quest/m0/visibility/cache-worker.md): implement this split in `packages/cache` using read-only static per-org bearer tokens and OIDC JWT org claims (zero D1 index or GitHub membership lookups).

Until then `/private` admits any holder of the shared private cache token, and `nix-private` holds every such account's closures, so a `moq-dev` token can read `kixel-ai` private outputs.

- One bucket per account (`nix-private-kixel-ai`, `nix-private-moq-dev`, and `nix-private-kixelated` if it keeps a private repository), each with a read key, a write key, a signing key, and a read-only static org bearer token hash, all `packages/cache` Worker secrets like the existing ones in [the Nix cache quest](/quest/m1/nix-cache.md).
- `/private/<account>/…` (or mapped directly from the static org bearer token): a request reads only the bucket(s) its static token authorizes, in a fixed priority, then the public buckets, with zero D1 or GitHub membership lookups. A member of several accounts trusts each signing key from their `netrc`/`nix.conf`.
- `/push` presigns into the bucket of the pushing repository's account only, resolving the account directly from the signed OIDC JWT's `repository_owner` / `repository_owner_id` claim against the static org allowlist in `packages/cache/wrangler.jsonc`.
- Move each account's existing `nix-private` objects to its bucket (the narinfos name their repository's account), then retire `nix-private` and its `-2` keys.
- Tests: a `moq-dev` static token is refused `kixel-ai`'s private narinfo and NAR, and a token authorized for both reads both; a push from one account's OIDC run cannot write the other's bucket.

## Waiting

- Maintainer (action): Create the B2 buckets `nix-private-kixel-ai` and `nix-private-moq-dev` in `us-east-005` (private, keep every file), each with a read key and a write key scoped to it (`listBuckets`, `listFiles`, `readFiles`, `writeFiles`, as the existing keys are), and add them as `packages/cache` Worker secrets. Verify with `wrangler secret list`.
- Maintainer (action): Generate a signing key pair per account (`nix key generate-secret --key-name nix.kixel.quest-private-kixel-ai-1`, and the same for `moq-dev`), store the secret keys as `packages/cache` Worker secrets, and give the agent the public keys to trust. Verify with `wrangler secret list` and the public keys shown in the PR.

## Required

- [Stateless B2 cache Worker](/quest/m0/visibility/cache-worker.md) - isolates `nix.kixel.quest` into `packages/cache` with static org bearer tokens and zero D1
