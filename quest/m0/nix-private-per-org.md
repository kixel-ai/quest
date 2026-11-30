# [M] Give each organization its own private Nix cache bucket

## Goal

A member of one allowed account cannot read another account's private build outputs through `https://nix.kixel.quest/private`: each account's private repositories push to, and its members read from, a bucket and signing key of its own. Public buckets, `POST /mbx/credentials`, and the hostname isolation of `src/nix.ts` stay as they are.

## Plan

Decided 2026-11-29 (maintainer, PR 311): ✅ split per org in this follow-up, keeping the shared `nix-private` bucket until it lands (rejected: holding the internal-only PR for the split; keeping one bucket for good).

Until then `/private` admits any member of an account that has a private repository here, and `nix-private` holds every such account's closures, so a `moq-dev` member can read `kixel-ai` private outputs.

- One bucket per account (`nix-private-kixel-ai`, `nix-private-moq-dev`, and `nix-private-kixelated` if it keeps a private repository), each with a read key, a write key, and a signing key, all Worker secrets like the existing ones in [the Nix cache quest](/quest/m0/nix-cache.md).
- `/private/<account>/…` or the account chosen from the member's memberships: a request reads the buckets of the accounts the token's holder belongs to, in a fixed priority, then the public buckets. A member of several accounts trusts each signing key from their `netrc`/`nix.conf`.
- `/push` presigns into the bucket of the pushing repository's account only. A private run's OIDC claims already name its repository; resolve its account from the index.
- Move each account's existing `nix-private` objects to its bucket (the narinfos name their repository's account), then retire `nix-private` and its `-2` keys.
- Tests: a member of `moq-dev` alone is refused `kixel-ai`'s private narinfo and NAR, and a member of both reads both; a push from one account's run cannot write the other's bucket.

## Waiting

- Maintainer (action): Create the B2 buckets `nix-private-kixel-ai` and `nix-private-moq-dev` in `us-east-005` (private, keep every file), each with a read key and a write key scoped to it (`listBuckets`, `listFiles`, `readFiles`, `writeFiles`, as the existing keys are), and add them as `kixel-quest` Worker secrets. Verify with `wrangler secret list`.
- Maintainer (action): Generate a signing key pair per account (`nix key generate-secret --key-name nix.kixel.quest-private-kixel-ai-1`, and the same for `moq-dev`), store the secret keys as Worker secrets, and give the agent the public keys to trust. Verify with `wrangler secret list` and the public keys shown in the PR.
