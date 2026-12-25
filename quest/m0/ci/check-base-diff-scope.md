# [S] Scope quest check --base to fail only on newly introduced findings

## Goal

Keep a single host-installed `quest` binary working across long-lived `release` branches when new `quest check` rules land (culprit: [kixel-ai/quest#2480](https://github.com/kixel-ai/quest/pull/2480) combined with [moq-dev/moq#11709](https://github.com/moq-dev/moq/pull/11709) unpinning `quest` from dev shells): when `quest check --base <ref>` runs, report findings that already existed at the merge base with `<ref>` as warnings and exit non-zero only on findings introduced since `<ref>` (or by `landed()` branch-diff checks). Bare `quest check` without `--base` continues failing on every finding.

Non-goals: pinning `quest check` back to each branch's `flake.lock`, weakening bare `quest check` on `main` or local sweeps, or silencing `landed()` quest-branch violations.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after [#2480](https://github.com/kixel-ai/quest/pull/2480) broke untouched `moq-dev/moq` `release` gates once CI hosts upgraded): ✅ scope `quest check --base <ref>` to fail only on findings introduced since `<ref>` and report pre-existing findings as warnings (rejected: pinning `quest check` to each branch's `flake.lock`, which reverses `moq#11709`'s single host Quest; dropping [#2532](https://github.com/kixel-ai/quest/issues/2532)).

Implementation:

- **Diff-scoped check in `packages/cli/src/commands/quest.ts` (`registerCheck`) and `packages/cli/src/quest/tree.ts`**:
  - When `--base <ref>` is provided, compute the merge base (`git merge-base <ref> HEAD`, matching `landed()` in `packages/cli/src/pr/landed.ts`) and evaluate the base snapshot's tree findings (`check()` over committed quest sources at the merge base) plus repository checks (`stubFindings`, `manifestProblems`, `referenceFindings` at the merge base when `--stubs` is active).
  - Partition current findings against the base findings by stable finding identity (rule/code, path, and normalized message/target so unchanged pre-existing findings match even if unrelated lines shift): print pre-existing findings to stderr as warnings (prefixed clearly as pre-existing / warning) without setting `outcome.code = 1`, and fail (`outcome.code = 1`) on every newly introduced tree finding, every newly introduced repository problem, and every `landed()` finding.
  - Preserve full strictness when `--base` is omitted (`quest check` still fails on every finding).
- **Gate invocation & docs (`quest.toml`, `docs/quest-log.md`, `packages/cli/src/commands/quest.ts` `--help`)**:
  - Update `quest check --help` and `docs/quest-log.md#check-a-quests-pr` to document `--base <ref>`'s new-finding failure vs pre-existing-finding warning contract and how gates pass `--base` (e.g., via `GITHUB_BASE_REF` / merge-queue base ref).
- **Tests (`packages/cli/test/`)**:
  - Add regression tests with a git fixture simulating a long-lived `release` branch carrying a pre-existing violation (such as `## Closes` on an unsized epic `README.md`): verify `quest check --base <base>` warns and exits `0` when a PR touches unrelated code, fails with exit `1` when the PR introduces a new tree/manifest finding or a `landed()` violation, and fails with exit `1` when invoked without `--base`.
- **Verification**: `just check` and `just test`.

## Closes

- [#2532](https://github.com/kixel-ai/quest/issues/2532)
