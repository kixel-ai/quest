# [S] Delete quest ci run, queue stage-timing uploads, nix-log, and cache-savings telemetry

## Goal

Cut ~750 LoC of CI stage and cache-savings telemetry (`quest ci run`, `ci/nix-log.ts`, `ci/cache-savings.ts`, and `queue-build.yml`/`queue.yml` `stages.jsonl` wiring) while keeping `quest test`, `quest cache serve`/`push`, and `quest ci post` (job status & benchmark points) intact for all active downstream repositories and GitHub Actions workflows.

Non-goals: removing `quest test`, `quest cache serve`, `quest cache push`, or `quest ci post` (actively used across `quest`, `dotfiles`, `moq`, `moq.pro`, `kodecs`, `kixel.ai`, `rind`, and `swole`), or breaking `packages/server` `/ingest/host-metrics` and `/ingest/ci` wire compatibility (`server-skew`).

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` CLI deletion diet, confirmed after review caught `.github/workflows/queue-build.yml:123,129` wrapping install and gate in `quest ci run`): ✅ keep `quest test`, `quest cache`, and `quest ci post`, and delete `quest ci run`, `stages.jsonl` uploads in `queue-build.yml`/`queue.yml`, `nix-log.ts`, and `cache-savings.ts` atomically (rejected: keeping `quest ci run` for `queue-build.yml`; deleting `quest ci post` too; spinning `quest test`/`cache`/`ci` out into a separate repo; stripping task-pass caching from `quest test`).

Implementation:

- **Delete `quest ci run` and remove its `queue-build.yml`/`queue.yml` wiring atomically**:
  - In `.github/workflows/queue-build.yml` (`:123`, `:129`, `:131-137`), run `nix develop --command just install` and `nix develop --command just gate --base "$BASE" --fail-fast` directly without `quest ci run --stage ... --`, and remove the `queue-stages-*` artifact upload step.
  - In `.github/workflows/queue.yml` (`:96` and its stage-artifact download), stop downloading `queue-stages-*` and passing `--stages` to `quest ci post`. Because `queue.yml` calls `queue-build.yml` from `main` and builds `quest-base` from `main`, landing the workflow and CLI deletions in the same PR keeps the PR's own merge-queue candidate on the old pair and switches `main` atomically on landing.
  - Delete `packages/cli/src/ci/ci-run.ts` and `packages/cli/test/ci-run.test.ts`, remove the `run` subcommand from `registerCi` in `packages/cli/src/commands/ci.ts`, and keep `quest ci post` (and its optional `--stages` flag for any external caller, or `stages: []` default) intact for `.github/workflows/platform.yml` and `moq-dev/moq`.
- **Delete `nix-log.ts` & `cache-savings.ts` telemetry**:
  - Delete `packages/cli/src/ci/nix-log.ts`, `packages/cli/src/ci/cache-savings.ts`, and `packages/cli/test/cache-savings.test.ts`.
  - Remove `--log-format internal-json` / `nixLog` parsing and `logCacheSavings` calls from `packages/cli/src/ci/test.ts` and `packages/cli/src/ci/task-cache.ts`, and stop draining `cache-savings` in `packages/cli/src/telemetry/host-logs.ts` (posting `cacheSavings: []` to keep `server-skew` green until [slim-host-metrics-and-sender.md](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) contracts `cacheSavings` off the wire).
- **Docs & tests**:
  - Update `docs/github-actions.md`, `docs/caching.md`, `packages/cli/test/test.test.ts`, and `packages/cli/test/host-logs.test.ts`.
  - Verification: `just check`, `just test`, and `server-skew` pass.

## Related

- [Contract the host-metrics wire to gate runs and admission waits once every sender has upgraded](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - contracts `cacheSavings` off the `/ingest/host-metrics` wire
