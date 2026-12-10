# [S] Commit and push decision-blocked draft checkpoints before prompting

## Goal

Require agents implementing or iterating on a PR to commit their current work, ensure the PR is a draft, push the checkpoint to the PR branch (falling back to `git push --no-verify` only if a pre-push hook blocks the unfinished state), record the open decision under `## Waiting`, release any hold, and hand back so the user is prompted without stranding work in a local worktree.

Non-goals: allowing `--no-verify` on ready PRs, `/quest-review`, or `/quest-merge`; skipping local checks before marking a PR ready; or editing `kixel-ai/dotfiles` here (tracked in [kixel-ai/dotfiles#833](https://github.com/kixel-ai/dotfiles/issues/833)).

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan`):

- ✅ **Commit & push WIP with `--no-verify` fallback on draft decision/blocked checkpoints only**: whenever `/quest-start` or `/quest-iterate` (standalone or delegated under `/quest-run`) stops on an open decision or blocker, commit current WIP, convert a ready PR to draft first (`gh pr ready --undo <pr>`), push the branch (falling back to `git push --no-verify` only when a pre-push hook blocks the unfinished checkpoint, and noting any skipped hook in `## Waiting`), write open decisions and remaining work under `## Waiting`, release any hold token, and stop so the user is prompted and a later `/quest-iterate` resumes cleanly from the pushed branch; never use `--no-verify` on ready PRs, `/quest-review`, or `/quest-merge` (rejected: skipping pre-push hooks proactively on every draft WIP push; keeping `--no-verify` forbidden without asking).
- ✅ **Cross-repo dotfiles alignment filed**: [kixel-ai/dotfiles#833](https://github.com/kixel-ai/dotfiles/issues/833) tracks exempting draft decision/blocked checkpoints from dotfiles' global `"ask before pushing with --no-verify"` rule (rejected: leaving dotfiles unfiled).

This quest explicitly authorizes editing `assets/CONTEXT.md` (and its `docs/context.md` mirror), `assets/AGENTS.md`, and `assets/skills/{start,iterate,run}.md`. Follow `quest guide prompting` — tighten existing lines rather than inflating files.

Implementation guidance:

- **`assets/CONTEXT.md` (and `docs/context.md` mirror)**:
  - Tighten `## Workspace`'s checkpoint line so pausing on a decision or blocker commits and pushes the checkpoint to a draft PR branch, falling back to `git push --no-verify` only if a pre-push hook blocks the unfinished state (never on ready PRs, review, or merge). Keep `assets/CONTEXT.md` comfortably under Claude Code's 10,000-character hook limit.
- **`assets/skills/start.md`**:
  - Make explicit in steps 2–3 that before pausing or handing back on an open decision or blocker (including when unable to prompt under `/quest-run`), commit and push the current WIP to the draft PR branch (using `git push --no-verify` only if a pre-push hook blocks unfinished work, noting it in `## Waiting`), record open decisions and remaining work under `## Waiting`, and hand back / prompt the user.
- **`assets/skills/iterate.md`**:
  - Close the gap in steps 3–4 where stopping on an open decision or non-converging check did not require committing and pushing WIP to a draft branch: convert a ready PR to draft first (`gh pr ready --undo <pr>`), commit and push the current state (falling back to `git push --no-verify` only if a pre-push hook blocks it, noting it in `## Waiting`), write `## Waiting`, release the hold, and hand back / prompt the user.
- **`assets/skills/run.md` and `assets/AGENTS.md`**:
  - Align `## Coordination` / `/quest-run` handback wording so decision-blocked workers push their draft checkpoint before returning, allowing `/quest-run` to prompt the user, clean up the finished worktree when clean/pushed, and dispatch a fresh `/quest-iterate` on the pushed branch once answered.
- **Tests**:
  - Update `test/skills.test.ts` to assert that `CONTEXT.md` (and `docs/context.md`), `start.md`, and `iterate.md` require committing and pushing draft decision/blocked checkpoints with `--no-verify` allowed only as a pre-push hook fallback on draft checkpoints and never on ready PRs, review, or merge. Run `just check` and `just test`.

## Related

- [Split /quest-import out of /quest-run into its own loop](/quest/m1/separate-quest-import-loop.md) - sibling workflow quest planned together
- [kixel-ai/dotfiles#833](https://github.com/kixel-ai/dotfiles/issues/833) - aligns dotfiles' global `--no-verify` rule with draft decision/blocked checkpoints
