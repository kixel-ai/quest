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

Decided 2026-12-16 (maintainer, /quest-run): ✅ reword the netrc host wait so the NixOS host must be refused rather than served, matching kixel-ai/dotfiles#740 (rejected: dropping the item). Done 2026-12-16 (/quest-run): the task-cache events token check passed — unauthenticated `POST https://kixel.quest/ingest/task-cache` returns `401` from the server, the server env holds one well-formed `QUEST_TASK_CACHE_EVENTS_TOKEN_SHA256` digest, and the server keeps accepting the cache Worker's events (`task_cache_events` rows through 2026-12-16 21:00 UTC; 51 authenticated `ui_task_cache` lookups that day), which it only does with a matching token.

Decided 2026-12-18 (maintainer, `/quest-run`): ✅ the NixOS home-infrastructure host keeps private-cache read access, since its private CI runner ([kixel-ai/dotfiles#841](https://github.com/kixel-ai/dotfiles/pull/841)) substitutes from `nix.kixel.quest/private` through the host Nix daemon, as `nixos/tests/ci-isolation.nix` asserts (rejected: refusing it per the 2026-12-16 rewording, which would need that runner redesigned). Done 2026-12-18 (`/quest-run`): the host-configuration wait cleared under that decision — `nix.kixel.quest/private/nix-cache-info` returns `200` through the configured `netrc-file` on every host holding the private reader token, the NixOS host included, and `401` on the one agent host deliberately given no reader token.

## Waiting

- Maintainer (action): Republish from each account's protected private builds through `/push`. Then verify a fresh Nix substitution of a republished private closure per account, including on a client whose narinfo cache held a legacy signature. To check cross-account misses for private narinfos and NARs, add a temporary token's digest under one account only in `ORG_READ_TOKEN_SHA256`, read another account's republished paths with it, then remove the digest. Progress 2026-12-18 (`/quest-run`): `moq-dev/moq.pro`'s private-build workflow published 53 closures through `/push`, but an independent readback of sampled paths still returned `404`; explain that before counting the account republished.
- Maintainer (action): After republishing and live verification succeed—and either after [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md) deletes `packages/web` (with its DNS-proxied verification) OR by dropping the legacy `nix.kixel.quest` custom domain from `packages/web/wrangler.jsonc` first and immediately confirming `nix.kixel.quest`'s DNS record stays proxied with `kixel-quest-cache` as its sole handler—revoke only the keys nothing else holds: the B2 keys `nix-private-read` and `nix-private-write-2`, and the `nix.kixel.quest-private-2` signing key, and retire the shared `nix-private` bucket. Keep the task B2 keys and `nix.kixel.quest-2`. Preserve the active Nix B2 keys until the R2 cutover and rollback verification are complete.
