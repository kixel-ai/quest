# [M] Harden INSTRUCTIONS trust boundaries, expand policy/ globs, and guard all repo security keys

## Goal

Close the live `INSTRUCTIONS` allowlist gaps (`#3116`) and `#3104`'s narrowed `quest.toml` protection immediately while staging the expand phase of moving governance guards into protected `policy/` directories (per `AGENTS.md`'s expand-contract rule, because `INSTRUCTIONS` is compiled into deployed `quest` and `quest-land` binaries):

- **Expand phase for `policy/` globs + immediate gap closure (`packages/core/src/paths.ts`):** Add `packages/core/src/policy/`, `packages/github/src/policy/`, `packages/cli/src/policy/`, and `packages/land/src/policy/` globs to `INSTRUCTIONS` *beside* the existing entries (so older deployed binaries keep protecting existing file paths until the release carrying the new globs rolls out), eliminate duplicate unprotected `allowGovernanceBypass` computation (`packages/cli/src/commands/pr/edit.ts:47` delegating solely to `checkBodyWrite` in `packages/cli/src/pr/body.ts`), and immediately add the remaining unprotected trust-boundary files (`packages/cli/src/pr/body.ts`, `packages/core/src/pr-body.ts`, `packages/cli/src/commands/arguments.ts`, `packages/cli/src/commands/hook.ts`, `packages/core/src/init.ts`, `packages/cli/src/quest/setup.ts`, `packages/cli/src/review/routing.ts`, `packages/cli/src/sys/user-config.ts`, `packages/cli/src/quest/codex-hooks.ts`, `packages/github/src/permission.ts`) to `INSTRUCTIONS`.
- **Guard all `[repo]` autonomy and exemption keys (`packages/core/src/manifest-decisions.ts`):** Protect the explicit key list `decisions`, `review`, `auto_merge`, `merge`, `stable`, and `conventional_titles` on every landing path—leaving routine manifest keys (`cache`, `task_cache`, `invalidate_all`, `shell`) pick-free per `docs/decisions/2026-11-28-decision-and-review-bar.md`—and amend `docs/decisions/2026-11-28-decision-and-review-bar.md` and `docs/pull-requests/own.md:140`.
- **Hold-lock & settlement hardening (`hold-lock.ts`, `writes.ts`):** Enforce `requireWriter()` unconditionally before `contest()` on crash-restart in `packages/cli/src/pr/hold-lock.ts:132-195` (adding non-writer/revoked-writer adversaries in `hold-lock.test.ts`), and re-verify `meta.base.ref` inside `patchBody` in `packages/cli/src/pr/writes.ts:189-196`.

Non-goals: moving existing policy files into `policy/` before fleet binaries carry the `policy/` globs (sequenced in `/quest/m1/move-governance-guards-into-policy-dirs.md`), guarding non-security `[repo]` cache/shell keys, or unifying `evaluatePr` landing modes (`/quest/m0/unify-landing-gates-and-unreported-checks.md`).

## Plan

Decided 2027-01-02 (maintainer, `/quest-plan` PR audit): ✅ consolidate governance/policy guards into protected `policy/` directories with a mechanical boundary test and guard all `[repo]` autonomy/exemption keys in `quest.toml` rather than maintaining only a partial allowlist (rejected: minimal allowlist patch only). Sequenced across expand (this quest) and move+boundary-test (`/quest/m1/move-governance-guards-into-policy-dirs.md`) per `AGENTS.md`'s expand-contract rule so older `quest` / `quest-land` binaries never lose `agent_rules` coverage during rollout.

- **Expand `INSTRUCTIONS` & deduplicate `allowGovernanceBypass` (`packages/core/src/paths.ts`, `packages/cli/src/pr/body.ts`, `packages/cli/src/commands/pr/edit.ts`):**
  - Remove the duplicate `allowGovernanceBypass` computation in `packages/cli/src/commands/pr/edit.ts:47` so `checkBodyWrite()` in `packages/cli/src/pr/body.ts` is the sole authority.
  - Add `packages/{core,github,cli,land}/src/policy/` directory globs to `INSTRUCTIONS` alongside existing entries, and add the currently unprotected trust-boundary files (`pr/body.ts`, `core/src/pr-body.ts`, `commands/arguments.ts`, `commands/hook.ts`, `core/src/init.ts`, `quest/setup.ts`, `review/routing.ts`, `sys/user-config.ts`, `quest/codex-hooks.ts`, `github/src/permission.ts`) so they are immediately guarded before the post-rollout directory move.
- **Explicit `[repo]` security-key protection (`packages/core/src/manifest-decisions.ts`):**
  - Guard the explicit list `decisions`, `review`, `auto_merge`, `merge`, `stable`, and `conventional_titles`—keeping routine keys (`cache`, `task_cache`, `invalidate_all`, `shell`) pick-free—and fail closed on unreadable or malformed manifests.
  - Amend `docs/decisions/2026-11-28-decision-and-review-bar.md` and `docs/pull-requests/own.md:140` to document the expanded `[repo]` security-key set, and extend `manifest-decisions.test.ts` and `pr-policy.test.ts` for all six keys.
- **Hold-lock & settlement hardening (`hold-lock.ts`, `writes.ts`):**
  - Run `requireWriter()` before `contest()` even when resuming a pending local claim in `hold-lock.ts:132-195` so revoked write permission fails fast without posting an orphaned claim comment or polling 5s.
  - Add concurrent non-writer/triage claim comments and revoked-permission restart fault cases to the `fc.scheduler()` concurrency model in `packages/cli/test/hold-lock.test.ts`.
  - Verify `meta.base.ref` inside `patchBody` in `GitHubWrites.settle()` (`packages/cli/src/pr/writes.ts:189-196`) so a concurrent retarget cannot change `orchestrator` eligibility between read and write.
- **Governance & verification:**
  - Editing `INSTRUCTIONS` and protected policy modules trips `agent_rules` and requires a maintainer `--pick`.
  - Run `just gate`.

## Closes

- [kixel-ai/quest#3116](https://github.com/kixel-ai/quest/issues/3116) - `agent_rules` misses `settledBy`, `settlesReview`, and the PR-body bypass check

## Related

- [Move governance guards into protected policy directories with a mechanical boundary test](/quest/m1/move-governance-guards-into-policy-dirs.md) - post-rollout move + mechanical import boundary test after the `policy/` globs ship
- [Unify evaluatePr unpicked-landing gates and unreported-check handling](/quest/m0/unify-landing-gates-and-unreported-checks.md) - sibling trust-boundary quest closing landing-mode divergences
