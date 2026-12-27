# Remediate December 27 security, trust-boundary, and release-gate findings

## Goal

Close the verified P0/P1 security, trust-boundary, release-safety, and CLI/server regressions surfaced by the December 27 audit of recent `main` landings, and revert the highest-risk overreach (`#2600` arbitrary generated-path carryover, `#2714` telemetry-driven cross-host replay, `#2705`/`#2754` `candidate-b` parallel bisection, and `#2769` `quest run`, `[recipes]`, and `quest fmt --check` worktree copying) so `main` and releases enforce Quest's own invariants again.

Non-goals: duplicating already-tracked work ([`emit-orchestrator-accepted-by.md`](/quest/m1/emit-orchestrator-accepted-by.md), [`clickhouse-compaction-partitions-ttls-and-mvs.md`](/quest/m1/scaling/clickhouse-compaction-partitions-ttls-and-mvs.md), or `#2824`'s test-temp fixture fix), altering `packages/cli/src/review/models.ts`'s active Astra routing before the 4pm quota reset, or modifying downstream repositories.

## Plan

Decided 2026-12-27 (maintainer, `/quest-plan` of December 27 audit):

- ✅ Revert both `#2600`'s `allowGenerated` arbitrary-edit carryover in `base-merge.ts` (keeping `quest-land`'s verified `Regeneration` carryover) and `#2714`'s telemetry-driven cross-host review replay, recording a superseding decision in `docs/decisions/` (rejected: hardening `#2714` in place; hardening `#2600`'s `allowGenerated` in place).
- ✅ Keep `BREAKING`, `plan_override`, `pivot`, and destructive migrations auto-landable under `[repo] decisions = "orchestrator"` (syncing `packages/cli/assets/AGENTS.md` and injecting pre-production breaking-changes-welcome context when set), while closing `review.ts:482`'s fail-closed contributor check, blocking `trust_boundary` in `--orchestrator` accept, and enforcing `agent_rules` inside `quest-land` (`queue_tick`) (rejected: blocking `BREAKING`/migrations under `decisions = "orchestrator"`; omitting context injection; renaming the setting).
- ✅ Revert `#2705` + `#2754` (`candidate-b` parallel two-half bisection) back to serial bisection in `packages/land/src/land-queue.ts` (rejected: rewriting `ownPass()` around parameterized dual slots).
- ✅ Revert `#2769` (`quest run`, `[recipes]`, and `quest fmt --check` worktree copying), and keep the mise and task cache key fixes scoped to extending `quest.toml`'s `cache` field to `"local" | "remote" | true | false` (defaulting `toolchain = "mise"` to `"local"` and Nix to `"remote"`), tightening `mise-problem.ts` and `--explain-key`, skipping remote caching for `linux/armv7`, and stopping `~/.cargo/config.toml` from hashing into non-Cargo tasks (amended 2026-12-27 per [2026-12-27-scope-reset-and-routing-config.md](/docs/decisions/2026-12-27-scope-reset-and-routing-config.md)).
- ✅ Gate `.github/workflows/release.yml` on zero open `quest/*/red/*.md` suites (with an explicit manual override), track the deployed server floor via a `server-deployed` git tag updated on deploy (falling back to the latest `v*` tag locally, extending `server-skew` to `GET`, response schemas, and admission/status contracts), and add targeted Windows CI gating on Windows-sensitive paths until fleet CI lands (rejected: keeping releases ungated on red suites; a hand-maintained floor file on `main`; live `/api/health` queries in `check-skew.ts`; keeping Windows nightly-only).
