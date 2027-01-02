# [M] Move governance guards into protected policy directories with a mechanical boundary test

## Goal

Complete the move phase of consolidating governance, policy, and trust-boundary enforcement code into `packages/{core,github,cli,land}/src/policy/` once deployed `quest` and `quest-land` binaries already enforce those `INSTRUCTIONS` directory globs (added in `/quest/m0/consolidate-governance-policy-boundaries.md`), and enforce the boundary mechanically with an import-graph test so future refactors cannot leak governance checks outside protected paths.

Non-goals: dropping the legacy individual file entries from `INSTRUCTIONS` in the move PR itself (keep them harmlessly until a separate post-move cleanup once no open PR branched before the move still names the old paths).

## Plan

Decided 2027-01-02 (maintainer, `/quest-plan` PR audit): ✅ move governance/policy guards into protected `policy/` directories with a mechanical boundary test, split after `/quest/m0/consolidate-governance-policy-boundaries.md` per `AGENTS.md`'s expand-contract rule so older `quest`/`quest-land` binaries never see an unprotected `policy/` path during rollout.

- **Move governance/policy modules into `packages/*/src/policy/`:**
  - Move policy and governance-enforcement modules (`pr-policy`, `pr-body-policy`, PR-body governance readers, `manifest-decisions`, `land-pick`, `checkBodyWrite`/`allowGovernanceBypass`, `requireUserAsked`, `landing-gates`, `land-gates`, `review-trust`, `signal-gates`, `permission`, and hook/trust entrypoints where clean) into `packages/{core,github,cli,land}/src/policy/`, updating internal imports and package exports cleanly with zero permanent compat shims.
- **Mechanical boundary test:**
  - Add a test in `scripts/boundaries.test.ts` (or a dedicated policy-boundary test) that parses imports of every module under `packages/*/src/policy/` (and `packages/cli/src/quest/hooks/`) and fails if any protected module imports non-type governance/trust logic from outside protected `INSTRUCTIONS` paths (with a minimal explicit allowlist for pure generic utilities like `toml.ts`, `forge.ts`, `client.ts` primitives).
- **Keep legacy individual `INSTRUCTIONS` entries intact during the move:**
  - Leave the superseded individual file paths in `INSTRUCTIONS` in this PR so any open PR branched before the move (whose diff still names old paths and would otherwise evade `agent_rules` while Git rename detection applies the edit to `policy/`) stays guarded; file a tiny follow-up issue to drop the old paths once no open PR references them.
- **Governance & verification:**
  - Editing `INSTRUCTIONS` and protected policy modules trips `agent_rules` and requires a maintainer `--pick`.
  - Run `just gate`.

## Required

- [Harden INSTRUCTIONS trust boundaries, expand policy/ globs, and guard all repo security keys](/quest/m0/consolidate-governance-policy-boundaries.md) - lands the `packages/*/src/policy/` globs in `INSTRUCTIONS` first

## Waiting

- kixel-ai/quest: fleet hosts and `quest-land` run a release containing the `packages/*/src/policy/` globs in `INSTRUCTIONS` (verify `git show <deployed-tag>:packages/core/src/paths.ts` includes `packages/core/src/policy/`)
