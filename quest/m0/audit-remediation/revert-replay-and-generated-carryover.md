# [S] Revert cross-host telemetry replay and arbitrary generated-file review carryover

## Goal

Restore the forge-truth and review-integrity invariants by reverting [`#2714`](https://github.com/kixel-ai/quest/pull/2714)'s telemetry-driven cross-host review replay and deleting [`#2600`](https://github.com/kixel-ai/quest/pull/2600)'s `allowGenerated` arbitrary-edit carryover in `packages/cli/src/pr/base-merge.ts`, while preserving `quest-land`'s sandboxed `Regeneration` carryover and [`#2751`](https://github.com/kixel-ai/quest/pull/2751)'s byte-exact quest pruning carryover.

Non-goals: removing local same-host identical-diff replay (`review.ts:681-696`), changing `quest-land`'s verified `Regeneration` carryover (`review-trust.ts`), or changing `POST /ingest/pr-state`'s hold/writer/review-level payload.

## Plan

Decided 2026-12-27 (maintainer, `/quest-plan` of December 27 audit): ✅ revert both `#2714`'s cross-host telemetry replay and `#2600`'s `allowGenerated` in `base-merge.ts` (rejected: hardening `#2714` in place against GitHub statuses and ancestry; adding mode/instruction guards to `#2600`'s `allowGenerated`).

Why:
- `#2714` (`packages/cli/src/review/review.ts:373-388,697-717`) trusts `POST /ingest/pr-state`'s `progress.replay` JSON directly and mints GitHub `quest review: success` statuses with the maintainer's write token without verifying any GitHub status, commit ancestry, `quest` plan digest, seat count, or `tallies`, violating `AGENTS.md` (*"quest/PR state stays on the forge"*), while corrupting Host 2's `floor.head` (`review.ts:471`) and preserving stale `known.replay` across non-replayable server passes (`packages/server/src/endpoints/pr-state.ts:290-291`).
- `#2600` (`packages/cli/src/pr/base-merge.ts:185,230-237,319-325`) checks `if (free(path))` before `!mode.startsWith("100")` and omits `instructionReason`, allowing unverified writer edits or symlinks (`120000`) inside `[land.generated]` paths on protected PRs to carry prior review passes without running a generator.

Implementation:
- **Revert `#2714` cross-host replay (`packages/cli/src/review/review.ts`, `packages/cli/src/review/record.ts`, `packages/cli/src/pr/base-merge.ts`, `packages/server/src/endpoints/pr-state.ts`, `packages/protocol/src/pr-state.ts`, `packages/server/test/wire/`, `docs/review/`):**
  - Remove `crossHostReplay`, `remoteReplay`, and `replayDecisions` handling from `packages/cli/src/review/review.ts` (keeping local same-host identical-diff replay intact).
  - Keep `diffDigest` / `rulesDigest` accepted on `POST /ingest/reviews` if older CLIs still post them (check `server-skew` so no live sender gets HTTP 400), and stop returning or relying on `progress.replay` to authorize GitHub statuses.
  - Record a new dated decision file `docs/decisions/2026-12-27-revert-cross-host-replay.md` superseding the cross-host replay clause of `docs/decisions/2026-12-25-opus-first-reviews.md` and update only the old file's `Status:` (`Partly superseded`) and `Superseded by:` header per `/quest/README.md`.
- **Delete `#2600` `allowGenerated` in `base-merge.ts` (`packages/cli/src/pr/base-merge.ts`, `packages/cli/src/pr/review-trust.ts`, `packages/cli/test/`):**
  - Remove `allowGenerated` from `baseMergeReaches` (`base-merge.ts:185`) so base-merge review carryover never exempts arbitrary writer edits or symlinks under `[land.generated]` (keep `#2793`'s conflict-preflight `#regenerable` exemption for `quest review`'s offline merge-tree preflight, and keep `quest-land`'s sandboxed `Regeneration` carryover untouched).
  - Add regression tests proving that a writer base merge editing a `[land.generated]` file or replacing one with a `120000` symlink does **not** carry a review pass, while clean base merges, `quest resolve` merges, `#2751` quest pruning, and `quest-land` `Regeneration` still carry.
- **Verification:** `just check` (including `server-skew` and `docs`) and `just test` pass.
