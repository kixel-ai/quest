# [M] Emit multi-experiment routing from CLI and launch Claude review pilots

## Goal

Wire `packages/cli` to draw writer, reviewer, and breaker assignments from the shared `@kixel-ai/quest-core` experiment registry, emit `routing.experiments` on uploaded `SessionRecord`s (removing `"experiments"` from `Unsent` in `packages/server/test/wire.ts`), and launch the two 25% Claude review pilots (`claude-ask` across `XS`–`XL`, and `xl-opus-xhigh` on `XL`).

Non-goals: changing server ingest or `#models/experiments` UI (owned by [registry-and-ingest.md](/quest/m1/experiments/registry-and-ingest.md) and [dashboard-ui.md](/quest/m1/experiments/dashboard-ui.md)), or dropping legacy scalar `arm`/`cohort` fields before older servers/readers stop using them.

## Plan

Decided 2026-12-15 (maintainer, `/quest-plan`): ✅ launch `claude-ask` (25% across `XS`–`XL`, control = `/code-review` native + `resume`, treatment = direct `reviewer.ask` with `reviewPrompt(opening.full, "schema")`) and `xl-opus-xhigh` (25% on `XL` review level, control = `opus("high")`, treatment = `opus("xhigh")`) alongside migrating `COHORTS`, `reviewShift`, and `breakerPilot` onto the shared registry (rejected: `claude-ask` on `XS`–`M` only; skipping `xl-opus-xhigh` pilot permanently).

Implementation guidance:

- Add the two active reviewer experiments to `packages/core/src/core/experiments.ts`:
  - `claude-ask`: surface `"reviewer"`, sizes `["XS", "S", "M", "L", "XL"]`, `hashPrefix: "claude-ask"`, control `"A"`, ordered `[{ arm: "B", share: 64, label: "direct ask" }, { arm: "A", share: 192, label: "/code-review" }]`.
  - `xl-opus-xhigh`: surface `"reviewer"`, sizes `["XL"]`, `hashPrefix: "xl-opus-xhigh"`, control `"A"`, ordered `[{ arm: "B", share: 64, label: "opus xhigh" }, { arm: "A", share: 192, label: "opus high" }]`.
- Wire `packages/cli/src/models.ts`, `packages/cli/src/review.ts`, `packages/cli/src/break.ts`, `packages/cli/src/route-command.ts`, and `packages/cli/src/send.ts`:
  - Replace ad-hoc `drawArm`, `reviewShift`, and `breakerPilot` hash logic with `drawExperiment` from `@kixel-ai/quest-core/core`.
  - In `review.ts`:
    - Draw `review-shift` from the registry (`down` / `nominal` / `up`) for the PR key.
    - When seating Claude at effective review level `XL` (nominal `XL` plus `L` shifted up via `review-shift`, with no explicit `--harness` / `--effort` override), draw `xl-opus-xhigh` for the PR key; arm `"B"` upgrades the Claude seat to `opus("xhigh")`, arm `"A"` keeps `opus("high")`.
    - On an initial whole-change Claude review (`"full" in opening`), draw `claude-ask` for the PR key (when a PR key is present); arm `"B"` skips `reviewer.review` (`/code-review`) and runs single-turn `reviewer.ask` with `reviewPrompt(opening.full, "schema")` (same path Codex and Antigravity take). Re-reviews (`later`) and crosschecks already use `ask` and are unchanged.
    - Record all drawn review experiments (`review-shift`, `claude-ask` on Claude seats, `xl-opus-xhigh` when enrolled at effective `XL`, plus `breaker: "breaker" | "control"` on `L`–`XL` PRs so both breaker arms are recorded even when `quest break` skips control PRs) in `routing.experiments` on the queued reviewing session record.
  - In `route-command.ts` / writer hooks: emit `routing.experiments` alongside legacy `(arm, cohort)` so existing writer consumers stay green during transition.
  - In `break.ts`: draw `breaker` from the registry and record `routing.experiments = { breaker: "breaker" }` on breaking sessions (superseding [adversarial-breaker/README.md](/quest/m1/adversarial-breaker/README.md)'s no-wire-field note while preserving byte-identical hash enrollment for [adversarial-breaker/readout.md](/quest/m1/adversarial-breaker/readout.md)).
- Remove `"experiments"` from `Unsent["records"]` in `packages/server/test/wire.ts` and verify `server-skew` passes.

Tests: unit and fake-CLI review tests in `test/review.test.ts`, `test/review-rounds.test.ts`, `test/review-checkouts.test.ts`, `test/break.test.ts`, and `test/send.test.ts` verifying deterministic 75/25 draws, `claude-ask` arm B calling `ask` instead of `/code-review`, `xl-opus-xhigh` arm B running `opus("xhigh")` only on XL, and multi-experiment `routing.experiments` round-tripping through `send` and `server-skew`.

## Required

- [Verify server accepts multi-experiment session telemetry before CLI emits it](/quest/m1/experiments/rollout.md) - ensures deployed server accepts `routing.experiments` before CLI emits it

## Related

- [Render writer, reviewer, and breaker experiments in #models/experiments](/quest/m1/experiments/dashboard-ui.md) - surfaces live results in the UI
- [Read out Claude review pilots (claude-ask and xl-opus-xhigh)](/quest/m1/experiments/claude-review-readout.md) - evaluates both pilots once mature
