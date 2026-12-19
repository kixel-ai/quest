# [S] Run object-only landing check in quest ready

## Goal

Run `GitHubWrites`'s existing object-only `LandingCheck` (`packages/cli/src/landed.ts` `landingCheck()`) inside `quest ready` (`packages/cli/src/writes.ts` -> `packages/cli/src/hold.ts` `finish()`) before stripping `## Waiting` or marking a draft ready, refusing with zero GitHub writes whenever a `quest/*` branch leaves its quest unchanged, adds unauthorized quests, closes an issue whose quest survives, or breaks `quest check` against the PR's actual base (`base`/`baseSha`), while keeping `quest merge --land`'s merge-time check authoritative.

Non-goals: reading the local working tree instead of fetched Git objects, changing `quest merge --land`'s authoritative check, or imposing the quest-file diff rule on non-quest or `quest-plan/*`/`quest-import/*` branches.

## Plan

Decided 2026-12-19 (maintainer, `/quest-import`): ✅ Run the full existing object-only `LandingCheck` in `quest ready` as a quest (rejected: `landed()`-only check; keeping the check only in `quest merge --land`).

Observed evidence: on 2026-12-18, two `quest/*` start PRs (`#2230` and `#2234`) passed `/quest-review` and `quest ready` without deleting or editing their quest files, failing only at `quest merge --land` and requiring manual `quest rm` commits (plus a base merge for late-deletion conflicts).

Implementation steps:
1. **Thread `LandingCheck` into `finish()`:** In `packages/cli/src/writes.ts`, pass `this.check` from `GitHubWrites.ready()` to `finish()` in `packages/cli/src/hold.ts` (matching `GitHubWrites.pick()` -> `land()`).
2. **Run object-only preflight before mutating:** In `finish()`, after verifying open state, hold ownership (`token === null` unheld or `keep(snapshot, token)`), and `validCausedBy(snapshot)`, build the `LandingHead` from `snapshot.base`, `snapshot.baseSha`, `snapshot.branch`, `snapshot.head`, `deps.token`, repository slug, and `closing = issueReferences(snapshot.body, slug, true)` and run `check(head)`. Reusing `landingCheck()` guarantees object-only verification against fetched commits (so an uncommitted local `quest rm` never makes an unchanged pushed PR ready) and preserves existing allowances for edited quest remainders, quests absent at merge-base, and non-quest or planning branches. On any finding, throw `Refusal` naming the PR, head, base, and formatted findings with zero GitHub mutations (keeping the hold token inside `holding()` when held).
3. **Re-verify freshness before writing:** After `check(head)` passes, re-read `snapshot` via `labels.read()` before calling `updatePull` (stripping `## Waiting` from `fresh.body`) or `markPullRequestReadyForReview`. Re-check open state, hold ownership, `fresh.head === snapshot.head`, `fresh.base === snapshot.base`, `fresh.baseSha === snapshot.baseSha`, closing keywords, and `validCausedBy(fresh)` (matching `land()`'s `unchanged` / `sameClosingInput` pattern); refuse with a refresh-and-retry message and zero GitHub writes if the head, base, or closing keywords moved during the check.
4. **Docs and tests:** Update `quest ready`'s help description in `packages/cli/src/main.ts` (and `README.md` if it mirrors `quest ready --help`). Add unit tests in `test/hold.test.ts` covering: (a) unchanged `quest/*` branch refused with zero GitHub writes (with and without a hold token), (b) local-only uncommitted `quest rm` still refused because only fetched Git objects are checked, (c) committed quest deletion and committed quest rewrite both passing, (d) quest absent at merge-base and non-quest / `quest-plan/*` branches passing, (e) non-default or stacked `base`/`baseSha` checked accurately, and (f) head or base moving during `LandingCheck` refused with zero GitHub writes.

## Closes

- [#2240](https://github.com/kixel-ai/quest/issues/2240)
