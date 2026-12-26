# [M] Build post-finding witness verifier for kixel-ai/quest writer PRs

## Goal

Implement a post-finding witness verification pass in `quest review` enabled by default for eligible `kixel-ai/quest` writer PRs (with a `--no-witness` opt-out, requiring no skill edit) so live reviews (once built and installed on hosts) test whether executable failing witness tests cut refutation churn without weakening review gates or confounding `review-m-single-opus`:

1. **Default-on writer-PR post-finding verifier (`kixel-ai/quest` only, `--no-witness` opt-out):** automatically run a bounded witness step in `quest review` (the way `review.ts` applies `review-m-single-opus` without requiring callers to change `skills/review.md`) whenever the PR targets `kixel-ai/quest`, `author.writer === true` (never contributor PRs or fork PRs without push access), `--no-witness` is not passed, and Seat 1 / Seat 2 raises `high` or `medium` findings targeting executable code. Run the verifier in a clean disposable local worktree (under `.tmp/`, honoring [2026-11-08-trusted-hosts.md](/docs/decisions/2026-11-08-trusted-hosts.md) for writer PRs only, running heavy commands via `quest gate`).
2. **Strict two-stage witness verification (prevents wrong tests passing as proof):**
   - **Regressions on existing behavior:** a witness test counts as `verified` only when it **passes on the merge base AND fails on the PR head** with the predicted failure mode.
   - **New-code findings (no merge-base counterpart):** a test that fails on the PR head is marked `candidate-repro` (never `verified`) until the writer's subsequent fix round makes that exact test pass on the fixed head, preventing a hallucinated or buggy test from coercing a wrong code change.
   - Classify remaining outcomes as `disproved` (test passes on head / contradicts finding scenario) or `inconclusive` (un-testable / timed out).
3. **Zero gate weakening & zero `review-m-single-opus` confounding:** during the pilot, keep all raised findings blocking as normal (attaching verified/candidate repro tests to eliminate prose debate while logging every finding's `witnessStatus` and eventual `fixed`/`refuted` outcome in telemetry). Skip `M` PRs actively enrolled in `review-m-single-opus` while that cohort runs (through 2027-01-08) AND tag every witnessed run so readouts can stratify cleanly.
4. **Handoff to readout:** land and verify with unit/fixture tests so the installed host `quest` binary automatically runs the post-finding verifier on eligible `kixel-ai/quest` writer PRs ahead of [spike-witness-review-readout.md](/quest/m1/factory-2/spike-witness-review-readout.md), and update [spike-witness-review-readout.md](/quest/m1/factory-2/spike-witness-review-readout.md)'s `## Scheduled` date in the build PR to 21 days after the build date (`14 live days + 7 days escape maturation`).

Non-goals: reading out the live pilot in the same PR (owned by [spike-witness-review-readout.md](/quest/m1/factory-2/spike-witness-review-readout.md)), running throwaway historical LLM evals ([2026-11-23-stop-evals.md](/docs/decisions/2026-11-23-stop-evals.md)), executing contributor PR code, waiting for `m0/ci` `quest worker` containers, or expanding to `moq-dev/moq` Rust before the `kixel-ai/quest` readout passes kill criteria.

## Plan

Decided 2026-12-26 (maintainer, `/quest-plan` of Software Factory 2.0 spikes):

- ✅ Run as a live writer-PR pilot in a disposable local worktree honoring `2026-11-23-stop-evals.md` and `2026-11-08-trusted-hosts.md`, starting immediately without blocking on `m0/ci` `quest worker` containers (rejected: waiting for `m0/ci` containers first; granting a 20-PR historical replay waiver to `stop-evals.md`; dropping witness review).
- ✅ Place as a **post-finding verifier on `kixel-ai/quest` writer PRs first** (fast Bun tests, zero gate weakening), split cleanly into this build quest and a scheduled readout quest ([spike-witness-review-readout.md](/quest/m1/factory-2/spike-witness-review-readout.md)), expanding to `moq-dev/moq` Rust only if witness rate and precision clear kill criteria (rejected: targeting both `kixel-ai/quest` and `moq-dev/moq` from day one; pre-review writer self-critic; waiting until 2027-01-08 to replace Seat 2 directly).

Implementation guidance:

1. **Eligibility & isolation (`packages/cli/src/review/`):**
   - Gate the default-on pass strictly on `repository === "kixel-ai/quest"`, verified writer PRs (`author.writer === true`), `--no-witness` unset, clean worktree, executable-code findings (skipping docs-only/quest-only/prose-only findings), and non-enrollment in active `review-m-single-opus` (until `review-m-single-opus` ends).
   - Materialize ephemeral worktrees under `.tmp/` (cleaned up in `finally` / signal handlers) at both `mergeBase` and `head` so differential base-pass / head-fail checks are deterministic.
2. **Bounded verifier & outcome recording:**
   - Bound verifier wall time and turns per finding; capture exact command exit status on `mergeBase` and `head` to enforce the `verified` (base pass + head fail) vs `candidate-repro` (new code, confirmed only once fix turns it green) vs `disproved` vs `inconclusive` state machine.
   - Surface repro snippets/paths in `quest review` output and record per-finding witness status + verifier session spend alongside the review run so ClickHouse tracks added cost, refutation delta, and recall.
3. **Verification:**
   - Unit and git-fixture tests covering: contributor-PR and non-`kixel-ai/quest` repo refusal, `--no-witness` opt-out, regression witness (`mergeBase` pass + `head` fail -> `verified`), false/buggy test failing on both base and head (rejected, never `verified`), new-code `candidate-repro` promotion on fix pass, `review-m-single-opus` exclusion while active, and clean temp-worktree teardown on abort.

## Related

- [Software Factory 2.0 spikes](/quest/m1/factory-2/README.md) - parent epic
- [Read out live writer-PR witness review pilot](/quest/m1/factory-2/spike-witness-review-readout.md) - scheduled readout gated on this build landing
- [Fleet CI scheduler and pull-based workers](/quest/m0/ci/fleet-ci-scheduler-and-workers.md) - future credential-free container isolation if witness verification expands across repos
- [Mistake audit](/quest/m1/mistake-audit.md) - tracks refutation rates and false-refutation escapes this pilot targets
