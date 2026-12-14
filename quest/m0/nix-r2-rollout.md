# [S] Verify the R2 cutover under parallel cold Nix builds

## Goal

The four-role cold build finishes without HTTP 503s or disabling the private substituter. Existing signed paths remain usable and new publications reach R2.

## Plan

The [B2 retry deploy](https://github.com/kixel-ai/quest/pull/1905) reached 100% of `kixel-quest-cache` as `311aad59-4597-4157-8034-6645a9805c9a`. The 2026-12-14 03:52–04:14 UTC run still logged 2,618 HTTP 503s (2,527 public narinfo errors) and disabled the private cache. It built 1,832 outputs and substituted 1,371 in 21m33s. Across the Worker in that window, 11,071 Nix GET retries followed 503s and 5,423 bucket reads ended in `SlowDown`. Those counts include other clients.

Decided 2026-12-13 (maintainer, /quest-run): ✅ copy all five active buckets before switching. Starting empty would discard usable builds. Falling through to B2 on a miss would retain the burst.

1. Match each B2 bucket to its own private R2 Standard bucket: `nix-public-release`, `nix-public-ci` and the three `nix-private-<owner>` buckets. Exclude the old shared private bucket. Keep releases and private paths indefinitely. Expire only public CI after 30 days. Keep public bucket endpoints disabled. Use short-lived, scoped transfer keys and revoke them afterwards. Stage the separate R2 read and write credentials as Worker secrets. Verify every required binding against the release manifest and test access per bucket before shifting traffic.
2. Reconcile the initial copy before cutover. Coordinate a pause in publishing, drain in-flight uploads and refreshes, then copy the final delta, NARs before narinfos. Verify keys, sizes and contents, including every narinfo's NAR and existing signatures. Compare hashes, since multipart ETags can change. Verify SHA-256 readback on imported NARs and re-upload missing checksums with the verified digest before relying on them for signing. Stop on conflicts or missing data. Keep the original buckets and Worker version for recovery.
3. With publishing still paused, deploy the reviewed Worker version at 100% without route changes. Verify its version header, a real miss, an authorized private hit, cross-account denial and fresh-store substitution. Test a protected publish and a second push with zero uploads. Resume publishers. On regression pause writes, reconcile new data back to the old store before reverting traffic and verify again.
4. Repeat the same parallel control, demo, monitor and relay prebuild in a new empty Linux store with the original substituters and fallback. Do not deploy the downstream project. Compare errors, disabled substituters, time, builds, substitutions and version-filtered Worker logs against the baseline. Confirm no Nix lookup reaches B2. Once verification passes, inventory remaining consumers and report the obsolete Nix B2 keys and buckets for separate retirement approval.

## Required

- [Serve and publish from R2](/quest/m0/nix-r2.md) - land the Worker first

## Closes

- [#1902](https://github.com/kixel-ai/quest/issues/1902)

## Related

- [Cold publishes](/quest/m1/nix-cold-publish.md) - separate B2 observation window
- [Private Nix isolation](/quest/m0/nix-private-per-org.md) - per-account publish and substitution checks
