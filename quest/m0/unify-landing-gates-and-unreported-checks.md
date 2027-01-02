# [S] Unify evaluatePr unpicked-landing gates and unreported-check handling

## Goal

Eliminate landing-mode drift across `cli_auto_enqueue` (`quest pr ready`), `triage` (`quest next --apply`), and `auto_land` (`quest pr land`) by deriving all three from one shared unpicked-landing gate set in `packages/core/src/pr-policy.ts`:

- Implement `#3121`'s settled Maintainer Option 1: report `checks_unreported` (and respect pending optional checks) in `triage` and `auto_land` whenever the base branch has a workflow that runs on pull requests, while letting genuinely no-CI repositories continue to auto-land cleanly.
- Enforce `[repo] auto_merge = false` (`optOut`) and `changes_requested` in `auto_land` (`packages/cli/src/pr/land-flow.ts:169,509-519` and `packages/core/src/pr-policy.ts:643-664`), closing the direct `quest pr land` bypass on opt-out repos and unapproved `CHANGES_REQUESTED` PRs.
- Strengthen `packages/core/test/pr-policy-model.test.ts:456-470` to prove bidirectional consistency on every shared gate across `cli_auto_enqueue`, `triage`, and `auto_land`.

Non-goals: reorganizing `INSTRUCTIONS` directories (handled in `/quest/m0/consolidate-governance-policy-boundaries.md`) or changing `queue_tick` merge-queue behavior beyond keeping it consistent with shared gates.

## Plan

Decided 2027-01-01 (maintainer, [kixel-ai/quest#3121](https://github.com/kixel-ai/quest/issues/3121)): ✅ Option 1 — `quest next` reports `checks_unreported` too and waits when the base has a workflow that runs on pull requests, while a repository with no CI still lands on its own (rejected: applying `quest pr ready`'s unconditional refusal everywhere, which blocks no-CI repos; documenting that `quest next --apply` ignores unreported checks).

Amended 2027-01-02 (maintainer, `/quest-plan` PR audit): ✅ derive `cli_auto_enqueue`, `triage`, and `auto_land` from one shared unpicked-landing gate table and also enforce `optOut` (`[repo] auto_merge = false`) and `changes_requested` in `auto_land` (rejected: patching `triage` alone while leaving `auto_land` divergent).

- **Shared check-expectation policy (`packages/core/src/pr-policy.ts` + workflow inspection):**
  - Centralize the workflow-aware check-expectation calculation ("is a PR check expected on this exact head?") for `triage` (`quest next` / `quest next --apply`) and `auto_land` (`quest pr land`), while explicitly preserving `cli_auto_enqueue` (`quest pr ready`)'s stricter unconditional `checks_unreported` refusal (`packages/core/src/pr-policy.ts:763-773`, `docs/pull-requests/own.md:206`) as a documented per-mode delta so repositories using external CI apps (such as Buildkite without GitHub workflow files) are not silently loosened on `quest pr ready`.
  - Distinguish required checks, pending optional checks, PR-triggered workflows on base (excluding merge-group-only and manual-only workflows), and genuinely no-CI repositories. Match workflow `paths` / `paths-ignore` filters against the PR's changed files and `types` against the PR event (extending `packages/cli/src/pr/next/checks.ts:26-40`): wait on `checks_unreported` in `triage`/`auto_land` when a PR workflow is definitely expected to trigger for this PR's files/event, and treat undecidable `maybe` workflows (e.g. complex/unmatched filters) as non-blocking rather than deadlocking docs-only PRs forever.
  - Pass live check state (`pending`, `passed`, `expectsPrChecks`), `autoMergeOptOut`, and `changes_requested` into `landFacts()` in `packages/cli/src/pr/land-flow.ts` (re-reading exact head/check/protection state at apply time and failing closed if stale or moved).
- **Single unpicked-landing gate table + bidirectional model check:**
  - Factor the shared unpicked-landing gates in `packages/core/src/pr-policy.ts` so `cli_auto_enqueue`, `triage` merge-candidate readiness, and `auto_land` share one list with only explicit, documented per-mode deltas.
  - Extend `packages/core/test/pr-policy-model.test.ts` to assert bidirectional consistency for every shared gate across all three modes.
  - Add fake-GitHub tests covering no CI, configured PR workflow with unreported checks, path-filtered PR workflow skipped by a docs-only PR, optional pending checks, merge-group-only workflow, `optOut`, and `changes_requested` on `quest pr land` and `quest next --apply`.
- **Governance & verification:**
  - Editing `packages/core/src/pr-policy.ts` trips `agent_rules` and requires a maintainer `--pick`.
  - Run `just gate`.

## Closes

- [kixel-ai/quest#3121](https://github.com/kixel-ai/quest/issues/3121) - `quest next --apply` merges a head with no checks yet, where `quest pr ready` holds back

## Related

- [Consolidate governance guards into protected policy directories and guard all `[repo]` keys](/quest/m0/consolidate-governance-policy-boundaries.md) - sibling trust-boundary quest
