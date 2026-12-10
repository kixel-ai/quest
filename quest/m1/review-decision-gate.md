# [M] Flag unasked consequential decisions in quest review to hold auto-merge

## Goal

Extend the existing `quest review` reviewers' prompt and JSON schema (zero extra LLM calls) to flag unasked consequential decisions in a PR diff (public API, wire format, or schema choices beyond the quest Plan, dropped or deferred requirements, competing design picks, or policy/default shifts not backed by the base quest Plan or a writer comment) as a structured non-defect signal attested on the `quest review` commit status and surfaced by `quest status`, so `/quest-run` holds auto-merge for a maintainer pick without forcing a code-fix review round.

Non-goals: adding a separate classifier model call, blocking manual `/quest-merge` or `quest land` when the maintainer picks the PR, changing `## Waiting` or PR `Agent:` telemetry schemas, or modifying `packages/server` ClickHouse ingest in this quest.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan`):

- ✅ **Union across seats, filtered by peer cross-check and tiebreaker:** Either cross-family review seat can raise an unasked consequential decision (`decisions` in the reviewer JSON schema), and Round 1+ peer cross-check / tiebreaker can dismiss false positives (choices already settled in the base quest Plan or minor local choices) so single-seat catches still reach the maintainer without noisy prompts (rejected: strict union with no cross-check dismissal; requiring both seats to agree before holding auto-merge).
- ✅ **Commit status marker + PR `## Review` list + `quest status` line (no server schema change yet):** Attest pending reviewer-flagged decisions with a compact `, decisions` marker on the passing `quest review` commit status (keeping `state: "success"` and staying within GitHub's 140-character description limit), print the flagged items in `quest review` output and PR `## Review`, and expose a `decisions` field in `quest status` (plain and `--json`) so `/quest-run` treats it as an `Ask first` trigger without blocking manual `/quest-merge` or requiring a deploy-ordered `server-skew` migration (rejected: adding `needs_decision` fields to `kixel.quest` ClickHouse ingest in the same quest; scraping PR bodies without a commit status marker).

This quest explicitly authorizes editing `assets/REVIEW.md`, `assets/skills/review.md`, and `assets/skills/run.md`. Follow `quest guide prompting` — tighten existing lines rather than inflating files.

Implementation notes:

1. **Reviewer schema, prompts, and cross-check/tiebreaker (`packages/cli/src/review.ts`, `packages/cli/src/tiebreak.ts`, `assets/REVIEW.md`):**
   - Add a `decisions` array to `FINDINGS` (and `CARRYING` / later-round settling) in `packages/cli/src/review.ts`, each item carrying `{ title, summary, location }` (or `{ file, line, title, body }` parallel to findings) for consequential decisions made in the diff that lack backing from the base quest `Plan` or a write-access maintainer comment. Keep them distinct from `findings`: they do not reduce the review pass/fail gate (`state` remains `"success"` when no `high`/`medium` findings remain open) and do not force a code-fix round.
   - Update `assets/REVIEW.md` and `reviewPrompt`/`laterPrompt` concisely so reviewers report genuine unasked consequential choices (matching `assets/CONTEXT.md`'s `## Decisions` bar: public API, wire format, schema, scope drop, competing design, or rule/policy shift) in `decisions` rather than turning them into medium defect findings or letting them slip past auto-merge.
   - Extend `crossPrompt` / `CROSS_SCHEMA` and `tiebreakPrompt` / `TIEBREAK_SCHEMA` (`packages/cli/src/tiebreak.ts`) so peers can agree or refute each other's flagged `decisions` (refuting when backed by the base quest Plan, a writer decision, or a minor local choice), and the tiebreaker closes refuted false positives cleanly while keeping upheld ones open.
   - Carry surviving `decisions` forward across later rounds (clearing one if the head removes the choice or a writer comment settles it) and print them clearly in `quest review` stdout.
2. **Commit status attestation, carry-forward, and `quest status` (`packages/core/src/github/review-trust.ts`, `packages/core/src/core/status.ts`, `packages/cli/src/status.ts`, `packages/cli/src/review.ts`):**
   - Extend `attestation()` and `ATTESTED` in `packages/core/src/github/review-trust.ts` with an optional `, decisions` flag on passing statuses (staying ≤135 characters even with contributor security pass + `, unrecorded`, well under GitHub's 140-char limit; verify exact max length in tests).
   - Ensure `quest review --carry` preserves the `, decisions` flag when carrying forward a reviewed commit that had pending decisions, so trivial post-review edits cannot silently drop the auto-merge hold.
   - Keep `unreviewedHigh` and `quest land` accepting passing statuses with `, decisions` (once the maintainer picks `/quest-merge`, the PR lands normally without needing a re-review).
   - Surface the flag on `quest status` (e.g. `review-decisions pending` / `-`, and `reviewDecisions` in `--json`), reading from the counted `quest review` status via the existing `countedReview` walk.
3. **Skills & docs (`assets/skills/review.md`, `assets/skills/run.md`, `README.md`):**
   - In `assets/skills/review.md`, record reviewer-flagged `decisions` under PR `## Review` so the pick prompt has their text when the PR becomes ready.
   - In `assets/skills/run.md`, treat `review-decisions pending` in `quest status` as an `Ask first` exclusion blocking auto-merge, prompting the maintainer with the flagged decisions from PR `## Review` (and clearing once the maintainer picks `/quest-merge` or answers via `/quest-iterate`).
   - Update `README.md`'s `quest review` and `quest status` output tables to match.
4. **Tests:**
   - Add unit tests in `test/review-rounds.test.ts`, `test/review-tiebreak.test.ts`, `test/review-trust.test.ts` (or existing review-trust/status suites), `test/status.test.ts`, and `test/skills.test.ts` covering: schema parsing, cross-check/tiebreaker dismissal vs upholding, attestation max-length bound (≤140 chars), `--carry` preservation of `, decisions`, `quest status` plain/`--json` output, and `/quest-run` auto-merge exclusion wording.

## Related

- [Unasked decision telemetry](/quest/m0/telemetry/unasked-decisions.md) - tracks writer-reported `Agent:` decisions in ClickHouse telemetry
- [Commit and push decision-blocked draft checkpoints before prompting](/quest/m1/decision-checkpoint-push.md) - handles writer-recognized decisions during start/iterate
