# Buildkite vs GitHub Actions for multi-platform CI

Evaluated 2026-12-27 using live 7-day ClickHouse CI baselines from `kixel.quest` (`v_workflow_jobs`, `workflow_runs`, `ui_queue_timings`), codebase inspection of `packages/land` and `.github/workflows/queue-build.yml`, and Buildkite's current platform, agent, and pricing documentation.

**Recommendation: stay on GitHub Actions (no-go on Buildkite).** Live 7-day data shows self-hosted GitHub Actions pickup latency is already **1–2s p50 (2–3s p95)** across primary merge-queue pools. The slow queues that motivated this spike—~96s average Linux merge-queue wait on `kixel-ai/quest`, 292–2,585s Windows build times, and 25–32 minute p95 macOS queue waits—are caused by merge-queue serialization, cold 4-vCPU GitHub-hosted Windows VMs, and GitHub-hosted macOS pool contention, not by GitHub Actions dispatch overhead. Migrating queue and nightly runs to Buildkite would add a second CI control plane, second agent fleet, and new `quest-land` / `packages/server` integration code (violating the [2026-12-27 scope reset](../decisions/2026-12-27-scope-reset-and-routing-config.md) freeze on internal-infrastructure expansion) while delivering zero cost savings and no pickup-latency win over attaching self-hosted Windows/macOS runners directly to GitHub Actions (which needs only host provisioning, runner-group allowlists, and targeted workflow-label / cache-flag updates, with zero changes to `quest-land` or `packages/server`).

## 1. Dispatch and queue latency (live 7-day baselines)

Queried 2026-12-27 from `kixel.quest` over the trailing 7 days (completed non-skipped jobs where `completed_at >= started_at`):

### Runner pool pickup and execution times

| Pool / Label | Type | Jobs (7d) | Queue p50 | Queue p95 | Run p50 | Run mean | Total min (7d) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `self-hosted,public-linux-arm64` | self-hosted | 1,168 | 1.0s | 2.0s | 50.0s | 92.6s | 1,802.3 |
| `self-hosted,public` | self-hosted | 1,312 | 2.0s | 2.0s | 92.0s | 234.8s | 5,135.2 |
| `self-hosted,Linux,X64,private` | self-hosted | 1,469 | 2.0s | 77.0s | 70.0s | 230.8s | 5,649.5 |
| `self-hosted,public-aarch32` | self-hosted | 40 | 2.0s | 2.2s | 387.0s | 595.3s | 396.9 |
| `self-hosted,public-async` | self-hosted | 983 | 1,027.0s | 17,739.0s | 50.0s | 352.0s | 5,767.5 |
| `ubuntu-24.04-arm` | github-hosted | 2,210 | 5.0s | 286.1s | 328.0s | 493.8s | 18,189.1 |
| `ubuntu-24.04` | github-hosted | 2,491 | 2.0s | 7.5s | 63.0s | 372.6s | 15,468.0 |
| `windows-latest` | github-hosted | 438 | 3.0s | 35.6s | 475.5s | 832.0s | 6,073.4 |
| `windows-2025` | github-hosted | 178 | 2.0s | 3.0s | 112.0s | 160.9s | 477.4 |
| `windows-2022` | github-hosted | 60 | 2.0s | 3.0s | 43.0s | 129.0s | 129.0 |
| `windows-11-arm` | github-hosted | 138 | 2.0s | 3.0s | 98.0s | 249.3s | 573.3 |
| `macos-latest` | github-hosted | 425 | 4.0s | 1,915.2s | 408.0s | 808.5s | 5,726.9 |
| `macos-26` | github-hosted | 151 | 5.0s | 1,489.5s | 376.0s | 750.8s | 1,889.4 |
| `macos-15` | github-hosted | 360 | 3.0s | 157.2s | 101.0s | 384.1s | 2,304.6 |

### Merge-queue dispatch (`workflow_runs.created_at` to `workflow_jobs.started_at`)

| Repository | Queue jobs (7d) | Run-to-start p50 | Run-to-start p95 | Job queue p50 | Job queue p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `kixel-ai/rind` | 834 | 2.0s | 3.0s | 1.0s | 2.0s |
| `moq-dev/moq` | 784 | 2.0s | 3.0s | 2.0s | 2.0s |
| `kixel-ai/quest` | 395 | 2.0s | 3.0s | 1.0s | 2.0s |
| `moq-dev/kodecs` | 190 | 2.0s | 3.0s | 2.0s | 2.0s |
| `moq-dev/studio` | 129 | 2.0s | 3.0s | 2.0s | 2.0s |

### What the numbers mean

- **Linux queue baseline (~96s wait on `kixel-ai/quest`):** `ui_queue_timings` (7d, `main`) records 404 landed / 74 dropped PRs with `avg_wait = 96.0s` (`p50 = 86.8s`, `p95 = 140.0s`) and `avg_build = 136.4s` (`p50 = 131.6s`). Only **2.0s** of that is GHA run-to-start dispatch; the rest is merge-queue serialization waiting on the preceding candidate build, `quest-land`'s 5–10s polling cadence, and build execution (`kixel-ai/quest`'s new `Queue build / Linux` on `public-linux-arm64` runs in `29.5s` p50).
- **Windows baseline (292–2,585s):** GitHub-hosted Windows runners pick up jobs in **2–3s p50**. The slowness is cold 4-vCPU VM execution (`kixel-ai/quest` `Queue build / Windows` on `windows-2022`: `292.5s` p50; `moq-dev/moq` `Nightly`/`Platform`: `1,018–2,185s` p50; `kixel-ai/rind` `nightly`: `2,585.5s` p50).
- **macOS baseline:** GitHub-hosted macOS pools suffer real tail queueing (`macos-latest` p95 `1,915.2s`, `macos-26` p95 `1,489.5s`) in addition to 408s+ cold execution.
- **Pool contention (`public-async`):** The 1,027s p50 / 17,739s p95 queue wait on `self-hosted,public-async` reflects hardware concurrency saturation, which is identical under Buildkite on the same hosts.
- **Buildkite comparison:** `buildkite-agent` polls Buildkite's HTTPS API with randomized jitter, yielding ~1–3s pickup latency when an agent is idle—at best parity with GHA's 1–2s self-hosted pickup. Dynamic pipeline generation (`buildkite-agent pipeline upload`) adds one extra bootstrap job round-trip before fan-out steps start.

## 2. Multi-platform and security boundary

| Dimension | Buildkite (self-hosted agents) | GitHub Actions (self-hosted + hosted) |
| --- | --- | --- |
| **Queue trigger & check reporting** | GitHub App triggers on push to `quest-queue/<base>/candidate`; `cancel_intermediate_builds` cancels superseded pushes on that branch. Reports GitHub Commit Statuses (or GitHub App check runs), which `quest-land` already reads (`packages/land/src/land-queue.ts`). | Native push trigger on `quest-queue/<base>/candidate`; native Check Runs on exact `head_sha`. |
| **`quest-land` integration** | **Major gap.** `quest-land` calls GitHub Actions REST APIs directly to cancel abandoned candidates (`land-queue.ts`), diagnose failures, detect runner mid-step shutdowns, retry `QUEST_TRANSIENT_INFRA:` / Nix / `mbx` errors, trip the 30-minute runner-fault circuit breaker (`land-watch.ts`), and file `quest/<milestone>/red/<suite>.md` PRs from `schedule` run logs (`land-watch-red.ts`). Buildkite requires a second CI-provider backend in `packages/land`. | Already built, tested, and running in production across all managed repositories. |
| **Telemetry (`kixel.quest`)** | Requires new Buildkite webhook ingestion in `packages/server` (or dropping Buildkite jobs from `v_workflow_jobs` / `workflow_runs`). | Native GitHub `workflow_run` / `workflow_job` webhooks plus `quest ci post` OIDC (`id-token: write`). |
| **Dynamic pipeline & untrusted code** | `buildkite-agent pipeline upload` cleanly generates platform fan-out from pure `quest.toml` + `git diff` on a read-only/credential-free bootstrap queue, with cryptographic **Signed Pipelines** + `--no-command-eval` / `--no-local-hooks` preventing tampering. | `.github/workflows/queue-build.yml` pins the workflow itself (`uses: ...@main` + runner-group allowlist at `refs/heads/main`) and builds the `quest check` binary from `job.workflow_sha`, while `quest test --base` handles task-level diff filtering inside the job without YAML generation. Note that optional leg selection (`scripts/queue-build.ts`) currently runs by relative path from the candidate checkout after `queue-run`, so leg selection is candidate-controlled today unless pinned to `main` alongside `quest-base`. |
| **Cross-host artifact handoff** | Native `buildkite-agent artifact upload/download` backed by Buildkite storage or private S3/R2/GCS; faster and more ergonomic than GHA. Signed pipelines do not sign artifacts, so downstream steps must still verify checksums. | `actions/upload-artifact` / `download-artifact` is slower and zip-only, but cross-host handoff is mainly needed for release packaging (which stays on GHA regardless) or `linux/armv7` cross-compile → native-run. |
| **`linux/armv7` via `setarch linux32`** | Supported (either native `linux/arm` Go binary or 64-bit `aarch64` agent wrapping commands in `setarch linux32`). | Already running in production (`self-hosted,public-aarch32`: 40 jobs/7d, 2.0s p50 pickup). |
| **Public vs private logs & secrets** | Per-pipeline `PUBLIC` visibility exposes anonymous read-only logs/artifacts; private pipelines stay restricted. Secrets stay local to self-hosted agents. Splits CI logs across two UIs (Buildkite + GHA). | Single UI, single `gh` CLI surface, and org/repo-scoped runner groups with workflow allowlists. |

## 3. Cost, licensing, and operational burden

### GitHub Actions (current)

- **Self-hosted runners:** **$0/month** control-plane fee for both public and private repositories. GitHub's previously announced $0.002/min private-repo self-hosted platform charge (planned for March 2026) was **postponed indefinitely**.
- **GitHub-hosted runners:** Public repositories (over 99% of Kixel's ~67,000 hosted minutes/week) are **$0/month**. Across Kixel's 5 private repositories, total GitHub-hosted usage in the last 7 days was **90.1 minutes** (~390 min/month), well inside GitHub's included free allowance (2,000–3,000 min/month).
- **Operational burden:** One runner agent stack (`actions/runner`), already provisioned declaratively on NixOS hosts, with one set of workflows, webhooks, and failure-diagnosis code.

### Buildkite

- **Free plan ($0/month):** Up to 5 active users (commit authors who do not log into Buildkite do not consume seats, so a single maintainer is 1 seat), **capped at 10 concurrent self-hosted agents**, 30-day retention, 50 GB artifact storage / 250 GB downloads.
- **Pro plan ($30/active user/month + ~$3.50/extra self-hosted agent/month beyond 10):** A multi-platform fleet spanning `linux/aarch64`, `linux/x86_64`, `linux/armv7`, `macos/aarch64`, `windows/x86_64`, and separate public/private/GPU/async pools easily exceeds 10 concurrent agents, pushing the account off Free onto Pro (or requiring an Open Source plan, which does not cover private commercial repositories).
- **Operational burden:** Strictly higher than staying on GitHub Actions. Because release publishing (`release-plz`, GitHub Releases, npm OIDC, Nix cache OIDC) stays on GHA, adopting Buildkite permanently forces maintaining **two** CI control planes, **two** agent services across 5 OS/arch targets (`actions/runner` + `buildkite-agent`), **two** webhook/telemetry pipelines, and **two** failure-recovery backends in `quest-land`.

## 4. Decision and migration effort (if overridden)

### Recommendation: stay on GitHub Actions

1. **No pickup-latency advantage:** Self-hosted GHA already dispatches in 1–2s p50 (2–3s p95).
2. **Fixes the real bottleneck cheaper:** If Windows build times or macOS hosted queue waits become a bottleneck on merge queues or nightlies, attach self-hosted `windows/x86_64` and `macos/aarch64` GitHub Actions runners (paired with `mise` caching). That still requires provisioning and maintaining those hosts, configuring runner-group allowlists, updating workflow runner labels (currently `windows-runner: windows-2022` in `.github/workflows/queue-build.yml` and `macos-15` / `windows-2022` defaults in `.github/workflows/platform.yml`), and relaxing `platform.yml`'s `--no-cache` flag for Windows once local caching is safe—but it requires **zero** changes to `quest-land` or `packages/server` and avoids dual-CI maintenance.
3. **Aligned with the 2026-12-27 scope reset:** Avoids adding a second CI backend to frozen internal infrastructure (`packages/land` and `packages/server`) and avoids dual-CI operational drag.

### Revisit triggers

Re-evaluate Buildkite only if:
- GitHub reinstates a material per-minute platform fee on private self-hosted runners;
- Kixel requires complex multi-stage cross-host fan-out DAGs that reusable GHA workflows + `quest test` cannot express cleanly; or
- GitHub Actions experiences sustained control-plane dispatch or outage regressions.

### Concrete migration effort (if maintainer chooses "Adopt Buildkite")

Roughly **2–3 weeks** of focused infrastructure work before retiring GHA queue/nightly workflows:
1. **`packages/land` Buildkite backend (~4–5 days):** Add Buildkite REST API support for candidate cancellation, job/step log fetching, transient-infra / shutdown detection, runner-fault circuit breaking, and red nightly `quest/<milestone>/red/<suite>.md` filing.
2. **`packages/server` telemetry (~2–3 days):** Ingest Buildkite `build.finished` / `job.finished` webhooks into ClickHouse alongside `workflow_runs` / `workflow_jobs` so `kixel.quest` visibility does not regress.
3. **Agent fleet & security setup (~3–4 days):** Provision `buildkite-agent` (systemd, `launchd`, Windows Service) across all 5 targets with isolated public/private queues, Signed Pipelines verification keys, `--no-command-eval`, and `setarch linux32` wrapper for `linux/armv7`.
4. **Pipeline generator & downstream cutover (~4–5 days):** Ship a `quest.toml` + `git diff` Buildkite YAML generator, configure GitHub App + branch rulesets, and migrate ~12 downstream repositories' queue and nightly workflows while keeping release/OIDC workflows on GHA.
