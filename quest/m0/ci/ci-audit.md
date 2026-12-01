# [M] Add a shipped ci audit for nightly trimming and cold-build elimination

## Goal

Ship a recurring `ci` audit (`assets/audits/ci.md`, registered in `quest audit` and `quest init`, and planted as `quest/m1/audit-ci.md` in this repository) that trims every repository's nightly and release-gate CI to essentials and eliminates cold builds. Each run tables every workflow and job by 30-day pass rate, p50 duration, cache hit rate (`nix.kixel.quest`, `mbx`, `quest run` remote task cache), 30-day job-hours, unique bugs caught in 90 days, and non-scheduled dispatch/bisect burn; treats any cold build where a cache should cover it and any full-nightly bisect dispatch as bugs to fix; deletes redundant or low-signal jobs; and demotes heavy formal, exhaustive, or nondeterministic suites (`fuzz`, `miri`, `ctgrind`, `mutants`, slow proofs, real-time `audio-quality`, full `interop`) to the weekly tier.

Non-goals: rewriting release branching or merge-queue mechanics (owned by [stable branch promotion and release gate](/quest/m0/ci/release-check-target.md)), or duplicating binary-size and local dev-loop audits (which remain in `cost`).

## Plan

Decided 2026-12-01 (maintainer, `/quest-plan` of the release and nightly CI redesign, after 30-day measurements showed ~24,000 job-hours dominated by 7,838 h of agent/bisect dispatches, 3,272 h of always-red cold nightlies, and 2,015 h of duplicate main-push triggers):

- ✅ Dedicated shipped `ci` audit in `assets/audits/ci.md` rather than folding into `cost` (rejected: expanding `assets/audits/cost.md`, which couples CI trimming to binary-size and local build-loop benchmarks; one-off trim quests with no dedicated recurrence).
- **Recurrence:** recurs through the standard shipped audit lifecycle (`quest init` + `assets/audit.md`). Each completed run deletes its current stub and recreates `audit-ci.md` in the next milestone with `## Scheduled` set one week out (gated on the milestone the run sat in unless deleting the stub finished it), carrying forward per-repo baselines (nightly wall-clock p50/p90, cache hit %, 30-day job-hours, and intentional exclusions). Recurrence stays active indefinitely while CI and workflows evolve.

Implementation notes:

- Add `assets/audits/ci.md`, register `ci` in the shipped audit list (`packages/core` / `packages/cli` `quest audit` and `quest init`), and add a cross-reference note in `assets/audits/cost.md` so `cost` focuses on merge-gate/test/dev-loop/artifact cost while `ci` owns scheduled/nightly/dispatch CI hygiene and cache hit rates.
- In `assets/audits/ci.md`, require:
  1. Per-workflow/job table: 30d pass rate, p50 duration, Nix/`mbx`/task-cache hit %, 30d job-hours, unique bugs caught in 90d, and runner class.
  2. Cold-build audit: flag every job running cold where `nix.kixel.quest`, `mbx`, or `quest run` remote task cache should hit.
  3. Bisect & dispatch audit: verify bisect and branch dispatches run only the single failing task/test, never a full nightly workflow.
  4. Tier hygiene: confirm fast nightly stays trimmed to essential cross-platform/FFI/packaging/feature signal (targeting 5–15 min warm) and heavy/nondeterministic suites sit in `weekly` (signal-only).
- Plant `quest/m1/audit-ci.md` in this repository (`quest init` / `quest check` passing).

Tests: unit tests verifying `quest audit` lists `ci`, `quest audit ci` prints the `ci` audit guide, `quest init` plants `audit-ci.md` unless listed under `## Skipped audits`, and `quest check` accepts `## Audit` `- ci`.

## Related

- [Spike warm GitHub-hosted nightlies](/quest/m0/ci/spike-warm-nightly.md) - establishes the baseline warm hosted nightly cache wiring this audit measures
- [Audit build and CI cost](/quest/m1/audit-cost.md) - sibling audit for local dev loop, unit-test timing, and artifact size
