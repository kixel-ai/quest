# [M] Share task results across hosts through Kixel Quest

## Goal

`quest run` reuses a task's or crate's pass from any trusted host, not only its own: after a miss in this user's cache on disk, it looks up the digest in Kixel Quest's task-result cache, and a trusted run uploads each pass with its JUnit XML and metrics.

- A hit from Kixel Quest counts and prints like a local one, `cached (hit)`, and is also kept in the local cache.
- Only a trusted run uploads: protected post-landing GitHub Actions OIDC runs (`main`, `nightly`, `release`) upload directly from `quest run`, and merge-queue candidate uploads run through an outer trusted runner process after independently verifying task identity and `input_digest` against the immutable candidate commit outside any credential-free candidate sandbox. An untrusted run, such as a pull request or a contributor's machine, reads hits using a `quest login` bearer token (or anonymous/OIDC read-only for public repositories) without uploading.
- A public repository's lookups and uploads never reach a private repository's results, and the reverse.
- Each run reports its hit and miss counts to Kixel Quest.

## Plan

Decided 2026-11-27 (maintainer, `/quest-run`): the m0 client half landed first with a per-host cache, and this quest adds the remote half (see the [CI epic](/quest/m0/ci/README.md)).

Amended 2026-11-28 (maintainer, `/quest-plan`, aligned with [kixel-ai/kixel.quest#287](https://github.com/kixel-ai/kixel.quest/pull/287)):

- ✅ **Pull from `m1` into `m0/ci/`** ahead of `kixel.quest`'s `m1/ci/runner.md`, pointing at `kixel.quest`'s `quest/m0/task-cache.md` endpoints so cross-host CI and local dev caching pay off in `m0` (rejected: leaving remote task caching in `m1` behind `m1/ci/runner.md`).
- ✅ **Two-phase `m0` auth and upload contract:** `quest run` directly handles protected GitHub Actions OIDC writes (`ACTIONS_ID_TOKEN_REQUEST_*`, audience `kixel.quest`, on `main`/`nightly`/`release`) and `quest login` bearer / anonymous read-only lookups; for merge-queue candidates, candidate-controlled execution and dependency/toolchain resolution (`nix develop`, `cargo metadata`, task scripts) run inside a separate credential-free sandbox via `quest run` (recording observed passes and reports), while an outer credential-holding command or entry point independently recomputes/verifies task identity and `input_digest` against the immutable candidate commit (never executing candidate dev shells in the credential-holding process) and uploads only exit-0 outcomes it directly observed with the scoped queue-runner token (rejected: OIDC writes + `quest login` reads only in `m0` deferring queue-candidate uploads; having `quest run` itself hold the runner token and spawn its own Linux sandbox).

Implementation notes:

- Per the [telemetry epic](/quest/m0/telemetry/README.md)'s wire-contract order, land the lookup/upload request and response shapes in `quest/core` alongside `kixel.quest`'s `quest/m0/task-cache.md` before sending them here.
- Send the m0 digest unchanged: it covers the dev shell's derivation, run script, environment, report paths, OS and CPU, the tasks run first, and Git blob ids under paths from the repository root, so two checkouts of the same content on the same toolchain agree.
- Keep `--no-cache` and `cache = false` bypassing the remote cache as they bypass the local one.
- Fail loud on remote lookup or upload errors instead of silently running everything uncached (callers opt out explicitly with `--no-cache`).

Tests: against a mocked Kixel Quest, a protected OIDC run uploads a miss's pass and a second host's run takes it; the outer runner verify/upload path rejects a mismatched digest or unverified candidate metadata and uploads verified exit-0 passes with its scoped runner token without exposing that token to candidate subprocesses; a `quest login` bearer token reads hits for readable repositories without uploading; a private repository's lookups/uploads stay isolated from public ones; and a failed lookup fails the run instead of quietly running everything.

## Waiting

- kixel-ai/kixel.quest: the task-result lookup and upload endpoints its `quest/m0/task-cache.md` plans (authenticating protected GitHub Actions OIDC writes, outer scoped queue-runner tokens, and `quest login` / anonymous read-only hits); check that quest file is gone and the endpoints are documented.

## Required

- [A cached task pass covers the environment the task ran with](/quest/m0/ci/task-cache-environment.md) - a digest that covers what reaches the task, before other hosts trust it

## Related

- [CI epic](/quest/m0/ci/README.md) - the m0 client half and the merge queue's trust in local passes
- [quest cache push publishes through Kixel Quest with no stored key](/quest/m0/ci/cache-push.md) - shares the GitHub Actions OIDC and runner-credential exchange pattern with Kixel Quest
