# [M] Content-addressed task and test result cache

## Goal

Kixel Quest serves a content-addressed task and test result cache backed by Backblaze B2 (with strict public/private isolation and zero cross-reads) keyed by `(visibility, scope, task, os, arch, input_digest)`, where `input_digest` hashes the Nix `devShell` store path, task command, declared env vars, and resolved input files (including per-crate closures from `cargo metadata --locked` for Rust workspaces).

Trusted runs (`main`, `nightly`, `release`, and outer trusted runner uploads after the outer runner independently verifies a merge-queue candidate's task digests and observes each task pass inside an isolated sandbox) write passing task/crate outcomes and their JUnit payloads; subsequent local dev/agent runs, merge queue candidate rebuilds after unrelated landings, and on-demand `release` gates skip every unchanged task or crate in milliseconds and replay the cached pass and JUnit output. Tasks declaring `cache = false` (smoke tests, live network/interop suites, benchmarks, flake reproductions, RPC skew checks, artifact generators) never skip.

## Plan

Decided 2026-11-26 (maintainer, `/quest-plan`, see the [CI epic](/quest/m1/ci/README.md)):

- ✅ Add Layer 3 content-addressed task/test result skipping on top of the B2 Nix binary cache and B2 `mbx` Rust cache, using Nix's pinned `devShell` store path as the exact toolchain hash and `cargo metadata --locked` to hash Rust crates individually so unchanged crates never re-run tests (rejected: stopping at git-diff `BASE` path filtering, which cannot reuse passes across rebases, queue rebuilds, hosts, or `main -> release` gates).
- ✅ Strict public/private isolation: public repos read and write only `tasks-public` (only trusted runs write, never untrusted runs or forks); private repos read and write only `tasks-private` with zero cross-reads from `tasks-public`.

Amended 2026-11-28 (maintainer, `/quest-plan`):

- ✅ **Pull from `m1/ci/` into `m0`** ahead of [Hosts](/quest/m1/host.md) and [Native Linux CI runner](/quest/m1/ci/runner.md) so cross-host CI and local dev caching pays off immediately instead of waiting for T3 turn-off (rejected: keeping remote task caching gated on `m1/host.md`).
- ✅ **Authentication and result integrity in `m0`:** trusted writes authenticate via GitHub Actions OIDC on protected post-landing refs (`main`, `nightly`, and `release` from trusted events, matching `src/mbx.ts` and `src/nix.ts`) AND a scoped trusted runner token held only by the outer trusted host/runner process on our self-hosted Linux queue runners (never injected into a candidate PR's environment or container, and never granted to `quest-queue/**` candidate OIDC jobs whose scripts run unmerged PR code). Before uploading any candidate pass, run candidate-controlled dependency and toolchain resolution (such as `nix develop` and `cargo metadata`, whose `flake.nix` `shellHook` is unmerged code) inside a separate credential-free sandbox controlled by the trusted runner, then have the outer process independently verify the task identity and `input_digest` against the immutable candidate commit and publish only exit-0 outcomes it directly observed for those verified inputs (never trusting candidate-reported task names or digests, and never executing candidate dev shells in the credential-holding outer process; otherwise defer candidate uploads to protected post-landing runs). Reads use a `quest login` bearer token (read-only for repositories the person can read, never write) or anonymous/OIDC read-only for `tasks-public` (rejected: GitHub Actions OIDC only for writes in `m0`; waiting on `m1/ci/runner.md` for `tasks-private` writes). When [Native Linux CI runner](/quest/m1/ci/runner.md) lands in `m1`, it extends the write exchange to accept dispatched `quest host` runner credentials under the same outer-runner isolation and digest-verification invariants.

Implementation notes:

- Expose lookup and upload endpoints on `kixel.quest` (or presigned B2 URLs minted by the Worker after authenticating the OIDC token, outer trusted queue-runner token, or `quest login` bearer token) so callers never hold raw cross-repo B2 write keys.
- Agree the lookup and upload shapes in `quest/core` alongside this work. Deploy the Worker endpoints before the [quest run client](https://github.com/kixel-ai/quest/blob/main/quest/m0/ci/task-cache-remote.md) sends either request.
- Create `tasks-public` and `tasks-private` B2 buckets (with lifecycle expiry matching `nix-public-ci`) and scoped Worker secrets, strictly separating public and private reads/writes.
- Record cache hit rate and estimated saved CPU/wall seconds in the factory metrics view so `/factory` shows how much CI time task skipping saves and flags tasks with poor hit rates.
- Include an explicit `--no-cache` / rerun bypass so flake investigations and manual dispatches always re-execute when asked.

Tests: against a local Worker and mocked B2 store, verify a protected OIDC `main` run and an outer scoped queue-runner token store passing crate/task digests; a `quest-queue/**` candidate OIDC token is refused for writes (read-only); an unrelated edit to crate B skips crate A's test task with a cache hit while running crate B; a toolchain bump in `flake.lock` changes the `devShell` store path and invalidates hits; a task with `cache = false` always executes; a `quest login` bearer token can read hits for readable repos but cannot write; and a private repo's lookup never reads `tasks-public` and never writes outside `tasks-private`.

## Related

- [Adopt quest.toml and content-addressed task caching in kixel.quest](/quest/m0/quest-toml.md) - uses this cache on `kixel.quest` itself
- [Native Linux CI runner](/quest/m1/ci/runner.md) - later extends write auth to dispatched `quest host` runner credentials
- [Unified Nix-backed CI, caching, and release pipeline](/quest/m1/ci/README.md) - the full `m1` CI epic
