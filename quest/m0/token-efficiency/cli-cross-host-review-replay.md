# [M] Replay identical-diff base merges across hosts in quest review

## Goal

Enable zero-token cross-host identical-diff base-merge review replays in `quest review` by sending `rawDiff` and `given` digests on review uploads and checking `PullProgress.replay` from `POST /ingest/pr-state`, and pre-merge `origin/<base>` before Round 1 when overlapping open PRs make a conflict likely.

Non-goals: storing server replay digests (done first in [server-review-replay-digests.md](/quest/m0/token-efficiency/server-review-replay-digests.md)), or replaying contributor PRs (which always run a fresh security pass on every moved head).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after 30-day telemetry showed `1,282` merge-queue drops / `~441` merge conflicts yet `carried_from` fired on only `184/17,533` review runs [1.05%] because identical-diff replay state is local-clone-only): ✅ send `diffDigest`, `rulesDigest`, and `askFirst` on review runs and replay matching writer-PR passes from `POST /ingest/pr-state` across hosts, plus pre-merge `origin/<base>` before Round 1 when overlapping files exist (rejected: skipping cross-host replay).

Implementation:

- **Send replay digests on review uploads (`packages/cli/src/review/review.ts`, `packages/cli/src/review/record.ts`)**:
  - Compute `diffDigest = digest(rawDiff(root, mergeBase, head))` and `rulesDigest = digest(JSON.stringify([given.instructions, given.rules]))` in `packages/cli/src/review/review.ts` and include `diffDigest`, `rulesDigest`, and `askFirst` in `reviewRun()` (`packages/cli/src/review/record.ts:624-662`).
- **Consume `PullProgress.replay` for cross-host identical-diff replay (`packages/cli/src/review/review.ts`, `packages/cli/src/telemetry/pr-state.ts`, `packages/cli/src/commands/review.ts`)**:
  - Pass the `PullProgress.replay` payload from `reviewedPull()` (`packages/cli/src/telemetry/pr-state.ts`) into `reviewHead()` alongside `postedLevel`.
  - When local `prior` does not allow a local replay (`packages/cli/src/review/review.ts:492-516`) on a writer PR (`writerPR === true`, never contributor PRs, never `--new` or `--harness`), and `replay !== null` with `replay.head !== head`, `replay.baseRef === baseBranch`, `SIZES.indexOf(replay.level) >= SIZES.indexOf(level)`, `replay.diffDigest === diffDigest`, `replay.rulesDigest === rulesDigest`, and no local open findings: replay the passing run with zero model turns.
  - Record and attest the new head with `carried: { from: replay.head, reason: "Identical diff from the merge base (verified via pr-state)." }`, preserving `replay.decisions` and `replay.askFirst` in both the GitHub status and `ReviewUpload`.
- **Pre-R1 base sync on overlapping PRs (`packages/cli/assets/skills/review.md`)**:
  - In `/quest-review` step 3, when the branch is behind `origin/<base>` and shares changed files with the base commits since the merge base (so a merge-queue conflict is likely), merge `origin/<base>` cleanly and re-run affected local checks before running Round 1 rather than paying for a full review on a doomed merge base.
- **Tests & docs**: update `docs/review.md` and add tests in `packages/cli/test/review*.test.ts` covering cross-host identical-diff replay hit, refusal on changed diff/rules/lower level/contributor PR, preservation of `decisions` and `askFirst`, and graceful fallback when `pr-state` returns `replay: null`.

## Waiting

- kixel-ai/quest: server-review-replay-digests deployed to kixel.quest with migration 0013 (verify `POST /ingest/pr-state` returns `replay` and accepts `diffDigest`/`rulesDigest` on `POST /ingest/reviews`)

## Required

- [Persist review diff and rules digests in server and expose replay tokens in POST /ingest/pr-state](/quest/m0/token-efficiency/server-review-replay-digests.md) - server and protocol schema must land and deploy before CLI uploads include `diffDigest` and `rulesDigest`

## Related

- [Split quest review subcommands, fix exit codes, and decouple engine from recorder](/quest/m1/cli-redesign/review-subcommands-and-engine-split.md) - touches `review.ts` and `record.ts`
