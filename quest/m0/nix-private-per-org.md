# [XS] Give each organization its own private Nix cache bucket

## Goal

A member of one allowed account cannot read another account's private build outputs through `https://nix.kixel.quest/private`: each account's private repositories push to, and its members read from, a bucket and signing key of its own. Public buckets, `POST /mbx/credentials`, and the hostname isolation of `packages/cache/src/nix.ts` stay as they are.

## Plan

Decided 2026-11-29 (maintainer, PR 311): ✅ split per org in this follow-up, keeping the shared `nix-private` bucket until it lands (rejected: holding the internal-only PR for the split; keeping one bucket for good). Amended 2026-12-01 in [stateless B2 cache Worker](/packages/cache/README.md): implement this split in `packages/cache` using read-only static per-org bearer tokens and OIDC JWT org claims (zero D1 index or GitHub membership lookups).

The cache Worker scopes `/private` to the accounts on the static token and `/push` to the account of the signed GitHub Actions job. The shared `nix-private` bucket's narinfos contain store paths, archive information, references, and signatures. The legacy writer stores neither the name nor the ID of the pushing account in the narinfo or its object metadata. A store path or archive hash alone cannot establish which account may read the closure.

Decided [2026-12-03 (maintainer)](https://github.com/kixel-ai/quest/pull/1349#issuecomment-7386911278). ✅ Republish from each account's protected builds (rejected: copying legacy narinfos through a verified owner-to-path manifest). After the new Worker takes the route, run each account's protected private builds to publish their closures through `/push`. The Worker writes them to that account's bucket and signs their narinfos with its new key. Paths that aren't rebuilt miss once after cutover.

Done 2026-12-03 (maintainer, /quest-run): the buckets `nix-private-kixel-ai`, `nix-private-kixelated` and `nix-private-moq-dev` exist in `us-east-005` with `nix-private`'s settings. Each has a scoped `-read` key (`listBuckets`, `listFiles`, `readFiles`) and `-write` key (adding `writeFiles`). `kixel-quest-cache` holds all 38 required secrets and took the `nix.kixel.quest/*`, `kixel.quest/mbx/*` and `kixel.quest/tasks/*` zone routes. It reuses the legacy Worker's public, mbx and task keys and `nix.kixel.quest-2`, copied out of that Worker. `ORG_READ_TOKEN_SHA256` lists one hosts token under all three accounts (replaced 2026-12-04, below). Public narinfos served byte-identical across the cutover, and `/private` accepted that token and refused others. The per-account public keys are:

- `nix.kixel.quest-private-kixel-ai-1:13Eqzu0dSmJhp7WmlHWP0vJGFS0fFXxozcOGhlhuBTU=`
- `nix.kixel.quest-private-kixelated-1:j4zcaaHE6S7P46LK5n4Omhujm8JsWjU4rvOXXwgi+zg=`
- `nix.kixel.quest-private-moq-dev-1:REwN8aUM7byuY4fhiUDpKXbytS6st2DNbYj/pTsAVC0=`

Done 2026-12-04 (maintainer): the original hosts token was lost, so a new one was minted and stored in the `Hosts` `bws` project as `NIX_KIXEL_QUEST_PRIVATE_READ_TOKEN`. `ORG_READ_TOKEN_SHA256` was replaced to list its digest under all three accounts, which revoked the old token.

Decided 2026-12-03 (maintainer, /quest-run): ✅ release the cache Worker before the visibility server (rejected: server first, as the package README orders). Until `/ingest/*` routes to the server, the Worker logs each dropped task-cache event.

## Waiting

- Host configuration: [kixel-ai/dotfiles#618](https://github.com/kixel-ai/dotfiles/pull/618) landed 2026-12-04, writing each host's Nix netrc from `NIX_KIXEL_QUEST_PRIVATE_READ_TOKEN` and trusting the three public keys above. On 2026-12-05 (`/quest-run`), `https://nix.kixel.quest/private/nix-cache-info` returned `200` through the configured `netrc-file` on two of the three Linux agent hosts; on the third, NixOS host, its configured `netrc-file` (`/etc/nix/netrc`) did not exist (re-verify if fixed since 2026-12-05). Clear this once it returns `200` there too (`sudo curl --netrc-file "$(nix config show netrc-file)" -o /dev/null -w '%{http_code}' https://nix.kixel.quest/private/nix-cache-info`).
- Maintainer (action): Republish from each account's protected private builds through `/push`. Then verify a fresh Nix substitution of a republished private closure per account, including on a client whose narinfo cache held a legacy signature. To check cross-account misses for private narinfos and NARs, add a temporary token's digest under one account only in `ORG_READ_TOKEN_SHA256`, read another account's republished paths with it, then remove the digest.
- Maintainer (action): Verify `QUEST_TASK_CACHE_EVENTS_TOKEN_SHA256` on the deployed visibility server matches the cache Worker's `TASK_CACHE_EVENTS_TOKEN`, that an unauthenticated `POST https://kixel.quest/ingest/task-cache` returns `401`, and that an authenticated cache lookup appears in `quest query` against `ui_task_cache` (routing `/ingest/*` with Access bypass is tracked in [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md)).
- Maintainer (action): After republishing and live verification succeed—and either after [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md) deletes `packages/web` (with its DNS-proxied verification) OR by dropping the legacy `nix.kixel.quest` custom domain from `packages/web/wrangler.jsonc` first and immediately confirming `nix.kixel.quest`'s DNS record stays proxied with `kixel-quest-cache` as its sole handler—revoke only the keys nothing else holds: the B2 keys `nix-private-read` and `nix-private-write-2`, and the `nix.kixel.quest-private-2` signing key, and retire the shared `nix-private` bucket. Keep the mbx and task B2 keys and `nix.kixel.quest-2`. Preserve the active Nix B2 keys until the R2 cutover and rollback verification are complete.
