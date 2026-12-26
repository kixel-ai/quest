# [M] Spike direct fleet CI execution with central scheduler and pull-based workers

## Goal

Validate direct fleet CI execution end-to-end in a time-boxed spike before building the full production scheduler and retiring self-hosted GitHub Actions runners:

1. Prototype a minimal central scheduler (running beside `quest-land`) and an outbound pull-based `quest worker` daemon over Tailscale that advertises `{os, arch, capabilities, visibility}`, leases jobs by priority, fetches candidate commits pushed to a protected ref on GitHub (accelerated via local git mirrors/bundles over Tailscale), runs `quest test` inside the host's credential-free sandbox, uploads a redacted log, and reports a native GitHub Check Run (`checks: write`) on the candidate's pushed `head_sha`. Run the `linux/armv7` leg using the standard 64-bit `aarch64-linux` `quest` binary on an AArch32-capable 64-bit ARM host (`setarch linux32 true`), requiring no 32-bit Bun build.
2. Prove four critical behaviors on real hardware across all five platforms (`linux/aarch64`, `linux/x86_64`, `linux/armv7`, `macos/aarch64`, `windows/x86_64`):
   - **Safe planning & cache skip:** the credentialed scheduler runs ONLY pure `quest.toml` + `git diff` path/platform filtering (never executing candidate `flake.nix` or `shellHook`) to skip unaffected platforms in <10ms without waking workers, while each leased credential-free target worker computes exact platform digests (`nix`/`mise`/CPU features) and hits the remote task cache without re-running unchanged tasks.
   - **End-to-end latency vs GitHub Actions:** compare dispatch + checkout + warm execution (and worker cache-hit) wall time on `kixel-ai/quest` (and one multi-arch Rust consumer) against current GitHub Actions queue builds.
   - **Cross-host artifact handoff:** cross-compile an `armv7` test binary on a `linux/aarch64` worker and execute it natively on the AArch32-capable `linux/armv7` worker with zero emulation.
   - **Failure ergonomics & fault recovery:** verify inline redacted failure excerpts in GitHub Check Run output (bounded under 65 KiB), clean lease expiry when a worker dies/reboots mid-job, and zero leakage of host credentials from inside the worker sandbox.
3. Record observed numbers, protocol refinements, and a clear go/no-go recommendation in [fleet-ci-scheduler-and-workers.md](/quest/m0/ci/fleet-ci-scheduler-and-workers.md) (without leaving throwaway prototype code merged on `main`).

Non-goals: cutting over any production repository's required checks, retiring existing GitHub Actions runner groups, deploying R2 log buckets (owned by [ci-log-storage-and-viewer.md](/quest/m0/ci/ci-log-storage-and-viewer.md)), or adding scheduled nightly/promotion orchestration (owned by [fleet-ci-schedules-and-retire-gha.md](/quest/m0/ci/fleet-ci-schedules-and-retire-gha.md)).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` of hardware-native fleet CI and `just` replacement):

- ✅ Validate direct fleet execution (central scheduler + outbound pull-based `quest worker` daemons over Tailscale + native GitHub Check Runs + cross-host artifact handoff) via a measured spike before full production build and GHA self-hosted runner retirement (rejected: keeping GitHub Actions self-hosted runners permanently; building the full production scheduler without measuring real dispatch latency, cross-host artifact transfer, and failure UX first; pushing jobs over inbound SSH into worker sandboxes).

Implementation guidance:

1. **Throwaway prototype in a worktree (no production cutover):**
   - Build a minimal HTTP+long-poll coordinator in Bun (`POST /workers/lease`, `POST /jobs/:id/heartbeat`, `POST /jobs/:id/complete`, `PUT/GET /artifacts/:id`) with bearer-token auth and a minimal 64-bit `quest worker` loop running on `linux/aarch64` (including AArch32-capable hosts advertising `linux/armv7`), `linux/x86_64`, `macos/aarch64`, and `windows/x86_64`.
   - Keep candidate commits pushed to a protected ref on GitHub so `POST /repos/:owner/:repo/check-runs` and `PATCH .../check-runs/:id` succeed on the exact `head_sha` (reporting an informational non-required check context like `Quest CI spike / <platform>`), while serving git packs/bundles over Tailscale for fast worker checkouts.
   - Enforce zero candidate code execution on the scheduler: only parse `quest.toml` and `git diff --name-only` on the scheduler; run all Nix/`mise`/`cargo metadata`/task-cache digests strictly inside the leased credential-free worker sandbox.
2. **Measurements to collect and record:**
   - Scheduler path-filtering latency (<10ms) and scheduler-to-worker dispatch + git mirror checkout + worker cache-hit overhead (p50/p95 ms) on `linux/aarch64`, `linux/x86_64`, `linux/armv7`, `macos/aarch64`, and `windows/x86_64`.
   - Warm `kixel-ai/quest` gate build wall time on `linux/aarch64` and native Windows/macOS wall time compared to current 7-day GHA baselines (100s Linux queue, 407–764s hosted Windows).
   - Cross-host `linux/aarch64 -> linux/armv7` artifact bundle size, transfer latency over Tailscale, and native AArch32 execution time vs compiling directly on the 4-core AArch32 host.
   - Worker crash recovery time (kill a worker mid-task and verify lease expiration, clean temp-dir teardown on restart, and safe requeue).
   - Check Run readability on GitHub UI when a task fails (redacted tail, ANSI stripping, link target).
3. **Deliverable:**
   - Commit the measured report and protocol spec adjustments into [fleet-ci-scheduler-and-workers.md](/quest/m0/ci/fleet-ci-scheduler-and-workers.md) (deleting the spike quest once merged, keeping any reusable protocol types only if clean and tested, never merging half-baked daemon code).

### Remaining proofs before closing

- [ ] Obtain a scoped GitHub App credential with `checks:write`, publish a
  Check Run on the pushed `head_sha`, and verify candidate-ref ordering and
  required-check behavior.
- [ ] Repair producer-before-consumer artifact publication, then verify ARMv7
  lease expiry requeues the same immutable job after a worker crash.
- [ ] Profile the production-shaped planner until the `moq` path-filter p95 is
  below 10 ms.
- [ ] Repeat the macOS worker run with a sandbox that permits Quest cleanup.
- [ ] Measure dispatch, checkout, warm execution, and worker cache-hit latency
  for `kixel-ai/quest` and one multi-arch Rust consumer against the current
  GitHub Actions baseline.
- [ ] Complete real native `linux/x86_64` and `windows/x86_64` worker runs in
  the five-platform matrix.
- [ ] Prove a worker crash and clean lease re-lease, including temp-directory
  teardown.
- [ ] Run the credential-leak probe and inspect a real redacted Check Run
  excerpt under GitHub's size limit.
- [ ] Measure native ARMv7 compile time against the cross-compiled artifact
  handoff.

## Related

- [Add multi-arch platforms, composable includes, artifact handoff, and static platform planning to quest.toml](/quest/m0/ci/multi-arch-manifest-and-artifacts.md) - defines the manifest fields the production scheduler consumes
- [Ship central fleet CI scheduler and pull-based workers](/quest/m0/ci/fleet-ci-scheduler-and-workers.md) - gated on this spike's measurements and protocol refinements
- [Add R2 CI log storage, redaction, and kixel.quest log viewer](/quest/m0/ci/ci-log-storage-and-viewer.md) - builds production log storage in parallel

## Waiting

- Maintainer (action): Provide a scoped GitHub App credential with `checks:write`
  and rerun the candidate Check Run on the pushed `head_sha`. The current
  informational publication was rejected with HTTP 403, so Check Run ordering
  and required-check behavior remain unproven.
- Maintainer (action): Provide a macOS worker sandbox that permits Quest's
  cleanup process probe or an equivalent supported cleanup path. The current
  run failed at `/bin/ps` with `EPERM` after the tests started.

The spike quest stays open until every remaining proof above is complete and
the report records a production go/no-go decision.
