# [S] Spike: evaluate Buildkite vs staying on GitHub Actions for multi-platform CI

## Goal

Run a time-boxed, read-only + lightweight-trial evaluation comparing **Buildkite** (self-hosted outbound pull-based agents across `linux/aarch64`, `linux/x86_64`, `linux/armv7`, `macos/aarch64`, and `windows/x86_64` with dynamic pipeline generation from `quest.toml`, artifact handoff, hosted log viewer, and native GitHub Check Runs) against **staying on our existing self-hosted GitHub Actions runners**, and deliver a clear adopt-vs-stay recommendation without building any custom CI scheduler or worker daemon.

Non-goals: building a custom CI scheduler, worker daemon, or R2 log viewer (cancelled in [2026-12-27-scope-reset-and-routing-config.md](/docs/decisions/2026-12-27-scope-reset-and-routing-config.md)), cutting over any production repository, or migrating release publishing (`release-plz`, npm OIDC, Nix cache OIDC) off GitHub Actions.

## Plan

Decided 2026-12-27 (maintainer, `/quest-plan` scope reset; see [2026-12-27-scope-reset-and-routing-config.md](/docs/decisions/2026-12-27-scope-reset-and-routing-config.md)):

- ✅ Drop custom fleet CI (`quest worker` + custom scheduler + R2 log viewer) and evaluate off-the-shelf Buildkite against staying on GitHub Actions before taking on any CI runner migration (rejected: building custom fleet CI inside `quest`; skipping any evaluation of alternatives to GHA self-hosted runners).

Evaluation criteria (report findings and recommendation in the PR body / a decision record proposal):

1. **Dispatch & queue latency:** Measure or compare Buildkite dynamic pipeline upload + agent pickup latency on `linux/aarch64`, `macos/aarch64`, and `windows/x86_64` against current 7-day GitHub Actions queue baselines (100s Linux queue, 407–764s Windows).
2. **Multi-platform & security boundary:** Verify how `quest-land` triggers Buildkite builds on `quest-queue/<base>/candidate`, how pure `quest.toml` + `git diff` dynamic pipeline generation runs without executing candidate code on credentialed hosts, cross-host artifact handoff (`buildkite-agent artifact upload/download`), `linux/armv7` via `setarch linux32` on `aarch64`, and public vs private repo log visibility & secret isolation.
3. **Cost, licensing & operational burden:** Compare Buildkite pricing for Kixel's public (`moq-dev`, `kixel-ai`) and private repos against current GHA self-hosted runner maintenance and hosted-runner minutes, including single-maintainer seat count and agent upgrade/systemd overhead.
4. **Go / no-go decision:** Present a crisp recommendation (stay on GHA vs migrate queue/nightly runs to Buildkite) with concrete migration effort if "adopt" wins; delete this quest once the recommendation is recorded.

## Role

- advice

## Related

- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - remains on GitHub Actions regardless of this spike's outcome until explicitly migrated
- [Gate releases on red suites, pin server-skew to deployed baseline, and add targeted Windows CI](/quest/m0/audit-remediation/release-skew-and-windows-gates.md) - covers immediate Windows CI gating on GHA
