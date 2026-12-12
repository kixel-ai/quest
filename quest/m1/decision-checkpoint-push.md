# [S] Commit and push decision-blocked draft checkpoints before prompting

## Goal

Require agents implementing or iterating on a PR to commit and push their current WIP checkpoint to a draft PR branch (retrying with `QUEST_DRAFT_CHECKPOINT=1 git push` only if a pre-push hook fails on checks, tests, or lints, never on secret, credential, or policy hooks, and stopping without pushing if an older or unmanaged hook still rejects it), record open decisions under `## Waiting`, release any hold, and hand back so the user is prompted without stranding work in a local worktree.

Non-goals: using `git push --no-verify` as a fallback, setting `QUEST_DRAFT_CHECKPOINT=1` on ready PRs, `/quest-review`, or `/quest-merge`; bypassing secret-scanning, credential, or policy pre-push hooks; skipping local checks before marking a PR ready; or editing `kixel-ai/dotfiles` here (hook support lives in [kixel-ai/dotfiles#888](https://github.com/kixel-ai/dotfiles/pull/888)).

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan`; amended 2026-12-11 below):

- ✅ **Commit & push WIP on draft decision/blocked checkpoints** (amended 2026-12-11: `QUEST_DRAFT_CHECKPOINT=1 git push` replaces `git push --no-verify`): whenever `/quest-start` or `/quest-iterate` (standalone or delegated under `/quest-run`) stops on an open decision or blocker with uncommitted or unpushed WIP (or a non-converging check failure), commit the current WIP, convert a ready PR to draft first (`gh pr ready --undo <pr>`), push the branch, write open decisions and remaining work under `## Waiting`, release any hold token, and hand back so the user is prompted and a later `/quest-iterate` resumes cleanly from the pushed branch. Keep normal-push-first behavior; never bypass secret, credential, or policy rejections; never use the draft-checkpoint opt-in on ready PRs, `/quest-review`, or `/quest-merge`; and leave already-ready PRs ready at review `next decide` / `Ask first` pick stops that have no unpushed or unfinished WIP (rejected: skipping pre-push hooks proactively on every draft WIP push; keeping draft checkpoints blocked without an opt-in; bypassing secret/policy hooks).
- ✅ **Single-source rule in `assets/CONTEXT.md`**: state the full draft-checkpoint push rule once in `assets/CONTEXT.md` (`## Workspace`, mirrored to `docs/context.md`), and have `start.md`, `iterate.md`, and `run.md` / `AGENTS.md` point to `Workspace`'s checkpoint rule at their stop points instead of repeating the full sequence across five files (rejected: duplicating the full sequence in each skill file).
- ✅ **Cross-repo dotfiles alignment**: originally filed as [kixel-ai/dotfiles#833](https://github.com/kixel-ai/dotfiles/issues/833) for a `--no-verify` exemption, superseded by [kixel-ai/dotfiles#888](https://github.com/kixel-ai/dotfiles/pull/888) adding `QUEST_DRAFT_CHECKPOINT=1` support in the managed pre-push hook while keeping Git LFS uploads and protected-branch/tag checks active (rejected: leaving dotfiles unaligned).

Decided 2026-12-11 (maintainer, `/quest-run`): ✅ replace `git push --no-verify` with `QUEST_DRAFT_CHECKPOINT=1 git push` throughout this quest, and if an older or unmanaged hook still rejects the push, stop and record the blocked checkpoint in `## Waiting` with no `--no-verify` fallback (rejected: falling back to `--no-verify`; keeping `--no-verify`).

This quest explicitly authorizes editing `assets/CONTEXT.md` (and its `docs/context.md` mirror), `assets/AGENTS.md`, and `assets/skills/{start,iterate,run}.md`. Follow `quest guide prompting`: tighten existing lines rather than inflating files.

Implementation guidance:

- **`assets/CONTEXT.md` (and `docs/context.md` mirror)**:
  - State the full draft decision/blocked checkpoint rule once in `## Workspace`: before pausing or handing off on an open decision or blocker with WIP, commit and push to the draft PR branch (converting a ready PR to draft first). Try a normal `git push` first; only if a pre-push hook fails on checks, tests, or lints (never on secret, credential, or policy rejections, and never on ready PRs, review, or merge), retry with `QUEST_DRAFT_CHECKPOINT=1 git push` and note the skipped check hook plus remaining work/check status in `## Waiting`. If an older or unmanaged hook still rejects `QUEST_DRAFT_CHECKPOINT=1 git push`, stop without pushing (no `--no-verify` fallback) and record the blocked checkpoint in `## Waiting`. Keep `assets/CONTEXT.md` comfortably under Claude Code's 10,000-character hook limit.
- **`assets/skills/start.md` and `assets/skills/iterate.md`**:
  - Point to `Workspace`'s checkpoint rule at their decision/blocker stop points (including `iterate.md` steps 3-4 when stopping on an open decision or non-converging check with unpushed WIP, while preserving ready-PR `next decide` hand-backs that carry no unpushed edits), writing `## Waiting` and releasing any hold before prompting or handing back.
- **`assets/skills/run.md` and `assets/AGENTS.md`**:
  - Align `## Coordination` / `/quest-run` handback wording briefly so decision-blocked workers checkpoint per `Workspace` before returning, allowing `/quest-run` to clean up clean pushed worktrees, prompt the user, and dispatch a fresh `/quest-iterate` once answered.
- **Tests**:
  - Update `test/skills.test.ts` to assert that `CONTEXT.md` (and `docs/context.md`) defines the draft decision/blocked checkpoint push rule using `QUEST_DRAFT_CHECKPOINT=1 git push` (restricted to check/test/lint hook failures on draft checkpoints, with no `--no-verify` fallback, never on secret/credential/policy hooks, ready PRs, review, or merge), and that `start.md` and `iterate.md` invoke it at stop points without carrying `QUEST_DRAFT_CHECKPOINT=1` into review or merge. Run `just check` and `just test`.

## Waiting

- kixel-ai/dotfiles: [kixel-ai/dotfiles#888](https://github.com/kixel-ai/dotfiles/pull/888) must merge and deploy the managed `git/hooks/pre-push` hook honoring `QUEST_DRAFT_CHECKPOINT=1` across hosts; check `gh pr view 888 --repo kixel-ai/dotfiles --json state,mergedAt` and verify the deployed hook handles `QUEST_DRAFT_CHECKPOINT`

## Closes

- [#1814](https://github.com/kixel-ai/quest/issues/1814)

## Related

- [Split /quest-import out of /quest-run into its own loop](/quest/m1/separate-quest-import-loop.md) - sibling workflow quest planned together
- [kixel-ai/dotfiles#833](https://github.com/kixel-ai/dotfiles/issues/833) - earlier dotfiles alignment issue superseded by [kixel-ai/dotfiles#888](https://github.com/kixel-ai/dotfiles/pull/888)
