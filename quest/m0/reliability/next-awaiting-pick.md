# [XS] Ask for a pick in quest next when a PR carries quest:awaiting-pick

## Goal

Surface `quest:awaiting-pick` in `Status` and return `ask_human` (`awaiting_pick`) from `quest next` before `merge_candidate`, so coordinators prompt the maintainer instead of repeatedly attempting and failing `quest merge --auto`.

Non-goals: skill edits (`/quest-merge` already continues when a maintainer's pick answers every `ask_human` reason) or changing when the label is added, removed, or refused.

## Plan

Decided 2026-12-25 (triage, /quest-import of [#2584](https://github.com/kixel-ai/quest/issues/2584)): ✅ plan as an [XS] quest gated on waiting-gate-and-claim-recovery.md (rejected: adding to open #2575 for another review round; deferring to m1 pr-policy-evaluator.md).

[#2575](https://github.com/kixel-ai/quest/pull/2575) adds the label and makes `quest merge --auto` refuse it, but `quest next` never reads it.

- **`packages/core/src/forge.ts`**: add optional `awaitingPick?: boolean` to the `Status` schema, absent from a Kixel Quest predating it.
- **`packages/github/src/{hold,status}.ts`**: populate it from the hold snapshot's `awaitingPick`, which #2575 already reads. `readHoldStatus` returns a `HoldReport` rather than the snapshot, so carry the field through that report into the status `pullRequestStatus` returns; add no query.
- **`packages/cli/src/pr/next.ts`**:
  - Add `"awaiting_pick"` to `REASON_CODES`.
  - In `classify()`, return `{ action: "ask_human", reasons: [reason("awaiting_pick", ...)] }` just before `merge_candidate`, beside the `auto_merge_off` return, so conflicts, failed checks, and missing reviews still win.
  - Leave `decidable` unset so `--afk` marks it `hold` and `/quest-afk` never decides it.
- **`docs/pull-requests.md`**: document `awaiting_pick` in the `quest next` action table's `ask_human` row.
- **Tests**: in `packages/github/test/`, `Status.awaitingPick` with and without the label, for both a single status and a batch. In `packages/cli/test/next.test.ts`, a labeled PR that passes every other gate is `ask_human` with `awaiting_pick`; a conflict, failed check, or missing review on it still wins; and `--afk` marks it `hold`.

## Closes

- [#2584](https://github.com/kixel-ai/quest/issues/2584)

## Related

- [Unify PR landability evaluation into one pure policy in core](/quest/m1/cli-redesign/pr-policy-evaluator.md) - must preserve the awaitingPick / awaiting_pick fact when extracting policy evaluation
