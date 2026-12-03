# [M] Give each organization its own private Nix cache bucket

## Goal

A member of one allowed account cannot read another account's private build outputs through `https://nix.kixel.quest/private`: each account's private repositories push to, and its members read from, a bucket and signing key of its own. Public buckets, `POST /mbx/credentials`, and the hostname isolation of `src/nix.ts` stay as they are.

## Plan

Decided 2026-11-29 (maintainer, PR 311): ✅ split per org in this follow-up, keeping the shared `nix-private` bucket until it lands (rejected: holding the internal-only PR for the split; keeping one bucket for good). Amended 2026-12-01 in [stateless B2 cache Worker](/packages/cache/README.md): implement this split in `packages/cache` using read-only static per-org bearer tokens and OIDC JWT org claims (zero D1 index or GitHub membership lookups).

The cache Worker scopes `/private` to the accounts on the static token and `/push` to the account of the signed GitHub Actions job. The shared `nix-private` bucket's narinfos contain store paths, archive information, references, and signatures. The legacy writer stores neither the name nor the ID of the pushing account in the narinfo or its object metadata. A store path or archive hash alone cannot establish which account may read the closure.

Decided [2026-12-03 (maintainer)](https://github.com/kixel-ai/quest/pull/1349#issuecomment-7386911278). ✅ Republish from each account's protected builds (rejected: copying legacy narinfos through a verified owner-to-path manifest). After the new Worker takes the route, run each account's protected private builds to publish their closures through `/push`. The Worker writes them to that account's bucket and signs their narinfos with its new key. Paths that aren't rebuilt miss once after cutover.

## Waiting

- Maintainer (action): Provision the private, keep-every-file B2 buckets `nix-private-kixel-ai`, `nix-private-kixelated`, and `nix-private-moq-dev` in `us-east-005`. Give each a bucket-scoped read key (`listBuckets`, `listFiles`, `readFiles`) and a separate write key with `writeFiles` as well. Use `wrangler secret put` on `kixel-quest-cache` for each `NIX_B2_PRIVATE_<OWNER>_*` binding named in `packages/cache/wrangler.jsonc`. Verify the names with `wrangler secret list`.
- Maintainer (action): Generate a signing key pair per account with `nix key generate-secret --key-name nix.kixel.quest-private-<owner>-1` and bind the secret keys in the Worker. Configure `ORG_READ_TOKEN_SHA256` and distribute the corresponding account read tokens and public signing keys to authorized clients. Verify the signing bindings with `wrangler secret list` and check each token's account coverage against the digest map.
- Maintainer (action): Deploy `kixel-quest-cache` after the buckets and credentials are ready. Confirm `X-Cache-Worker-Version` names the new version, then republish from each account's protected builds. Clear cached narinfo lookups as part of the host-configuration rollout when switching clients to the new signing keys. Verify a fresh Nix substitution of a republished private closure for each account, including on an existing client whose narinfo cache contained a legacy signature before cutover. Check cross-account misses for private narinfos and NARs, and verify public substitution.
- Maintainer (action): After republishing and live verification succeed, land and deploy a follow-up removing the legacy Nix handler from the web Worker and dropping its `nix.kixel.quest` custom domain and required private B2 and signing-key bindings from `packages/web/wrangler.jsonc`. Confirm the DNS record is still proxied and the cache Worker is the sole handler for the hostname. Then remove the legacy Worker secrets, revoke the old keys, and retire the shared `nix-private` bucket.
