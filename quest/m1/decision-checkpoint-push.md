# [S] Commit and push decision-blocked draft checkpoints before prompting

## Goal

Require agents implementing or iterating on a PR to commit and push their current WIP checkpoint to a draft PR branch (falling back to `git push --no-verify` only if a pre-push hook fails on checks, tests, or lints — never on secret, credential, or policy hooks), record open decisions under `## Waiting`, release any hold, and hand back so the user is prompted without stranding work in a local worktree.

Non-goals: allowing `--no-verify` on ready PRs, `/quest-review`, or `/quest-merge`; bypassing secret-scanning, credential, or policy pre-push hooks; skipping local checks before marking a PR ready; or editing `kixel-ai/dotfiles` here (tracked in [kixel-ai/dotfiles#833](https://github.com/kixel-ai/dotfiles/issues/833)).

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan`):

- ✅ **Commit & push WIP with check/test-only `--no-verify` fallback on draft decision/blocked checkpoints**: whenever `/quest-start` or `/quest-iterate` (standalone or delegated under `/quest-run`) stops on an open decision or blocker with uncommitted or unpushed WIP (or a non-converging check failure), commit the current WIP, convert a ready PR to draft first (`gh pr ready --undo <pr>`), push the branch, write open decisions and remaining work under `## Waiting`, release any hold token, and hand back so the user is prompted and a later `/quest-iterate` resumes cleanly from the pushed branch. If a pre-push hook blocks the draft checkpoint on failing checks, tests, or lints, fall back to `git push --no-verify` and note the skipped hook in `## Waiting`; if the hook rejects the push for secrets, credentials, or a policy violation (e.g., `gitleaks`), never pass `--no-verify` — stop without pushing and report it under `## Waiting`. Never use `--no-verify` on ready PRs, `/quest-review`, or `/quest-merge`, and leave already-ready PRs ready at review `next decide` / `Ask first` pick stops that have no unpushed or unfinished WIP (rejected: skipping pre-push hooks proactively on every draft WIP push; keeping `--no-verify` forbidden without asking; bypassing secret/policy hooks).
- ✅ **Single-source rule in `assets/CONTEXT.md`**: state the full draft-checkpoint push rule once in `assets/CONTEXT.md` (`## Workspace`, mirrored to `docs/context.md`), and have `start.md`, `iterate.md`, and `run.md` / `AGENTS.md` point to `Workspace`'s checkpoint rule at their stop points instead of repeating the full sequence across five files (rejected: duplicating the full sequence in each skill file).
- ✅ **Cross-repo dotfiles alignment filed**: [kixel-ai/dotfiles#833](https://github.com/kixel-ai/dotfiles/issues/833) tracks exempting check/test-blocked draft checkpoints from dotfiles' global `"ask before pushing with --no-verify"` rule (rejected: leaving dotfiles unfiled).

This quest explicitly authorizes editing `assets/CONTEXT.md` (and its `docs/context.md` mirror), `assets/AGENTS.md`, and `assets/skills/{start,iterate,run}.md`. Follow `quest guide prompting` — tighten existing lines rather than inflating files.

Implementation guidance:

- **`assets/CONTEXT.md` (and `docs/context.md` mirror)**:
  - State the full draft decision/blocked checkpoint rule once in `## Workspace`: before pausing or handing off on an open decision or blocker with WIP, commit and push to the draft PR branch (converting a ready PR to draft first), falling back to `git push --no-verify` only if a pre-push hook fails on checks, tests, or lints (never on secret, credential, or policy rejections, and never on ready PRs, review, or merge), and note any skipped hook plus remaining work/check status in `## Waiting`. Keep `assets/CONTEXT.md` comfortably under Claude Code's 10,000-character hook limit.
- **`assets/skills/start.md` and `assets/skills/iterate.md`**:
  - Point to `Workspace`'s checkpoint rule at their decision/blocker stop points (including `iterate.md` steps 3–4 when stopping on an open decision or non-converging check with unpushed WIP, while preserving ready-PR `next decide` hand-backs that carry no unpushed edits), writing `## Waiting` and releasing any hold before prompting or handing back.
- **`assets/skills/run.md` and `assets/AGENTS.md`**:
  - Align `## Coordination` / `/quest-run` handback wording briefly so decision-blocked workers checkpoint per `Workspace` before returning, allowing `/quest-run` to clean up clean pushed worktrees, prompt the user, and dispatch a fresh `/quest-iterate` once answered.
- **Tests**:
  - Update `test/skills.test.ts` to assert that `CONTEXT.md` (and `docs/context.md`) defines the draft decision/blocked checkpoint push rule with `--no-verify` restricted to check/test/lint hook failures on draft checkpoints (never secret/credential/policy hooks, ready PRs, review, or merge), and that `start.md` and `iterate.md` invoke it at stop points. Run `just check` and `just test`.

## Related

- [Split /quest-import out of /quest-run into its own loop](/quest/m1/separate-quest-import-loop.md) - sibling workflow quest planned together
- [kixel-ai/dotfiles#833](https://github.com/kixel-ai/dotfiles/issues/833) - aligns dotfiles' global `--no-verify` rule with draft decision/blocked checkpoints
