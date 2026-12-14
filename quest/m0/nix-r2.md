# [M] Serve and publish the Nix cache from Cloudflare R2

## Goal

Keep `nix.kixel.quest` and its publishers working during parallel cold builds without a B2 request on the Nix path, including on a miss. Preserve signed releases, private access and the existing CLI and HTTP contracts.

## Plan

Decided 2026-12-13 (maintainer, /quest-run): ✅ move both public and all three account-specific Nix buckets to R2. The [read retries](https://github.com/kixel-ai/quest/pull/1905) are live, but B2 still throttles the account during the [cold build](https://github.com/kixel-ai/quest/issues/1902). More retries add load during the burst. Leave archives, mbx and task results alone.

- Use R2's S3 endpoint and region `auto` for Nix in `packages/cache`. Keep separate bucket-scoped read and write credentials, existing Nix signing keys, OIDC push checks, release priority, private owner order and private edge-cache bypass. Keep B2 clients for the other routes. Update Wrangler bindings, generated types, docs and provider names in logs and CLI errors.
- Keep direct presigned single-part uploads with signed identity encoding and SHA-256. Before signing a narinfo, verify object size and checksum, check conflicts and preserve existing signatures. Keep refresh ordering (NAR before narinfo), the seven-day freshness skip and bounded retries, including R2's same-key write throttling. Keep range resumes pinned to the object's ETag.
- Exercise the actual Worker with separate fake origins. Fail on any Nix request to B2 or access across owners. Test misses versus outages, ranged reads, failed checksum, refresh and repeat publication. On a private R2 fixture verify the CLI's presigned upload, rejection of altered bytes, HEAD checksum, and that self-copy advances Last-Modified and keeps the checksum. Test a real substitution. Leave production traffic for the rollout.

## Related

- [Verify the R2 cutover](/quest/m0/nix-r2-rollout.md) - owns the live switch and cold build
