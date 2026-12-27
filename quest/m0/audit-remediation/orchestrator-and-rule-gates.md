# [S] Harden orchestrator decision boundaries and enforce agent_rules in quest-land

## Goal

Keep `BREAKING`, `plan_override`, `pivot`, and destructive migrations auto-landable under `[repo] decisions = "orchestrator"` (and inject pre-production breaking-changes-welcome context when set), while closing the fail-closed contributor check and `trust_boundary` gap in `quest review accept --orchestrator`, syncing `packages/cli/assets/AGENTS.md:77`, and enforcing `agent_rules` inside `quest-land` so stale host CLIs cannot land unapproved rule edits (`#2803`, `#2740`, `#2788`).

Non-goals: emitting `acceptedBy: "orchestrator"` from `record.ts` (already tracked in [`emit-orchestrator-accepted-by.md`](/quest/m1/emit-orchestrator-accepted-by.md)), renaming `[repo] decisions`, or duplicating deterministic `quest next` triage work in [`deterministic-next-gates.md`](/quest/m1/orchestrator/deterministic-next-gates.md).

## Plan

Decided 2026-12-27 (maintainer, `/quest-plan` of December 27 audit): ✅ keep `BREAKING`, `plan_override`, `pivot`, and destructive migrations auto-landable under `[repo] decisions = "orchestrator"` (updating `packages/cli/assets/AGENTS.md:77` to match and injecting pre-production breaking-changes-welcome context when configured), while fixing `review.ts:482`'s fail-closed contributor check, blocking `trust_boundary` in `--orchestrator` accept, and enforcing `agent_rules` inside `quest-land` (`queue_tick`) (rejected: blocking `BREAKING`/migrations under `decisions = "orchestrator"`; omitting context injection; renaming the setting).

Implementation:
- **Fail-closed `--orchestrator` review acceptance (`packages/cli/src/review/review.ts:482,568`):**
  - Replace `if (contributor !== null)` at `review.ts:482` with a fail-closed check requiring verified writer access (`if (!author || !author.writer)`), matching line 513.
  - Refuse `--orchestrator` acceptance when the reviewed head tripped `askFirst: ["trust_boundary"]` (in addition to `Security pass:` findings, guarded paths, `quest.toml`, and `instructionReason`).
- **Enforce `agent_rules` in `quest-land` via head-pinned manual pick marker (`packages/github/src/land-markers.ts`, `packages/cli/src/pr/land.ts`, `packages/core/src/pr-policy.ts:409-424`, `packages/land/src/land-queue.ts`):**
  - Close the `#2788` loophole where an outdated host CLI landed an edit to `packages/cli/assets/skills/import.md` 7.5 hours after `#2740` because `LAND_ORDER.queue_tick` and `manual_land` omit `agent_rules`, and `quest-land` reads only `autoMergeRequest { enabledAt commitBody }` (where manual and `--auto` picks currently look identical, while `Maintainer decision:` comments trip `signal`).
  - Extend `pin(head, ...)` in `packages/github/src/land-markers.ts` and `enqueue()` in `packages/cli/src/pr/land.ts` so a **manual** `quest pr land` (without `--auto`, and never `quest pr ready`) writes a durable, head-bound manual-pick marker (e.g. `<!-- quest land: manual-pick -->`) alongside the pinned head SHA in `autoMergeRequest.commitBody`.
  - Parse that marker in `quest-land` (`packages/land/src/land-queue.ts`) and enforce `agent_rules` in `queue_tick` (`packages/core/src/pr-policy.ts`): refuse any PR whose diff matches `instructionReason(paths)` unless its active `autoMergeRequest.commitBody` pins the exact head **and** carries the manual-pick marker (failing closed on older CLIs until upgraded, with a clear refusal telling the maintainer to pick with `quest pr land` directly).
- **Sync `assets/AGENTS.md` and inject pre-production context (`packages/cli/assets/AGENTS.md:77`, `packages/cli/src/quest/hooks/` / `packages/cli/src/commands/context.ts`):**
  - Update `packages/cli/assets/AGENTS.md:77` (`## Merge picks`) so it matches `pr-policy.ts`: under `[repo] decisions = "orchestrator"`, only `trust_boundary`, `agent_rules`, and `ask_human` gates require human sign-off; `BREAKING`, `plan_override`, `pivot`, and schema changes are allowed without blocking the maintainer.
  - When a repository's `quest.toml` sets `[repo] decisions = "orchestrator"`, inject a concise one-line pre-production context note (via `quest context` / SessionStart hook injection) telling agents that breaking changes, clean refactors, and direct schema changes are encouraged rather than avoided with shims.
- **Verification:**
  - Unit tests in `packages/cli/test/review-accept.test.ts`, `packages/core/test/pr-policy.test.ts`, `packages/land/test/`, and hook/context tests covering: missing `author` failing closed on `--orchestrator` accept, `trust_boundary` blocking `--orchestrator` accept, `quest-land` refusing unapproved `agent_rules` edits and accepting maintainer-picked ones, and context injection when `decisions = "orchestrator"` is set vs unset.
  - Run `just check` and `just test`.

## Related

- [Emit acceptedBy = "orchestrator" on accepted review uploads](/quest/m1/emit-orchestrator-accepted-by.md) - telemetry emission once server deploys
- [Honor review askFirst and close remaining mechanical judge gates in quest next](/quest/m1/orchestrator/deterministic-next-gates.md) - touches `packages/core/src/pr-policy.ts`
