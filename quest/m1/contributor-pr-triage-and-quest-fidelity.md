# [XS] Gate untracked feature PRs in quest-run and check quest Goal fidelity in REVIEW.md

## Goal

`/quest-run` always pauses untracked feature and public API/wire PRs (no base quest `Goal` covers them, no writer `Kept:` comment) for a maintainer Keep/Close decision *before* dispatching `/quest-review`, stating the case against and recommending Close when a PR conflicts with `quest/` or adds unrequested public API, while allowing clear untracked bug/test/docs fixes to proceed directly to normal dispatch (read-only review for contributors, `/quest-iterate` for write-access authors); and `assets/REVIEW.md` checks that PRs claiming to implement a quest actually deliver its base `Goal`, respect its settled `Plan`, and exclude unrelated scope.

Non-goals: banning unsolicited external PRs, rejecting untracked PRs inside `REVIEW.md`, or changing `/quest-import` triage ([kixel-ai/quest#1514](https://github.com/kixel-ai/quest/issues/1514)).

## Plan

Transcript review of external PRs in `moq-dev/moq` (46 external human PRs from 2026-11-22 to 2026-12-07) showed that untracked fixes almost always land cleanly while over half of untracked features are closed or redesigned, and that `assets/skills/run.md`'s current wording let orchestrators default to `Keep (Recommended)`—even on [moq-dev/moq#10360](https://github.com/moq-dev/moq/pull/10360), where the prompt itself noted the PR contradicted `quest/m3/transcribe/README.md`, and across all six untracked PRs on 2026-12-06 ([moq-dev/moq#10666](https://github.com/moq-dev/moq/pull/10666), [#10667](https://github.com/moq-dev/moq/pull/10667), [#10696](https://github.com/moq-dev/moq/pull/10696), [#10697](https://github.com/moq-dev/moq/pull/10697), [#10602](https://github.com/moq-dev/moq/pull/10602), [#10676](https://github.com/moq-dev/moq/pull/10676)). Separately, quest-tracked contributor PRs such as [moq-dev/moq#10605](https://github.com/moq-dev/moq/pull/10605) and [#10797](https://github.com/moq-dev/moq/pull/10797) drifted from their base quest's settled `Plan` or added unrequested public API.

Decided 2026-12-07 (maintainer, `/quest-plan`):
- ✅ Gate untracked features and public API/wire changes in `assets/skills/run.md` before any `/quest-review` dispatch, while letting clear untracked bug/test/docs fixes proceed to normal dispatch (read-only review for contributors, `/quest-iterate` for write-access authors) (rejected: gating all untracked PRs including fixes on Keep/Close before review).
- ✅ Check quest-`Goal` and scope fidelity in `assets/REVIEW.md` only for PRs claiming to implement a quest, leaving the untracked-PR gate to `quest-run` (rejected: also rejecting untracked non-fix contributor PRs inside `REVIEW.md`, which runs after review tokens are spent and conflicts with `Kept:` PRs).

Steps:
- Tighten the untracked-PR bullet in `assets/skills/run.md` (keeping `quest guide prompting` brevity):
  - Distinguish clear untracked bug/test/docs fixes (which proceed to normal dispatch—read-only `/quest-review` for contributors, `/quest-iterate` for writers—while contributor PRs still require a maintainer pick to take over or merge) from untracked features or public API/wire changes (no base quest `Goal` covers them, not a writer's `quest-<skill>/` branch, and no writer `Kept:` comment).
  - For untracked features or public API/wire changes, always stop before dispatching `/quest-review` or a merge pick, state the **case against** (maintenance cost, public API lock-in, overlap or conflict with `quest/`), and recommend closing (inviting an issue first) whenever the PR conflicts with an existing quest or adds unrequested public API.
- Add a concise rule in `assets/REVIEW.md` under `## What holds a head` (or `## Trust`) scoped specifically to PRs that claim to implement a quest (`quest/<path>` implementation claims or PRs deleting a quest as completed—not `/quest-plan`, `/quest-import`, `/quest-run`, or `quest rm` maintenance/retirement PRs): flag if the diff fails to deliver the base quest's `Goal`, contradicts its settled `Plan` decisions, or bundles unrelated scope.
- Check for overlaps with open PRs touching `assets/skills/run.md` or `assets/REVIEW.md` (`#1518`, `#1532`), update any skill/instruction tests (`test/skills.test.ts`), and run `just check` and `just test`.

## Related

- [Contributor security-pass enforcement](/quest/m1/contributor-security-pass-enforcement.md) - moves contributor security-pass clearance from PR comments into `quest review`/`status`/`merge` code
