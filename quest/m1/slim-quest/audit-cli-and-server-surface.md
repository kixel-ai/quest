# [M] Audit and prune unconsumed CLI commands, flags, and server endpoints/dashboards

## Goal

Execute [VISION.md](/VISION.md)'s *"Shrink CLI and server surface"* bet by auditing Quest's 36 top-level CLI commands (`packages/cli/src/main.ts`), 16 `quest pr *` subcommands, unconsumed flags, and `packages/server/`'s 12,481 LOC (14 dashboard pages, 13 query modules, 12 ingest endpoints) against actual skill, workflow, and ClickHouse usage—deleting dead or redundant local CLI surfaces directly and pruning unconsumed server endpoints, views, and dashboard pages via expand-contract where deployed boundaries apply (`AGENTS.md`).

Non-goals: weakening the external `/quest-run` compatibility floor (`init`, `setup`, `check`, `unblocked`, `next`, `start`, `review`, `gate`, `pr`, `vision`, `context`, `skill`, `mv`, `rm`), breaking `quest gate <cmd>` callers, or removing active ClickHouse visibility tables (`sessions`, `review_runs`, `v_escaped_bugs`, `v_landed`, `host_gate_runs`).

## Plan

Decided 2027-01-01 (maintainer, `/quest-plan` backlog audit): ✅ add a dedicated CLI and server surface-pruning quest in `m1/slim-quest/` after `slim-host-metrics-and-sender.md` and `#3000` settle, fulfilling [m1/cli-redesign/README.md](/quest/m1/cli-redesign/README.md)'s promise to collapse overlapping commands and [VISION.md](/VISION.md)'s mandate to continuously shrink CLI and server footprint.

- **Evidence-first usage inventory:**
  - Inventory every top-level command in `packages/cli/src/main.ts`, every `quest pr *` and `quest records *` subcommand, and deprecated flags (such as `--settle-afk` once `back.md` rolls over) against `packages/cli/assets/skills/`, `.github/workflows/`, `scripts/release/lifecycle-check.ts`, `docs/`, and downstream repositories (`docs/ecosystem.md` / `AGENTS.md`). Inspect low-usage or overlapping commands (`quest waiting`, overlapping `quest pr` view/status/body subcommands, legacy flags) while respecting verified callers (e.g. `quest unblocked` in `scripts/release/lifecycle-check.ts:123-126` and `docs/getting-started.md:96`, `quest changed` in `docs/ci.md:512`).
  - Inventory every endpoint in `packages/server/src/endpoints/`, every dashboard page/query/UI bundle in `packages/server/dashboards/` (`14` pages, `4,626` LOC), and every ClickHouse view in `packages/server/migrations/views/` against live traffic/queries and retired features.
- **Prune and collapse cleanly:**
  - Delete clearly dead internal helpers, unconsumed flags, dead server queries/views, and unused dashboard pages directly (using `server-skew` / expand-contract for any deployed wire endpoint or ClickHouse drop per `AGENTS.md`).
  - For any public CLI command removal, command collapse, or user-facing dashboard page deletion that affects external `/quest-run` users or maintainer workflows, settle via `## Decisions` (escalating irreversible/uncertain removals to the maintainer rather than silently dropping user-facing commands).
  - Keep `llms.txt`, `docs/`, and `scripts/docs.test.ts` strictly in sync with the pruned surface.
- **Verification:**
  - Report exact before/after CLI command count, server endpoint/page count, and production LOC across `packages/cli/src/` and `packages/server/` in `## Validation`.
  - Run `just gate`.

## Required

- [Contract the host-metrics wire to gate runs and admission waits once slim senders roll out](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - finishes the in-flight server/dashboard contraction first
- [Simplify run and yolo skills onto quest next --apply](/quest/m1/cli-redesign/simplify-coordinator-skills.md) - settles post-`--apply` skill command usage before pruning CLI commands
