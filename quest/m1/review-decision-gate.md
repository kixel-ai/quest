# [M] Flag unasked consequential decisions in quest review to hold auto-merge

## Goal

Extend the existing `quest review` reviewers' prompt and JSON schema (zero extra LLM calls) to flag unasked consequential decisions in a PR diff (public API, wire format, or schema choices beyond the quest Plan, competing design picks, or policy/default shifts not backed by the base quest Plan or a writer comment) as a structured non-defect signal attested on the `quest review` commit status and surfaced by `quest status`, so `/quest-run` holds auto-merge for a maintainer pick without forcing a code-fix review round.

Non-goals: adding a separate classifier model call, blocking manual `/quest-merge` or `quest land` when the maintainer picks the PR, changing `## Waiting` or PR `Agent:` telemetry schemas, or modifying `packages/server` ClickHouse ingest in this quest.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan`, revised after `quest review` round 1 and `/quest-advice`):

- ✅ **Plain union across seats, prompt bar as the only filter:** Either cross-family seat's flagged decision holds auto-merge, and each item names the seat or seats that flagged it so agreement reaches the maintainer as signal (rejected: filtering by peer cross-check and tiebreaker, since shipped code gives them no turn on a finding-free round (`crossCheck` in `packages/cli/src/review.ts`) and those rounds are exactly the auto-merge candidates, so filtering needs extra calls and a wrong dismissal merges unasked; requiring both seats to agree). A false flag costs one pick prompt, as every PR had before auto-merge.
- ✅ **Commit status marker + writer PR `## Review` list + `quest status` line (no server schema change yet):** Attest pending reviewer-flagged decisions with a compact `, decisions` marker on the passing `quest review` commit status (keeping `state: "success"` within GitHub's 140-character description limit), print the flagged items in `quest review` output and writer PR `## Review`, and expose a `decisions` field in `quest status` (plain and `--json`) so `/quest-run` treats it as an `Ask first` trigger without blocking manual `/quest-merge` (rejected: adding `needs_decision` fields to `kixel.quest` ClickHouse ingest in the same quest; scraping PR bodies without a commit status marker).

This quest explicitly authorizes editing `assets/REVIEW.md`, `assets/AGENTS.md`, `assets/skills/review.md`, and `assets/skills/run.md`. Follow `quest guide prompting` — tighten existing lines rather than inflating files.

Implementation notes:

1. **Reviewer schema and prompts (`packages/cli/src/review.ts`, `assets/REVIEW.md`):**
   - Add a `decisions` array to `FINDINGS`, each item parallel to a finding's location and text. Handle decisions like low notes: no number, no response, no `carries`, no cross-check or tiebreaker. They never fail the review gate (`state` stays `"success"` when no `high`/`medium` finding is open) and never force a code-fix round.
   - Keep the union of every decision flagged on the branch in its review state; it stays set until the maintainer's pick (`assets/AGENTS.md` already ends auto-merge at the first `Ask first` exclusion). Show later rounds that list, as `notedParts` does for notes, so they report only new ones.
   - Tighten the bar in `assets/REVIEW.md` and `reviewPrompt`/`laterPrompt`: flag only the `assets/CONTEXT.md` `## Decisions` categories, never a minor local choice or anything the base quest Plan or a write-access comment settles. Quest drift (missing the quest Goal, contradicting its Plan, unrelated scope) stays a blocking finding, not a decision. Pass the seats the base quest text the tiebreaker already loads, so "beyond the Plan" is checkable.
2. **Commit status attestation, carry-forward, and `quest status` (`packages/core/src/github/review-trust.ts`, `packages/core/src/github/status.ts`, `packages/core/src/core/forge.ts`, `packages/cli/src/status.ts`, `packages/cli/src/review.ts`):**
   - Write the `, decisions` flag from `attestation()` on passing statuses, verifying the worst-case length (contributor security pass, `carried from`, `unrecorded`) stays within 140 characters in tests. Readers accept it since [kixel-ai/quest#1976](https://github.com/kixel-ai/quest/pull/1976) (`Attested.decisions`), shipped first as decided 2026-12-10 (maintainer, after `quest review` round 2): an older `ATTESTED` cannot match a suffixed status, so older readers would see no review on the head.
   - `quest review --carry` preserves `, decisions` so trivial post-review edits cannot drop the hold; `quest land` accepts passing statuses carrying it.
   - Add an optional `decisions` field (`pending` or `clear`) to `Status`, read from the counted `quest review` status via `countedReview`. A Worker older than the field sends none, which `/quest-run` already reads as unknown (`assets/skills/run.md`), so only an explicit `clear` permits auto-merge.
3. **Skills & docs (`assets/skills/review.md`, `assets/skills/run.md`, `README.md`):**
   - Decided 2026-12-13 (maintainer, `/quest-run`): ✅ In `assets/skills/review.md`, list each flagged decision with its seats under `## Review` on writer PRs. For contributor PRs, use the existing review comment or handoff summary, including on takeover. The final review can itself flag decisions, and editing the body afterward would invalidate its security pass.
   - In `assets/AGENTS.md`’s Merge picks, make any `decisions` state but an explicit `clear` in `quest status` an `Ask first` exclusion, prompting the maintainer with the flagged decisions from the appropriate list, comment or handoff. Clarify in Questions and status help that `pending` only holds automatic selection. An explicit maintainer pick still permits `/quest-merge`.
   - Update `README.md`'s `quest review` and `quest status` output to match.
4. **Tests** in the existing review, review-trust, status, and skills suites covering: schema parsing, the sticky union across rounds, contributor handoffs without body edits, attestation max length, `--carry` preservation of `, decisions`, `quest status` plain/`--json` output, and the `/quest-run` auto-merge exclusion wording.

Decided 2026-12-13 (maintainer, `/quest-run`): ✅ upgrade the legacy Worker in place and verify all readers before emitting `, decisions` (rejected waiting for Worker retirement). The running binaries for all ten land watchers reported `2e5cb29` via `--version`, which includes [the parser](https://github.com/kixel-ai/quest/pull/1976). The Worker serves `d6c27d5e` at 100% on unchanged routes. Its deployed parser recognized passing and carried reviews with the suffix and rejected open findings.

## Related

- [Commit and push decision-blocked draft checkpoints before prompting](/quest/m1/decision-checkpoint-push.md) - handles writer-recognized decisions during start/iterate
- [Tiebreaker v3 audit](/quest/m1/tiebreaker-v3-audit.md) - measures dismissal safety; revisit filtering decisions only if it holds and flags prove noisy
