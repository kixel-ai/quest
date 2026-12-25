# [S] Drop TTY theme, quest advisories, offline review --head, and move backfills to scripts

## Goal

Cut ~1,950 LoC of zero-caller CLI features and TTY formatting from the shipped `quest` binary: delete `sys/theme.ts`, `quest advisories`, and `quest review --head` (keeping `readiness()` for `quest gate admit --probe`), and move one-off ClickHouse backfill flags (`--reprice-incomplete`, `--resend-missing`) out of `quest records flush` into ad-hoc `scripts/`.

Non-goals: removing `readiness()` / `reviewerEntries()` in `packages/cli/src/review/host.ts` (needed by [coordinator-fleet-scheduling.md](/quest/m0/coordinator-fleet-scheduling.md)) or removing `quest records flush` itself.

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` CLI deletion diet): ✅ delete `theme.ts`, `quest advisories`, and `quest review --head` (keeping `readiness()`), and move `reprice.ts`/`resend.ts` backfills out of the shipped CLI into `scripts/` (rejected: keeping `quest advisories`; keeping `review --head`; keeping all four in the CLI).

Implementation:

- **Delete TTY quest-log theme**:
  - Delete `packages/cli/src/sys/theme.ts` and `packages/cli/test/theme.test.ts`; remove `Theme`/`Terminal`/`detect` plumbing from `packages/cli/src/bin.ts`, `packages/cli/src/commands/cli.ts`, `commands/quest.ts`, `commands/install.ts`, and `test/fixture.ts` so CLI output is one uniform agent-first plain format everywhere.
- **Delete `quest advisories`**:
  - Delete `packages/cli/src/pr/advisories.ts`, `packages/cli/test/advisories.test.ts`, and `registerAdvisories` in `packages/cli/src/commands/pr.ts` and `main.ts`; remove its doc section from `docs/pull-requests.md`.
- **Delete offline `quest review --head`**:
  - Delete `reviewRange`, `RangeOptions`, `RangeReview`, and `rangeLines` from `packages/cli/src/review/host.ts` (`:86-225`) and the `--head` flag handling in `packages/cli/src/commands/review.ts` (`:212-215,263-283`), retaining `readiness()`, `reviewerEntries()`, `unavailable()`, and `--reviewers` (which [coordinator-fleet-scheduling.md](/quest/m0/coordinator-fleet-scheduling.md) reuses for `quest gate admit --probe`).
- **Move ClickHouse backfills out of the shipped binary**:
  - Remove `--reprice-incomplete`, `--resend-missing`, `--since`, and `--dry-run` from `quest records flush` in `packages/cli/src/commands/telemetry.ts` (`:199-256`) and `flush.ts`.
  - Move `packages/cli/src/telemetry/reprice.ts` and `packages/cli/src/telemetry/resend.ts` (or a thin standalone runner calling them) under `scripts/` for manual operator backfills so the shipped CLI binary drops ClickHouse query coupling from `flush`. Update `scripts/release/lifecycle-check.ts` if it invoked `--resend-missing --dry-run` (replacing it with a direct price-catalog or `quest records flush --help` check).
- **Tests & docs**:
  - Update `packages/cli/test/review-host.test.ts`, `packages/cli/test/send.test.ts` (`:3459-3712`), `packages/cli/test/cli.test.ts`, `docs/telemetry.md`, `docs/review.md`, and `docs/pull-requests.md`.
  - Verification: `just check`, `just test`, and `lifecycle-bin` pass.

## Related

- [Add fleet host probing, reviewer readiness, and routeCommand to quest next](/quest/m0/coordinator-fleet-scheduling.md) - reuses `readiness()` from `review/host.ts`
