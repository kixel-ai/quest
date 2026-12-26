# [L] Ship central fleet CI scheduler and outbound pull-based quest workers

## Goal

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

### Execution spike evidence, 2026-12-25

The disposable harness exercised the candidate `head_sha`
`3ebf2861717d8bd83765a4952f85b84c69ab5451` and was removed after the run. It
did not create a production scheduler or alter the candidate execution boundary.

#### Planner and dispatch measurements

The production-shaped planner parsed `quest.toml`, read `git diff`, and called
`pickTasks` without running candidate code. Across 100 samples, the Quest
candidate measured 8.262 ms median, 9.191 ms p95, and 13.363 ms maximum, with
one sample over the 10 ms budget. The `moq` candidate measured 23.312 ms median,
24.070 ms p95, and 25.475 ms maximum, with all 100 samples over budget. The
earlier in-process path-only loop measured 0.0055 ms median and 0.0058 ms p95,
which is only a lower bound and does not satisfy the real planner requirement.

The worker rows below are six samples per platform. The second number is the
maximum observed value because six samples are too few for a meaningful p95.
Values are milliseconds.

| Target | Lease median / max | Checkout median / max | Result |
| --- | ---: | ---: | --- |
| `linux/x86_64` | 0.99 / 1.54 | — | Loopback register + lease only |
| `linux/aarch64` | 17.97 / 37.46 | 54.24 / 59.27 | Native worker completed |
| `linux/armv7` | 11.60 / 26.64 | 103.07 / 103.71 | Native ELF32 probe completed |
| `macos/aarch64` | 1.66 / 2.93 | 121.31 / 217.80 | Host transport completed |
| `windows/x86_64` | 3.32 / 11.08 | 354.32 / 383.93 | Host transport completed |

These dispatch rows omit a real git mirror checkout, task-cache lookup, and
GitHub Check Run publication. They are transport and worker-protocol evidence,
not a claim about end-to-end merge-queue latency.

#### Native artifact and failure evidence

- The primary ARM64 builder rejected `setarch linux32 true` with `Invalid
  argument`. The dedicated ARMv7 runner passed the personality check and ran a
  340-byte cross-compiled ARM ELF32 probe with SHA-256 verification. Across six
  runs, artifact download was 6.785 ms median and native execution was 1.336 ms
  median. No emulation was used. Registration must check the personality and a
  known ELF32 probe before advertising `linux/armv7`.
- The first producer/consumer attempt leased the ARMv7 consumer before the
  producer published its artifact. The consumer waited for the producer, the
  30-second lease expired, and completion returned HTTP 409. Publish artifacts
  before leasing dependent consumers, and requeue the immutable job after
  expiry.
- GitHub rejected the informational Check Run with HTTP 403 because the
  available credential lacks GitHub App `checks:write` permission. No Check Run
  ordering or required-check behavior is proven.
- The macOS gate reached the tests, then Quest cleanup failed because the
  sandbox denied spawning `/bin/ps` with `EPERM`. Count that run as a failed
  worker setup and fix the sandbox policy before claiming the macOS leg.
- ANSI stripping and secret redaction produced a bounded inline excerpt in the
  disposable harness. The run did not prove a real GitHub Check Run excerpt,
  crash re-lease, or credential-leak probe.

Production fleet CI remains **no-go** until every item in the spike's remaining
proof checklist is complete. The planner budget is missed on `moq`, the Check
Run permission is unavailable, the producer/consumer ordering needs a protocol
repair, and the macOS sandbox run needs to be repeated successfully.

## Required

- [Add multi-arch platforms, composable includes, artifact handoff, and static platform planning to quest.toml](/quest/m0/ci/multi-arch-manifest-and-artifacts.md) - manifest platform targeting, artifact declarations, and pure static `--query`
- [Spike direct fleet CI execution](/quest/m0/ci/spike-fleet-ci-execution.md) - validates latency, cross-host handoff, and failure UX before production hardening
- [Add R2 CI log storage, redaction, and kixel.quest log viewer](/quest/m0/ci/ci-log-storage-and-viewer.md) - provides log upload/viewer URLs and redacted Check Run excerpts

## Related

- [Move nightly/weekly schedules and promotion refreshes to fleet CI and retire self-hosted GHA callers](/quest/m0/ci/fleet-ci-schedules-and-retire-gha.md) - adds scheduled runs, promotion refreshes, and caller retirement on top of this scheduler
- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - shares the `main`/`stable` candidate model
