# [M] Honor each remote host's own writer ladders in quest next --hosts

## Goal

Publish each host's resolved `writers`, `writerStarts`, `advice`, and writer-A/B draw flag (`draws.writer`) in `quest admit --probe`, resolve candidate dispatch models and `routeCommand` per host in `quest next --hosts` / `quest admit --rank` / `quest next --apply`, and emit the resolved picked `model` explicitly on `rankedHost` and `applyOutput.dispatches[]` so coordinators stop indexing coordinator-side `item.models[entry]`.

Non-goals: changing how local `models.json` files are authored or validated, or altering reviewer readiness checks beyond keeping per-host ladders consistent.

## Plan

Decided 2027-01-02 (orchestrator, `/quest-import` triage): ✅ publish each host's resolved `writers`, `writerStarts`, `advice`, and `drawsWriter` from `quest admit --probe`, resolve per-host ladders inside `place()`, and emit the picked `model` explicitly on `rankedHost` and `applyOutput.dispatches[]` alongside 0-based `entry` (rejected: only filtering coordinator `item.models` to entries present in remote `writers`, which ignores remote ordering, remote-only models, and remote `writerStarts`; keeping `entry` as an index into coordinator `item.models`, which breaks whenever a remote `models.json` names a model absent from the coordinator; keeping coordinator-only writer ladders, which dispatches excluded or unsigned-in harnesses to heterogeneous hosts).

- **Expand `hostProbeOutput` with fleet-skew compatibility (`packages/cli/src/ci/probe.ts:13-64`, `packages/cli/src/review/models-config.ts:26-73`, `packages/cli/src/review/models.ts:103-118`, `packages/cli/src/pr/fleet.ts:224-233`):**
  - Export reusable ladder schemas from `models-config.ts` (`bySize(ranked)` for `writers`/`advice`, `bySize(starting)` for `writerStarts`) and include optional `writers`, `writerStarts`, `advice`, and `drawsWriter` (`ladders().draws.writer`) on `hostProbeOutput` and `hostProbe()`.
  - Keep all four fields optional in `readable()` (`fleet.ts:224-233`) and `place()` so coordinators cleanly fall back to coordinator-resolved `item.models` when probing older remote hosts during rolling fleet upgrades (expand-contract).
- **Preserve inputs needed for per-host ladder resolution (`packages/cli/src/pr/next/action.ts:70-112`, `packages/cli/src/pr/next/plan.ts:105-153`, `packages/cli/src/pr/fleet.ts:179-221`, `packages/cli/src/pr/writers.ts:13-24`, `packages/cli/src/review/models.ts:187-229`):**
  - Preserve `role` (`QUEST_ROLES`) on `dispatch_iterate` in `action.ts:96` and `plan.ts:119-134` (currently dropped after calling `iterateWriters`).
  - Extend `rankInput.work` in `quest admit --rank` (`fleet.ts:179-221`) with optional `quest` (path, needed for `drawStart` / `drawExperiment` hashing on `dispatch_start`), `role` (defaulting to `"code"`), and `cleared` (boolean, needed to keep cleared starts out of writer A/B enrollment, matching `plan.ts:144`).
  - Factor pure per-host model-resolution helpers alongside `questWriters()` (`models.ts:207-230`) and `iterateWriters()` (`writers.ts:13-24`) accepting explicit `{ writers, starts, advice, draws }` ladders so `place()` (`fleet.ts:371-421`) resolves each candidate host's own model list for:
    - `dispatch_start`: host's `advice[size]` when `role === "advice"`, else host's `writerStarts[size]` (hashed on `item.quest`) + `writers[size]`, else writer A/B when `!item.cleared && hostDrawsWriter`, else host's `writers[size]`;
    - `dispatch_iterate`: host's `advice[size]` when `role === "advice"`, else host's `writers[size]`, keeping PR `arm`/`cohort` attribution only when the host draws writer A/Bs (`hostDrawsWriter`);
    - `dispatch_review`: host's `reviews[size].models` (falling back to `REVIEWS[size].models` / `item.models` when absent).
  - Settle `arm`, `cohort`, and `--excluded` in `routeWork()` (`packages/cli/src/pr/next/route.ts:62-70`) per candidate host when remote `drawsWriter` (or custom `writers`/`writerStarts`) differs from the coordinator's (e.g., emitting `--excluded <cohort>` on a start dispatched to a host that opted out of writer A/B even if the coordinator drew an arm).
  - Keep `probe === null` (unprobed host) falling back to `item.models[0]`.
- **Emit picked `model` explicitly (`packages/cli/src/pr/fleet.ts:49-62`, `packages/cli/src/pr/next/apply.ts:29-37,220-245`):**
  - Add `model` (`{ harness, model, effort }`, reusing `model` from `review/models.ts`) to `rankedHost` (`fleet.ts:49-62`) and `applyOutput.dispatches[]` (`apply.ts:29-37`), populated from the candidate host's picked entry (`apply.ts:230-245`).
  - Keep 0-based `entry` as the fallback depth on that host's own resolved list (preserving host ranking by `ready`, then `entry`, then quota headroom in `fleet.ts:495-513`) and construct `routeCommand` with `--passed` entries from that host's own skipped entries.
- **Docs and coordinator skill updates:**
  - Update `docs/routing.md:94-96` (currently documents coordinator-side writer ranking), `docs/gate.md:301,332-345` (`--probe` output and `--rank` input fields), and `docs/pull-requests/next.md:155-190,276` (`fleet.ranked[]` and `dispatches[]` use `model`, not `item.models[entry]`).
  - Update `packages/cli/assets/skills/run.md:13` from `item.models[entry]` to the dispatch's explicit `model` (note: editing `packages/cli/assets/` triggers `agent_rules` on the implementation PR and requires a maintainer merge pick).
- **Tests (`packages/cli/test/next-fleet.test.ts`, `packages/cli/test/next-apply.test.ts`):**
  - Add schema and behavior tests covering:
    - Remote host whose `models.json` omits the coordinator's primary harness (e.g., coordinator leads with `agy`, remote `writers.S` lists only Codex and Claude) picks Codex with `entry: 0`, explicit `model`, and matching `routeCommand` with no `--passed` for `agy`;
    - Remote `writerStarts` splits, remote `advice` ladders on both `dispatch_start` and `dispatch_iterate` (preserving `role`), and remote `reviews` on `dispatch_review`;
    - Divergent `drawsWriter` between coordinator and remote host settling `arm`/`cohort`/`--excluded` in `routeCommand`;
    - Fleet-skew compatibility when an older remote probe omits `writers`/`writerStarts`/`advice`/`drawsWriter` (falls back cleanly to coordinator `item.models`);
    - `quest admit --rank` with `quest`/`role`/`cleared` and `quest next --apply` emitting `dispatches[].model`.
- **Verification:**
  - Run `just fast` and `just gate` (including `docs` and `test-packages`).

## Closes

- [kixel-ai/quest#3173](https://github.com/kixel-ai/quest/issues/3173) - quest next --hosts ignores a remote host's own writers list

## Related

- [Fix quest models --route --passed lead ordering and slim quest-core experiments](/quest/m1/fix-models-route-lead-ordering.md) - related writer-routing lead ordering and experiment plumbing
- [Replace Windows Codex runtime release scraper with setup-time PATH and session-native readiness](/quest/m1/windows-setup-codex-and-session-readiness.md) - related host readiness and probe work
- [Update coordinator and review skills for --settle and readOnly --review-hosts](/quest/m1/update-coordinator-skills-post-rollout.md) - sibling coordinator skill update quest
