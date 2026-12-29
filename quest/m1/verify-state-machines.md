# [M] Model-check Quest's core state machines and add fast-check property suites

## Goal

Install `fast-check` in the workspace (honoring `packages/cli/assets/context/ts.md:5`) and add pure breadth-first state-machine model checks and `fast-check` property suites covering Quest's three highest-risk non-review state machines: (1) quest DAG validation and `--fix` (`packages/core/src/rules.ts`, `packages/cli/src/quest/move.ts`), (2) PR landing/triage policy (`packages/core/src/pr-policy.ts`), and (3) merge-queue scheduling, batching, failure/restore, and recovery (`packages/land/src/land-queue.ts`, `land-watch*.ts`).

Non-goals: rewriting `packages/cli/src/review/` (its `RoundRecord[]` reducer and property tests are tracked in [#2939](https://github.com/kixel-ai/quest/pull/2939)), fuzzing the shell parser (tracked in [Fuzz quest hook shell parser differentially against bash and pwsh](/quest/m1/fuzz-hook-shell-parser.md)), or adding flaky time-dependent stress tests.

## Plan

Decided 2026-12-29 (maintainer, `/quest-plan` after `VISION.md`/`AGENTS.md` audit):

- ✅ Dogfood `fast-check` and exhaustive BFS state-machine model checking across Quest's core engines to directly attack the #1 and #2 fleet escape classes (`41.5%` combined: state accounting `22.7%` and missed transitions/wakes `18.8%` in [Mistake audit](/quest/m1/mistake-audit.md)).

### 1. Workspace setup

- Add `fast-check` to root `package.json` `devDependencies` (refreshing `bun.lock`) so every package test suite can import it with deterministic shrinking and reproducible seed reporting.

### 2. Quest DAG & `--fix` property suite (`packages/core/test/`, `packages/cli/test/`)

- Write `fast-check` arbitraries generating arbitrary quest trees (milestones, nested epics, sized/unsized `README.md`s, `Required`/`Related`/`Closes` links, `Waiting`/`Scheduled`/`Hosts`/`Role` sections, off-level headings, cycles, milestone inversions, and deleted targets).
- Prove core invariants across generated trees:
  - **Independent graph oracle:** `check()` reports a cycle iff the directed dependency + epic-containment graph contains a cycle under a standalone Tarjan/DFS reference implementation, and reports every milestone inversion and dangling link with zero false negatives.
  - **`--fix` idempotency & monotonicity:** running `fix` twice yields byte-identical files (`fix(fix(tree)) === fix(tree)`), never introduces new `check()` findings that were absent before fixing, and removes every dangling link to finished quests/milestones.
  - **Readiness soundness:** `unblocked()` never emits a quest with an unsatisfied `Required`, an active epic gate, a future `Scheduled` date, or an open `Waiting` item.

### 3. PR policy cross-mode property suite (`packages/core/test/pr-policy.test.ts`)

- Extend the existing small cartesian product (`pr-policy.test.ts`) with a `fast-check` arbitrary over the full `TriageFacts` / `EnqueueFacts` / `LandFacts` space (author write access, holds, abandoned holds, review coverage, `askFirst` subsets, `decisions_pending`, `agent_rules`, `quest_drop`, `destructive_migration`, `orchestratorDecisions`, `landPick`, `landingStopped`, and `autoMerge`/`mergeQueue` states).
- Prove across thousands of generated states:
  - **Mode nesting:** any PR accepted by `triage` (`merge_candidate`) or `cli_auto_enqueue` (`land`, sans `awaiting_pick`) is accepted by `auto_land`, and any PR accepted by `auto_land` is accepted by `manual_land`.
  - **Fail-closed safety:** untrusted contributor PRs never auto-land without a current `security_pass clear` and human pick; `agent_rules`, `trust_boundary`, `irreversible`, `destructive_migration`, and `quest_drop` never auto-land even when `orchestratorDecisions === true`.
  - **`idleReason` agreement:** `triage().idleReason === idleReason(facts)` for every generated input.

### 4. `packages/land` BFS state-machine model check (`packages/land/test/`)

- Factor or wrap the pure queue/batch/watch transition kernel (idle → picking → building candidate → fast-forward / drop / retry / repair / restore / runner-circuit-breaker) into a deterministic step reducer and run an exhaustive breadth-first state-space exploration over bounded PR sets (e.g., 2–3 PRs with concurrent head moves, conflicts, transient runner faults, manual dequeues, and queue-restore failures).
- Assert on every reachable state:
  - No PR is fast-forwarded without passing its current head's required gates (`unreviewed`, `security_pass`, `agent_rules`, `destructive_migration`, `quest_drop`).
  - No dropped pick is silently lost without either requeuing, recording `landing-stopped`, or handing back.
  - A `restore_refused` head never re-enters repair/review until the branch leaves the unlanded commit.
  - Runner circuit breaker trips cleanly after 2 distinct PR setup faults within 30 minutes and never deadlocks already-in-flight requeues.

### Verification

- Every property/model-check test uses a fixed default seed (printing the failing seed and shrunk counterexample on failure) and runs inside `just gate` within normal test budgets.
- Run `just gate`.

## Required

- [Harden destructive-migration landing gates, agent_rules coverage, and VISION/AGENTS doc checks](/quest/m0/harden-land-and-agent-rules-gates.md) - adds `destructive_migration` to `triage`, `auto_land`, and `queue_tick` proved by the `pr-policy` and `packages/land` suites

## Related

- [Fuzz quest hook shell parser differentially against bash and pwsh](/quest/m1/fuzz-hook-shell-parser.md) - companion `fast-check` differential fuzzer for `quest hook`
- [Mistake audit](/quest/m1/mistake-audit.md) - weekly escape breakdown showing state accounting and missed transitions dominate escapes
