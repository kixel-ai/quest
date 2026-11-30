# Speed up the Worker's check, test, preview, and deploy loop

## Goal

`just check` on a typical `src/` edit completes in ~5-15s (with ~90% of integration tests running in ~2-5s in-process beside a slim real `workerd` contract suite), and `just preview`, `scripts/deploy.ts`, and `scripts/smoke.ts` stop paying redundant rebuild, seeding, and polling waits.

Non-goals: dropping D1/DO parity coverage from `just check` or the merge queue.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan`), amended 2026-11-29 after the GitHub-only reset:

- ✅ Two-step plan: first remove redundant work in `just check`, `scripts/skew.ts`, test setup/`expectRebuilt()`, `scripts/preview.ts`, `scripts/deploy.ts`, and `scripts/smoke.ts`; then migrate ~90% of integration tests onto an in-process `bun:sqlite` Workers shim (no `Artifacts` double or `test/hosted.test.ts` migration needed; rejected: waste removal only staying 100% on `workerd`).
- ✅ Keep a slim real `workerd` contract suite in default local `just check` on `src/` edits (rejected: removing `workerd` completely from default local `just check`).
- ✅ Milestone `m0`: slow local checks (~440 CPU-s / >100s wall on `bun vitest run`) burn host CPU and agent turn time on every PR today.

This epic's own work, once every child lands: run paired wall-time and CPU-second measurements on `just check` (typical `src/` edit), `bun vitest run`, `just check --all`, and `just preview` reload latency, comparing against the ~440 CPU-s / >100s wall baseline, and record them in the finishing PR.

## Related

- [Add Worker tasks to the shared gate](/quest/m0/quest-toml.md) - skips unchanged check tasks across runs and queue rebuilds
- [Content-addressed task and test result cache](/quest/m0/task-cache.md) - shares passing task results across hosts
