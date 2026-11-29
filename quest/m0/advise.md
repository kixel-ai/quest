# [M] Make quest advise manual and offer it in decision prompts

## Goal

Make `quest advise` and `/quest-advise` strictly manual — keeping [kixel-ai/quest#993](https://github.com/kixel-ai/quest/pull/993)'s read-only `agy` runner, sandbox, and `advising` telemetry, while stripping every automatic trigger from review stops and stripping all hands-off advisor authority (`revise` auto-pivots and advisor `--accept`). Pick the advisor from a fixed one-seat advice ladder by the PR's review level: `XXS`–`S` ask Neon `medium`, then Fable `medium`, then Astra `high`; `M`–`XXL` ask Neon `high`, then Fable `high`, then Astra `xhigh`. Whenever a skill prompts the maintainer on a stalled PR, review dispute, or merge pick, offer `/quest-advise` as a choice (replacing `"Rethink it"` and bare `/quest-iterate`, keeping `/quest-iterate` only when the maintainer gives concrete fix instructions).

Non-goals: automatic level step-up on review stalls ([Score-progress and dispute stall detection](/quest/m0/advise-stop.md)); Neon, Astra, and Fable as regular review seats, and the shared level, fallthrough, and 25% skip machinery ([Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md)).

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan` raising the bar — reversing the earlier 2026-11-28 decision in [kixel-ai/quest#993](https://github.com/kixel-ai/quest/pull/993) that made `quest advise` automatic at round 3 and let the advisor replace the maintainer on pivots and `--accept`):

- Advisor authority & triggers? ✅ Make `quest advise` / `/quest-advise` manual; use the regular review level ladder for automatic escalation instead of automatic advisors; strip hands-off advisor pivots and advisor `--accept`; when prompting the maintainer on what to do, offer `/quest-advise` (replacing `"Rethink it"` and bare `/quest-iterate`, keeping `/quest-iterate` only when the maintainer supplies fix instructions) (rejected: automatic round-3 `quest advise`; hands-off advisor pivots; recording advisor `--accept` as passing the land gate).
- Advisor model selection? ✅ Scale the advisor to the PR, keeping `--harness`/`--model`/`--effort` for explicit overrides (rejected: flat `Neon high -> Astra high -> Fable medium` for every PR size). The ladder itself was replaced below.
- Reuse #993 plumbing? ✅ Keep #993's read-only `agy` runner, deny rules, API-list pricing, and `role: "advising"` telemetry (rejected: reverting #993 and rebuilding from scratch).

Decided 2026-11-28 (maintainer, `/quest-run`), replacing rung-scaled advisor selection above:

- Advice ladder? ✅ One seat, kept in `src/cli/models.ts` beside the writer, review, and audit ladders, by the PR's review level (its size, one down for low risk, one up for high risk, one up for a stall, `XXS`–`XXL`): `XXS`–`S` use Neon `medium`, then Fable `medium`, then Astra `high`; `M`–`XXL` use Neon `high`, then Fable `high`, then Astra `xhigh` (rejected: scaling the advisor up the review rungs; always Neon `high`; a separate `ADVICE.md` config file, since quest ships one fixed order with no per-repository or per-user config).
- Vendor preference and effort? ✅ Neon then Fable for advice; Neon and Fable run at the same effort and every Codex model one step higher (Fable `medium` ≈ Astra `high`); Neon and Fable never run at `low`.
- Availability? ✅ The ladder falls through a model that isn't installed, is logged out, or is at its usage limit, records the skip in the report and telemetry, and fails as an outage only when no model can run (rejected: waiting on usage limits for advice).
- Exploration? ✅ 25% of PRs skip the first model (Neon), decided once per PR from a hash so repeated calls on a branch keep the same arm and candidate order (the answering model still follows availability), and telemetry records it as an arm, which readouts recompute from the PR's identity rather than a wire field, since each `advising` session already names its model (rejected: skipping only on reviews).

Why: letting an advisor silently pivot scope or `--accept` findings without the maintainer conflicts with keeping important decisions visible while calibrating agreement metrics. Keeping `quest advise` manual as a clean second-opinion button gives the maintainer on-demand architectural advice while regular level step-ups handle review escalation.

Evidence, 2026-11-28 ([kixel-ai/quest#1000](https://github.com/kixel-ai/quest/pull/1000)): `quest advise` was replayed at round 3 on 150 stuck merged PRs, and an Opus judge compared each answer with what happened next. Neon answered 72 of the PRs: it helped on 24% and misled on 22%. Astra answered the other 78, a different set, so the two are not a head-to-head comparison: it helped on 17% and misled on 33%. About half the time the advice changed nothing. A blind second rater checked 20 of the judgments, chosen with extra helped and misled verdicts. It agreed with the judge on 12 exactly, and on 13 when the verdicts are grouped as helped, no change, or misled. In 6 of the 7 disagreements it scored the advice worse, so the helped rates may be optimistic. Almost every misleading answer was a `revise` toward a redesign the merged head did not need. No `accept` misled. The evidence supports the decision above to keep `quest advise` manual, and it leaves the rung-scaled model choice unchanged, since it does not compare models on the same PRs. Cost and time also differ by repository: Astra ran on smaller ones, at $0.63 and 1.5 minutes a PR at list price, against Neon's $1.88 and 6 minutes, mostly on moq. Neon's Antigravity quota ran out after about 72 calls in one burst, so a ladder that calls Neon first needs fallthrough.

This decision authorizes the edits needed in `assets/skills/advise.md`, `assets/skills/review.md`, `assets/skills/iterate.md`, `assets/skills/merge.md`, `assets/skills/run.md`, `assets/skills/afk.md`, and `README.md`.

Recommended, for the implementer to confirm:

- **`src/cli/advise.ts`, `src/cli/models.ts`, & `assets/skills/advise.md`:**
  - Strip automatic `next apply` / auto-iteration and advisor `--accept` handling: `quest advise` is read-only and always returns its approaches, recommendation, and rationale for the maintainer (or the caller who manually invoked it) to decide.
  - Replace the flat `ADVISORS` list with the advice ladder above, read at the PR's current review level (stall step-ups included) through the shared level, fallthrough, and 25% skip helpers [Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md) builds, hashing with the advice ladder's own salt so its arm is independent of the PR's review, audit, and writer arms. A branch with no PR yet takes the level its size gives at medium risk (its quest's size, else `M`, as `quest review` sizes it) and draws no skip, so only calls on a PR enter the experiment. Explicit `--harness`/`--model`/`--effort` still override and never fall through.
  - Drop the 1-call-per-branch hard cap (no arbitrary caps; keep per-branch advice history under `.git/quest/advise/` for audit/telemetry and context).
- **`src/core/reviews.ts` & `src/github/review-trust.ts`:**
  - Remove `"findings accepted by advisor"` from `RUN_OUTCOMES` and the land-gate status parser (nothing writes it yet, per `AGENTS.md`'s no-back-compat rule; coordinate with `kixel-ai/kixel.quest` if its pin imported it).
- **`assets/skills/review.md`, `assets/skills/iterate.md`, `assets/skills/merge.md`, `assets/skills/run.md`, `src/cli/review.ts`:**
  - Remove automatic `/quest-advise` invocation at `next decide` in `/quest-review` and `/quest-iterate`, and remove `quest advise` from `nextStep()`'s automatic stop text (stall handling belongs to [Score-progress and dispute stall detection](/quest/m0/advise-stop.md)).
  - In `/quest-merge`, `/quest-review`, and `/quest-run` pick/stall prompts, replace `"Rethink it"` and bare `/quest-iterate` with `/quest-advise` (keeping `/quest-iterate` when the maintainer provides specific fix instructions or answers).

Tests: `quest advise` never prints `next apply` or authorizes `--accept`; `quest advise` picks Neon `medium` at levels `XXS`–`S` and Neon `high` at `M`–`XXL`, falls through to Fable and then Astra at the level's effort when a model can't run (recording the skip), keeps a PR's arm and candidate order on every call while the answering model follows availability, and honors explicit `--harness`/`--model`/`--effort` overrides; `RUN_OUTCOMES` and `review-trust.ts` do not treat advisor acceptance as a passing land status; skill tests verify `/quest-review` and `/quest-iterate` do not auto-invoke `quest advise`, and pick/stall prompts offer `/quest-advise`.

## Required

- [Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md) - builds the shared review levels, fallthrough, and 25% skip the advice ladder reuses

## Related

- [Score-progress and dispute stall detection](/quest/m0/advise-stop.md) - replaces the fixed round-3 stop with score-progress/dispute stalling and level step-up
- [Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md) - reuses #993's read-only `agy` runner for regular reviews
- [Try and promote quest advise](/quest/m1/try-advise.md) - maintainer trial of manual `quest advise`
