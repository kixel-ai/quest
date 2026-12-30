# [S] Reject unstructured prose under ## Review on PR writes and align decisions_pending

## Goal

Prevent unstructured prose or non-location bullets under `## Review` from creating an un-settleable `decisions_pending` deadlock (as seen on four unattended PRs in `kixel-ai/rattle`) by rejecting invalid `## Review` content at write time in `quest pr create`, `quest pr edit`, and `quest pr ready`—directing review summaries to `## Validation`—and making `quest next` and landing refusals report unrecognized `## Review` lines explicitly and consistently with `status.decisions`, without weakening the fail-closed landing gate.

Non-goals: ignoring prose under `## Review` when a head attests `asks none` (stale prose from an earlier round could hide a real flagged decision), weakening `validatePrBodyWrite`'s monotonicity guard for existing `## Review` decision bullets, or altering `quest-land`'s mechanical-fix line format.

## Plan

Decided 2026-12-29 (maintainer, `/quest-plan` after 24h audit of `v0.39.43..HEAD` and [kixel-ai/quest#2956](https://github.com/kixel-ai/quest/issues/2956)):

- ✅ Reject unstructured prose and non-location bullets under `## Review` at write time (`quest pr create`, `quest pr edit`, and `quest pr ready`) with an actionable error directing review history to `## Validation`, and align `quest next` / `decisions_pending` reporting to quote unrecognized `## Review` lines instead of silently emitting contradictory `status.decisions: "clear"` + `decisions_pending` (rejected: weakening the landing gate to ignore prose when `asks none` is attested; leaving write paths permissive and only improving landing error messages).

### 1. Single-source `## Review` content validator (`packages/core/src/pr-body.ts`, `packages/core/src/pr-policy.ts`)

- Extract the mechanical-fix line matcher (`/^mechanical fix by .+: `.*` \(head [a-f0-9]{40}\)$/`, currently in `packages/core/src/pr-policy.ts:318`) into a shared helper in `packages/core/src/pr-body.ts` so write validation and `listsReview()` (`pr-policy.ts:316-318`) stay strictly in sync.
- Add an exported validator `invalidReviewLines(body: string): string[]` (or `reviewSectionProblems(body: string): string[]`) in `packages/core/src/pr-body.ts` using a strict **allow-list** over every top-level Markdown AST node and non-blank line under `## Review`:
  - Allow only: absent or whitespace-only `## Review`, standalone mechanical-fix lines matching the shared pattern, and list items whose leaf items each yield a valid non-bare location from `reviewPlace(item)` (`packages/core/src/pr-body.ts:340-359`, rejecting bare `:line` citations just as `reviewPlaces()` does).
  - Flag every other top-level node or non-blank line—including prose paragraphs, HTML comments (e.g. `<!-- no flagged decisions -->`, which `listsReview()` treats as non-blank), code blocks, headings/blockquotes, and leaf list items lacking a recognized location (`path:line`, or seat + explicit code-span/link path). Return the exact offending line snippets so callers see what failed.
- Wire `reviewSectionProblems(body)` into `bodyWriteProblems(body)` (`packages/core/src/pr-body.ts:505-512`), producing an actionable refusal that quotes the unrecognized line(s) and tells the caller to move review summaries/history into `## Validation` and keep `## Review` strictly for flagged decisions citing `path:line` (or explicit seat + path).
- **Pre-existing PR bodies & section-scoped edits (`packages/cli/src/pr/writes.ts`, `packages/core/src/pr-body.ts`):**
  - Ensure `quest pr create` (`packages/cli/src/commands/pr/create.ts:37`) and `quest pr edit` (`packages/cli/src/pr/writes.ts:135`, both full-body and `--section Review` edits) enforce `reviewSectionProblems` before mutating GitHub, including under `allowGovernanceBypass` (just like `causedByRefused` and `handBackItems` in `bodyWriteProblems`).
  - When `quest pr edit --section Summary|Validation|Models` edits an unrelated section on an older PR whose `## Review` already holds invalid prose, do not block the unrelated section edit unless `## Review` itself is being written (full-body edit or `--section Review`); clearing non-list prose paragraphs from `## Review` already has `reviewItems(before) === 0` so agents can clean up existing prose with `quest pr edit --section Review --body ""` without weakening `reviewItems(after) < reviewItems(before)` for uncited decision bullets (`packages/core/src/pr-body.ts:560`).
- **Pre-ready validation (`packages/cli/src/pr/hold.ts:357, 366`):**
  - Validate `reviewSectionProblems(pull.body)` in `finish()` alongside `validCausedBy` and `settled` so `quest pr ready` fails loud with the offending line(s) and remediation before marking a draft ready or trying to auto-land it.

### 2. Consistent `decisions_pending` reporting and `quest next` projection (`packages/core/src/pr-policy.ts`, `packages/cli/src/pr/hold.ts`, `packages/cli/src/pr/next/`)

- Keep `listsReview(body)` fail-closed on every non-blank, non-mechanical-fix line in `## Review` (`pr-policy.ts:316-318`).
- When `LAND_GATES.decisions_pending` (`pr-policy.ts:476-482`) fires while `reviewSectionProblems(body)` is non-empty (e.g., legacy or manually edited PR bodies holding prose, HTML comments, or non-location bullets under `## Review`), attach a clear `detail` quoting the unrecognized `## Review` line(s) with an actionable escape that actually works:
  - For non-list lines (`reviewItems(body) === 0`, such as prose paragraphs or HTML comments): direct the caller to move review summaries to `## Validation` and clear `## Review` with `quest pr edit --section Review --body ""`.
  - For legacy non-location list items (`reviewItems(body) > 0`, where `validatePrBodyWrite` forbids agents from shrinking `reviewItems`): direct the caller either to cite each item's `path:line` and settle it in `## Decisions`, or have a maintainer clean it up with `QUEST_USER_ASKED=1 quest pr edit --section Review --body ""` or pick with `quest pr land --pick`.
- Reconcile `status.decisions` (`packages/github/src/status.ts:285`, surfaced by `quest next` / `quest pr status`) with `decisions_pending` so `quest next --json` never contradicts itself (`status.decisions: "clear"` alongside `reason: "decisions_pending"`): either expose the invalid-`## Review` condition distinctly in `status` / blocker detail or mark `decisions` non-clear whenever `listsReview(body)` holds unsettled/invalid `## Review` content.
- Update `docs/pull-requests/pr.md` to document `## Review` write validation and that review summaries belong in `## Validation`.

### Verification

- Add parser and policy fixture tests in `packages/core/test/pr-body.test.ts` and `packages/core/test/pr-policy.test.ts` covering: blank `## Review`, mechanical-fix lines, recognized `path:line` and seat + explicit-path items, bare `:line` items, unstructured prose paragraphs, HTML comments (e.g. `<!-- no flagged decisions -->`), mixed prose + valid decisions, `asks none` with prose or HTML comments (still fails closed), clearing non-list prose/HTML lines via `--section Review --body ""`, preserving `reviewItems` monotonicity for uncited decision bullets (with the bullet-specific remediation message), and `status.decisions` / `decisions_pending` consistency.
- Add CLI write/ready/next tests in `packages/cli/test/forge-writes.test.ts`, `packages/cli/test/hold-ready.test.ts`, `packages/cli/test/next-decide.test.ts`, and `packages/cli/test/pr-body-writes.test.ts` covering `quest pr create`, `quest pr edit`, `quest pr ready`, `quest pr land`, and `quest next`.
- Run `just gate`.

## Closes

- [kixel-ai/quest#2956](https://github.com/kixel-ai/quest/issues/2956) - rejects unstructured prose under `## Review` at write time and aligns `decisions_pending` reporting

## Related

- [Reject surviving-quest closing keywords on PR writes](https://github.com/kixel-ai/quest/pull/2947) - companion pre-write PR body validation
