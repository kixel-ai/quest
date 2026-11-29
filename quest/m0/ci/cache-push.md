# [M] quest cache push publishes through Kixel Quest with no stored key

## Goal

`quest cache push` builds every flake output listed under `[repo] cache` in `quest.toml` (dev-shell closures included, through `nix develop --profile`) and publishes the missing store paths to `nix.kixel.quest`, holding no B2 key and no signing key:

- It exchanges the job's GitHub Actions OIDC token, or on a Kixel Quest runner the runner's credential, at `kixel.quest` for presigned S3 `PUT` URLs, one per NAR the push names.
- It uploads each NAR to its URL, then sends Kixel Quest each path's `.narinfo` fields, which the Worker signs with the cache's key and writes.
- It names the reused paths, and the Worker refreshes the 30-day lifetime of each one held in the public CI bucket by copying both of its objects, its NAR and its `.narinfo`, onto themselves. A path the public CI bucket holds must have both copies succeed, or the push fails, even when the release bucket also holds it; a path only the release bucket holds needs no refresh, since that bucket never expires; a named path in neither fails the push, never silently skipped.
- It sends a request again, at most twice, when Kixel Quest's `/push` answers 500 or B2 answers an upload with 500 or 503, then fails loud naming the request and the last answer.
- The Worker picks the bucket from the exchange: a public repository's `main` or tag run writes the public CI or release cache, a private repository only the private one, and anything else is refused, which the command reports as is.

`quest check` verifies that a repository opting into Kixel Quest trusts the cache's public key in its `nixConfig`, alongside the `https://nix.kixel.quest` substituter it already requires (`cacheProblem` in `src/cli/run.ts`).

## Plan

Decided 2026-11-27 (maintainer, kixel.quest `/quest-run`): ✅ the Worker copies each reused object onto itself in B2, an S3 copy of each path's NAR and `.narinfo` so neither expires before the other; the client only names reused paths and uploads nothing twice (rejected: the client re-uploads paths older than 20 days; the client re-uploads every reused path). kixel.quest's `nix-cache.md` changes to match.

Decided 2026-11-27 (maintainer, `/quest-run` in kixel-ai/kixel.quest, its `quest/m0/nix-cache.md`): ✅ CI writes through a GitHub Actions OIDC exchange at `kixel.quest`, so no repository or organization holds a write key or signing key (rejected: per-repository environments limited to `main` and tags; organization secrets, which any workflow on a same-repository branch can read). This supersedes the [CI epic](/quest/m0/ci/README.md)'s 2026-11-26 note of separate public and private bucket credentials and a `$NIX_SIGNING_KEY` here.

Decided 2026-11-28 (maintainer, /quest-plan from kixel.quest's /quest-run): ✅ resend a `/push` 500 and an upload's B2 500 or 503, at most twice, then fail loud (rejected: drop). Both B2 and the Worker's `/push` ask for the same request again on those answers, and about 0.6% of B2 writes failed that way during kixel.quest's cache re-sign ([kixel-ai/kixel.quest#272](https://github.com/kixel-ai/kixel.quest/pull/272)). Any other answer fails at once.

Split out of the `quest.lib.mkFlake` quest on 2026-11-27 (agent's choice), since this half waits on Kixel Quest's Worker and that half does not.

- Per the [telemetry epic](/quest/m0/telemetry/README.md)'s order, Kixel Quest's nix-cache quest lands the exchange's request and answer shapes in `quest/core` first, in a PR that sends nothing; this quest then sends them.
- Recommended: ask the cache which paths it lacks before dumping any NAR, so a push of an unchanged closure uploads no NAR and sends only the refresh request.
- A tag run asks the release bucket alone which paths it lacks, never the public cache, which also serves the CI bucket's paths: otherwise a release of a `main` commit CI already pushed finds every path present, refreshes only the CI copies, and leaves the release with nothing in the bucket that never expires. Each path the release bucket lacks is uploaded and signed there, even one the CI bucket holds.
- Recommended: a GitHub job that runs it needs `permissions: id-token: write` and the audience `kixel.quest`; fail naming both when the OIDC request variables are missing, rather than fall back to anything.
- The public key is the second key pair Kixel Quest's nix-cache quest creates (planned as `nix.kixel.quest-2`; nothing trusts `-1`); read it from that deploy.

The refresh is its own Worker request beside the exchange: the client sends the store-path hashes it reused, authorized by the same OIDC token or runner credential, and the Worker answers each hash `refreshed` (both objects copied in the public CI bucket), `release` (held only in the release bucket, nothing to do), or fails the request naming each hash it found in neither or whose CI copies did not both succeed. A private repository's push names no reused paths, since the private bucket keeps no lifetime.

Tests: against a local Worker and a mocked S3 store, a push from a `main` OIDC token uploads only missing NARs and gets each `.narinfo` signed; a reused path's NAR and `.narinfo` are both copied in place and nothing is uploaded for it; a path held only in the release bucket is answered `release` and copied nowhere; a tag push of a closure only the CI bucket holds uploads every path to the release bucket; a named path in neither bucket fails the push; a pull-request token, a missing token, and a refused exchange each fail the command with Kixel Quest's reason. With a mocked clock, an upload answered 503 then 200 succeeds, a `/push` answered 500 three times fails naming it, and a 400 is never resent.

## Waiting

- kixel-ai/kixel.quest: its nix-cache quest (`quest/m0/nix-cache.md`) deploys the exchange, the presigned uploads, `.narinfo` signing, and the refresh request above at `kixel.quest`; its plan gains the refresh to match the 2026-11-27 decision. Check that the file is gone from that repository's tree.
