# [L] Ship central fleet CI scheduler and outbound pull-based quest workers

## Goal

### Spike evidence (2026-12-25)

This spike is blocked before a production go/no-go. The claimed worktree contains
the scheduler and worker protocol requirements described below, but no central scheduler,
`quest worker` daemon, protected candidate-ref run, or GitHub Check Run harness
exists to exercise. I did not turn this report into a throwaway implementation,
and no claim about end-to-end fleet behavior is made from the measurements below.

### Host inventory

The following probes were run from the claimed worktree over the configured SSH
and Tailscale paths. They establish which hosts are available for a follow-up
run, but they are not scheduler measurements.

| Target | Observed platform | Result relevant to the spike |
| --- | --- | --- |
| `desktop` | `linux/x86_64` | Local implementation host, available for pure planning work |
| `azure-arm` | `linux/aarch64` | `setarch linux32 true` fails with `Invalid argument`; this host cannot prove the required AArch32 leg |
| `kixtop` | `macos/aarch64` | Reachable over Tailscale, with the native arm64 Quest installation |
| `mini` | `macos/aarch64` | Reachable over Tailscale, with the native arm64 Quest installation |
| `windows` | `windows/x86_64` | Reachable over Tailscale, with the native x86_64 Quest installation |

No reachable AArch32-capable ARM host was found. The five-platform matrix is
therefore incomplete even before the scheduler and worker protocol are run.

### Disposable harness measurements

I also ran a disposable Python HTTP harness from `.tmp/fleet-spike` and removed
it before handoff. It implemented only bearer-authenticated registration,
priority leasing, SHA-256 artifact upload/download, and a pure TOML/path
selection loop. It did not run a candidate command, evaluate a flake, create a
GitHub Check Run, or stand in for the production scheduler.

The in-process portions were run through `quest gate`. The remote rows were
exploratory runs from the desktop to reachable hosts over SSH and Tailscale.
The gate sandbox correctly refused remote networking, so these rows are not
evidence that a gated worker can reach the scheduler yet.

| Measurement | Samples | Median | p95 | Notes |
| --- | ---: | ---: | ---: | --- |
| Pure manifest/path planning | 1,000 | 0.0055 ms | 0.0058 ms | seven tasks selected, no candidate execution |
| Local register + priority lease | 5 | 0.99 ms | 1.54 ms | loopback HTTP, bearer auth |
| `linux/aarch64` register + lease | 5 | 448.6 ms | 498.7 ms | SSH startup dominates, no AArch32 claim |
| `macos/aarch64` register + lease | 5 | 267.2 ms | 326.0 ms | SSH startup dominates |
| `windows/x86_64` register + lease | 5 | 416.9 ms | 448.7 ms | SSH startup dominates |
| 128 KiB artifact upload + download + digest | 1 | 0.68 ms | — | loopback HTTP, SHA-256 verified |

These lease rows are transport smoke tests, not CI dispatch latency. They omit
git mirror checkout, task-cache lookup, `quest test`, Check Run publication,
heartbeat expiry, and worker sandbox setup. The artifact row exercises digest
verification only, not a cross-host transfer.

### Reference planning measurement

As a baseline for the eventual scheduler's pure planning budget, I ran the
existing read-only query 21 times in the claimed worktree:

```text
quest test --query --tier gate --base main --os linux --os macos --os windows
```

The process-level wall-time median was **164.164 ms** and p95 was **167.921 ms**
with zero selected tasks. This command is the current CLI query, not the planned
`quest.toml` plus `git diff` scheduler endpoint, so it does not satisfy the
spike's `<10 ms` scheduler criterion. It does provide a reproducible baseline
that the scheduler must beat without evaluating a candidate flake, shell hook,
`mise`, or `cargo metadata`.

### Required follow-up measurements

The next run must execute on all five native targets after the missing AArch32
host and a disposable scheduler/worker harness are provisioned. It must capture
the scheduler path-filter p50/p95, lease-to-cache-hit p50/p95, protected-ref to
Check Run ordering, artifact SHA-256 transfer and native execution, crash
re-lease time, redacted excerpt size, and a credential leak probe. Until those
records exist, the production scheduler remains **no-go**. The recommended
sequence is to provision the AArch32-capable host first, then run the harness
against synthetic jobs before any `quest-land` integration or required-check
cutover.

### Protocol refinements from the blocked run

- Reject worker registration when an advertised `linux/armv7` platform does not
  pass `setarch linux32 true` at startup. A plain `linux/aarch64` worker must not
  silently claim the AArch32 leg.
- Keep the scheduler's planning input to an allow-listed manifest projection and
  `git diff --name-only`. The scheduler must emit the selected task set and an
  explicit skip reason before creating a lease.
- Bind every lease and GitHub Check Run to the pushed candidate `head_sha`, and
  refuse completion for a different SHA. A worker crash must expire the lease
  and requeue the same immutable job rather than creating a second candidate.
- Make artifact handoff content-addressed with a declared size limit and SHA-256
  verification before extraction. Corruption must fail the consumer loudly.
- Redact logs before persistence and cap the Check Run summary below GitHub's
  65 KiB limit. The full log link must not be required to understand the failing
  task and must never expose worker credentials.

Replace self-hosted GitHub Actions runners for merge-queue execution with a central fleet CI scheduler and outbound pull-based `quest worker` daemons over Tailscale (`packages/land`, `packages/cli`, `packages/protocol`), driving all five native platforms (`linux/aarch64`, `linux/x86_64`, `linux/armv7`, `macos/aarch64`, `windows/x86_64`) plus GPU capabilities directly from `quest.toml`:

- **Central fleet CI scheduler:**
  - Runs as one service beside `quest-land`, managing a single global priority queue across all repositories (`main` gate > `stable` release-gate > `nightly` > `weekly`) with per-repo fairness so one busy repo cannot starve others.
  - Plans each run from the candidate tree's `quest.toml` using **strictly pure manifest parsing (`loadQuestManifest`) and git-diff path/platform filtering** — never executing Nix, `shellHook`, `mise`, `cargo metadata`, or any candidate code on the credentialed scheduler — immediately skipping unaffected platforms without waking workers.
  - Orchestrates cross-host task DAGs: schedules producer tasks on fast hosts (e.g., cross-compiling `armv7` on `linux/aarch64`), stages declared `outputs` artifacts (over Tailscale HTTP or R2), and dispatches dependent consumer tasks natively on target hardware (`linux/armv7`, `macos/aarch64`, `windows/x86_64`, GPU hosts) with zero emulation.
  - Publishes per-platform GitHub Check Runs (`Quest CI / <os>-<arch>`) on the candidate commit's pushed `head_sha` with inline redacted failure excerpts and `https://kixel.quest/ci/logs/<id>` links (`checks: write`), and ingests structured CI runs, stages, JUnit results, and Bencher metrics directly into `kixel.quest` (eliminating separate GitHub Actions `post` jobs).
- **Outbound pull-based `quest worker` daemon (`quest worker`):**
  - Runs inside each host's isolation boundary (Linux container slot, non-signing macOS VM, Windows service account) with zero inbound SSH or listening ports; authenticates outbound to the scheduler with a scoped per-worker bearer token and advertises `{workerId, os, arch, platforms, capabilities, visibility, slots}`.
  - Runs as the standard 64-bit Bun binary on `linux/aarch64`, `linux/x86_64`, `macos/aarch64`, and `windows/x86_64`; an AArch32-capable `aarch64-linux` host (probed via `setarch linux32 true`) runs the 64-bit `aarch64-linux` `quest worker` binary while advertising and natively executing `linux/armv7` tasks (requiring no 32-bit ARM Bun build).
  - Maintains warm bare git mirrors and local build caches (`mbx`, Nix store, `mise`, Bun) per visibility class, fetches candidate commits quickly via the scheduler's Tailscale mirror/bundle endpoint into disposable worktrees, computes target-platform digests (`nix`/`mise`/CPU features) and checks remote task caches **inside the credential-free sandbox** via `quest test` (returning fast cache-hit completions without executing commands when all affected tasks hit), runs misses through `quest gate` with secret redaction and clean temp teardown, uploads artifacts/logs/task-cache passes, and sends heartbeats.
  - Handles graceful drain (finish in-flight lease, stop leasing new work), network blips, and worker crash recovery (lease TTL expiry re-queues the task cleanly and records transient infra faults without falsely blaming the PR).
- **`quest-land` direct execution mode:**
  - Add `--ci-scheduler <url>` to `quest-land` so repositories opted into fleet CI still push each candidate commit to the protected `quest-queue/<base>/candidate` ref on GitHub (so GitHub holds the exact `head_sha` for native Check Runs and commit UI links, with no GitHub Actions queue workflow listening on migrated repos), then submit that candidate directly to the fleet scheduler instead of polling GitHub Actions workflow runs.
  - Preserve every existing `quest-land` safety guarantee: batch-and-bisect on failure/timeout, `[land.generated]` credential-free regeneration, empty-epic pruning, contributor `security-pass clear` verification and `--refuse-forks`, `## Caused by` checks, `quest queue` status check, and landing fast-forward safety.
  - Keep legacy GitHub Actions queue mode working unchanged for external OSS `quest` adopters and repositories not yet cut over.

Non-goals: moving nightly/weekly schedules and `main -> stable` promotion refreshes into the scheduler or retiring Quest's GHA caller workflows (owned by [fleet-ci-schedules-and-retire-gha.md](/quest/m0/ci/fleet-ci-schedules-and-retire-gha.md)), or host-specific NixOS/macOS/Windows deployment units (tracked in private host-configuration issues).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` of hardware-native fleet CI and `just` replacement; recorded in [2026-12-25-fleet-ci-and-quest-run.md](/docs/decisions/2026-12-25-fleet-ci-and-quest-run.md)):

- ✅ Use one central fleet scheduler with outbound pull-based sandboxed `quest worker` daemons over Tailscale reporting native GitHub Check Runs (rejected: keeping self-hosted GitHub Actions runners with dynamic matrices; hybrid GHA primary + fleet secondary; per-repo inbound SSH/HTTP push from `quest-land`).
- ✅ Make `linux/aarch64` the primary `main` merge-queue platform; run `linux/x86_64`, `linux/armv7`, `macos/aarch64`, and `windows/x86_64` on `main` only for tasks explicitly declaring those platforms at `tier = "gate"` whose paths match, with target workers checking remote task caches inside their sandboxes (rejected: gating every `main` PR on all five platforms; keeping `linux/x86_64` primary; executing candidate `flake.nix` on the credentialed scheduler).
- ✅ Support cross-host task artifact handoff (`outputs` → `after` across platforms) so fast hosts cross-compile and target hardware executes natively with zero `qemu-user`/`binfmt` emulation (rejected: forcing native compilation on every small target host).

Implementation guidance:

1. **Wire protocol (`packages/protocol/src/fleet-ci.ts`):**
   - Define typed schemas for job submission (`submitRun`), worker registration/lease (`WorkerCapabilities` with advertised `platforms` list so an AArch32-capable `aarch64-linux` worker can advertise `linux/armv7`, `TaskLease`, `LeaseHeartbeat`, `TaskCompletion`), artifact staging (`ArtifactRef` with SHA-256 digest and size cap), and run status queries, enforcing strict visibility isolation (`public` workers never lease `private` repo jobs; `private` workers stay isolated per policy).
   - Incorporate any wire/latency findings recorded by [spike-fleet-ci-execution.md](/quest/m0/ci/spike-fleet-ci-execution.md).
2. **Fleet scheduler (`packages/land/src/ci-scheduler.ts` or new `packages/ci` package):**
   - Persist active runs, DAG state, leases, and worker health atomically in its state directory (matching `quest-land`'s atomic state-file pattern) so scheduler restarts resume or cleanly re-lease in-flight work.
   - Plan strictly from pure `loadQuestManifest` + `git diff --name-only` (zero Nix evaluation, zero `shellHook`, zero `cargo metadata` on the credentialed scheduler).
   - Serve git commit bundles or authenticated pack fetches over Tailscale to accelerate worker checkouts alongside the protected `quest-queue/<base>/candidate` ref pushed to GitHub for Check Runs.
   - Run `quest check --no-stubs --base <parent> --branch <head_ref>` per pick on the scheduler using the trusted base binary (pure TypeScript markdown/TOML validation, zero candidate code execution, matching `queue-run`'s `check-picks` guarantee).
   - Publish GitHub Check Runs per `(os, arch)` leg on the pushed candidate `head_sha`, updating status (`queued` → `in_progress` → `completed`) with redacted failure excerpts and `https://kixel.quest/ci/logs/<id>` links from [ci-log-storage-and-viewer.md](/quest/m0/ci/ci-log-storage-and-viewer.md), and post CI run + stage + benchmark metrics straight to `kixel.quest`.
   - Classify worker disconnect / sandbox setup faults as transient infra failures (matching `land-watch-flaky.ts` retry-once-per-pick semantics without blaming the PR).
3. **`quest worker` CLI (`packages/cli/src/commands/worker.ts`, `packages/cli/src/ci/worker.ts`):**
   - Standard 64-bit Bun implementation running on Linux (`aarch64`, `x86_64`), macOS (`aarch64`), and Windows (`x86_64`). When running on `linux/aarch64` with `--platform linux/armv7` (verified at startup via `setarch linux32 true`), executes `linux/armv7` tasks natively without requiring a 32-bit Bun binary.
   - Support `--scheduler <url>`, `--token-file <path>`, `--platform <os/arch>` (repeatable), `--capabilities`, `--visibility`, `--slots <n>`, `--work-dir <path>`, and `SIGTERM`/`SIGINT` graceful drain.
   - Verify SHA-256 on downloaded cross-host artifacts before unpacking into the worktree, run assigned tasks via `quest test --only <task>` inside the sandbox (computing target-platform digests and taking remote task-cache hits before executing commands, with `QUEST_GATE_PRIORITY=1` for merge-queue priority), upload declared `outputs` artifacts, and clean worktree/temp dirs between leases.
4. **`quest-land` integration (`packages/land/src/land-queue.ts`, `packages/land/src/options.ts`):**
   - When `--ci-scheduler` is set, still push the candidate to `quest-queue/<base>/candidate` on GitHub so GitHub holds the exact `head_sha` for Check Runs, then submit the run directly to the scheduler and track completion/cancellation directly instead of polling GitHub Actions workflow runs.
   - Update `docs/merge-queue.md` and add `docs/fleet-ci.md` documenting scheduler setup, zero-candidate-execution security boundary on the scheduler, worker isolation invariants, and direct vs GHA queue modes.
5. **Tests (`packages/land/test/`, `packages/cli/test/`, `tests/e2e/`):**
   - End-to-end deterministic tests with in-process scheduler, fake GitHub API, and multiple simulated workers (`linux/aarch64`, `linux/armv7`, `windows/x86_64`):
     - Pure path filtering skips unaffected platforms with zero worker leases and zero Nix/shell execution on the scheduler.
     - Worker-side target-platform cache hit completes cleanly without executing the task command.
     - Priority preemption (`main` gate leases ahead of `nightly`).
     - Cross-host artifact handoff (producer SHA-256 verified on consumer; corrupted artifact fails loud).
     - Visibility boundary enforcement (`public` worker never receives `private` repo lease).
     - Candidate ref is pushed to GitHub before Check Run creation; worker crash mid-lease expires and retries once cleanly; repeated code failure bisects batch and drops culprit PR with redacted Check Run excerpt and log URL.

## Required

- [Add multi-arch platforms, composable includes, artifact handoff, and static platform planning to quest.toml](/quest/m0/ci/multi-arch-manifest-and-artifacts.md) - manifest platform targeting, artifact declarations, and pure static `--query`
- [Spike direct fleet CI execution](/quest/m0/ci/spike-fleet-ci-execution.md) - validates latency, cross-host handoff, and failure UX before production hardening
- [Add R2 CI log storage, redaction, and kixel.quest log viewer](/quest/m0/ci/ci-log-storage-and-viewer.md) - provides log upload/viewer URLs and redacted Check Run excerpts

## Related

- [Move nightly/weekly schedules and promotion refreshes to fleet CI and retire self-hosted GHA callers](/quest/m0/ci/fleet-ci-schedules-and-retire-gha.md) - adds scheduled runs, promotion refreshes, and caller retirement on top of this scheduler
- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - shares the `main`/`stable` candidate model
