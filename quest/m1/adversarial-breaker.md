# [L] Pilot adversarial breaker on High-risk PRs

## Goal

Ship `quest break`, a standalone CLI command invoked by `/quest-review` in a deterministic 25% pilot on write-access (or security-pass-cleared) High-risk `M`–`XL` PRs that runs `gpt-6.2-sol` in a disposable worktree through `quest gate` to compile and execute a minimal failing reproducer against the PR head. Any verified reproducer (fails on head and either passes on base or violates an explicit invariant) blocks `/quest-review` until fixed and kept as a regression test, while `quest review` preserves its strict zero-execution sandbox invariant (`just review-sandbox`). Breaker runs record their A/B arm, outcome, and spend to Kixel Quest so a 25/75 readout can judge catch rate, cost, and 7-day `## Caused by` escapes.

Non-goals: running PR code inside `quest review` itself; running untrusted contributor PRs before takeover and live `security-pass clear`; replacing Seat 2 (Opus) during the initial pilot; or adding synthetic offline eval suites.

## Plan

Decided 2026-12-09 (maintainer, `/quest-plan`):

- ✅ **Integration & trust boundary:** separate `quest break` command called by `/quest-review` on write-access or live-cleared heads as an additive pass, preserving `quest review`'s zero-execution sandbox invariant (rejected: executing code inside `quest review` on trusted heads; replacing Seat 2 Opus during the pilot).
- ✅ **Eligibility, A/B split, & model:** 25% deterministic pilot (75% control) on High-risk `M`–`XL` PRs, running `gpt-6.2-sol` at the PR's review effort in a disposable worktree through `quest gate` (rejected: 75% on High-risk `L`/`XL` only; 25% on all `M`–`XL` Medium + High risk).
- ✅ **Gating behavior:** blocking in `/quest-review` on a verified failing reproducer (passes on base or violates an explicit invariant, fails on PR head), keeping the reproducer as a regression test and recording telemetry for the 25/75 readout (rejected: shadow / report-only first).

Implementation guidance:

- **Deterministic A/B draw (`packages/cli/src/models.ts`):**
  - Add an independent domain-separated draw `breakerPilot(key, size, tier)` using `sha256("breaker:<owner/repo#number>")[0] < 64` (25%) for `tier === "high"` and `size` in `["M", "L", "XL"]` (matching `reviewShift` and `preStartAdvice`), selecting `sol(effort)` at the PR's `REVIEWS[reviewLevel(size, tier)]` Codex effort.
  - Expose manual invocation (`quest break <pr>` / `--force`) alongside `--auto` (used by `/quest-review`), where `--auto` exits cleanly as `skipped` when the PR is outside the 25% arm, below High risk or `M`, or already cleared for the current head SHA.
- **Trust & sandbox boundary (`packages/cli/src/break.ts`):**
  - Never run untrusted code: verify live from GitHub (`QUEST_FORGE=github` semantics, matching `quest merge --land`) that the PR author has base `write` access or that `security-pass` is `clear` for the exact head SHA and PR body. Refuse otherwise with a clear non-zero exit (never silently skip a contributor head when explicitly invoked; `/quest-review` skips `quest break` on uncleared contributor heads per Contributors).
  - Never modify `quest review`'s read-only/zero-execution path; `just review-sandbox` must remain green unchanged.
- **Disposable worktree & `quest gate` execution:**
  - Create a disposable worktree at the PR's committed head SHA (using `quest worktree` helpers under `.worktrees/` and always cleaning it up on exit, including failures/signals).
  - Run the Codex (`gpt-6.2-sol`) breaker session against the PR diff, base commit, and quest Goal, instructing it to focus on the high-escape classes (`mistake-audit`: stale contract dependents, concurrency/race/wake bugs, bounds/state-accounting errors, panic/error paths) and run all builds/tests strictly through `quest gate`.
  - Enforce a strict verification step inside `quest break` before reporting `reproduced`:
    1. Apply the breaker's minimal reproducer patch/test and confirm it **fails** on the PR head (capturing exact command, exit code, and minimal failure output).
    2. Verify it is not a broken test or pre-existing unrelated failure: either the same test **passes** on the merge-base commit (for behavioral regressions / contract breaks) or, for newly added APIs/files, compiles cleanly against the new surface and fails an explicit assertion/panic/invariant check rather than a compile/setup error.
    3. Discard any unverified or prose-only claim; if no verified reproducer is produced within the session budget, exit clean (`clean`).
- **Local state, `/quest-review` integration, & `README.md`:**
  - Cache verified `clean`/`reproduced` results per `(pr, head_sha)` locally so rerunning `/quest-review` on an unchanged head does not re-run `quest break`.
  - Update `assets/skills/review.md` (and `README.md` `--help` docs): on write-access / cleared PRs, after `quest review` classifies the PR as High risk (`M`–`XL`) and prose review settles (or alongside Round 1), run `quest break --auto --base <remote>/<base>`. On `reproduced`, fix the root cause, commit the minimal reproducer as a permanent regression test, and return to `quest review` on the new head. On exit 3 (Codex outage), treat like a reviewer outage (draft + `## Waiting`).
- **Telemetry & ClickHouse readout (`packages/core`, `packages/cli`, `packages/server`):**
  - Record each breaker run (session role `"breaking"` in `packages/core/src/core/record.ts` or dedicated breaker event synced with `packages/server` and covered by `server-skew`): `repo`, `pr`, `head_sha`, `size`, `tier`, `arm` (`"breaker"` vs `"control"`), `model`, `effort`, `verdict` (`"reproduced" | "clean" | "outage" | "skipped"`), `reproducer_summary`, `cost`, and `session_id`.
  - Add a follow-up readout check (or include in the next [model-check](/quest/m1/model-check.md) / [mistake-audit](/quest/m1/mistake-audit.md) once >= 20 piloted High-risk PRs mature past 7 days) comparing reproduced catch rate, added cost/PR, and 7-day `## Caused by` escapes between the 25% Breaker arm and 75% control arm to decide whether to graduate to 75%, widen to Medium risk, replace Seat 2, or drop.
- **Tests:**
  - Unit tests for `breakerPilot` hash independence/distribution, trust-gate refusal on uncleared contributor heads, worktree cleanup, and base-vs-head reproducer verification logic; update `server-skew` for any new wire role/event enum.

## Related

- [Upgrade shipped rules and audits for code-level verification, 10x planning, and prose sunset](/quest/m1/deterministic-verification-and-plan-ambition.md) - sibling quest updating Quest's rules and recurring audits
- [Mistake audit](/quest/m1/mistake-audit.md) - tracks contract (25%) and race (22%) escapes that `quest break` targets
- [Model check](/quest/m1/model-check.md) - reviews pilot cost/quality readouts and ladder updates
