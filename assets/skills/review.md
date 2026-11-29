---
description: Use when a PR's committed branch needs local adversarial review and marking ready for review. Not for queueing merges or settling open design decisions.
guide: Creation, Execution, Summaries, Questions
---

Review the PR (argument or current branch) locally and mark it ready. If its body still has unfinished work or open non-followup decisions, offer `/quest-iterate` first.

1. **Hold & checkout**: take a hold with `quest iterate <pr> [token]` (skip only for a draft with no `## Waiting` that you started or were delegated to review). Work on the PR's head (detached if another worktree holds the branch, passing `--branch <head-branch>` to `quest review`).
2. **Checks**: commit everything and run local checks if not already passing on this commit. Never run code from an author without write access (use an installed `quest --root` from outside the checkout). Record pre-existing base failures in `## Validation` with a follow-up (unless an open PR fixes it). Never alter the harness to pass.
3. **Review**: skip if `quest status <pr>`'s `head` matches the local committed `HEAD` and its `review-record` already counts (`current` or `diff-identical` with `local-review`) with no open findings. Otherwise ensure `## Models` is written, disable auto-merge if enabled, push, and run `quest review --base <remote>/<base>` in the foreground (see `quest review --help` for flags, overrides, and repo-custom reviewers; re-run if `record skipped` or status refused).
4. **Iterate findings**: follow each round's `next` line until no unrefuted findings remain (don't block on score).
   - Fix each real finding with the reviewer's smallest recommended fix, or refute it with hard evidence (`path:line`, command output, or recorded maintainer decision). Notes are optional and need no reply. Put `--responses` files in `.tmp/`.
   - Run `quest review --accept <reason>` only after the user decides to accept a disputed finding.
   - At `next decide` (or `checkpoint` in `quest status`), stop fixing and run `/quest-advise` once; hand back anything it defers as a choice (or `## Waiting` if unable to prompt). Adopt a reviewer's alternative approach only on `next apply` or user pick (`Design change:` comment + `quest review --new`).
   - On exit 3 (reviewer outage), keep draft, stop, and record the outage/reset/login command `quest review` printed under `## Waiting` (`Maintainer (PC):` if a local login or another host is required).
5. **Ready & handoff**: push final commits, resolve any `duplicate` lines from `quest status`, mark ready (`quest ready <pr> <token>` or `gh pr ready <pr>`), summarize score/rationale/approaches/CI, and release your hold (`quest release <pr> <token>`) before asking or handing off (or pass the token straight to `/quest-iterate`). Ask the pick prompt (unless required checks are still running), recommending `/quest-merge` when landable or fixable without user decisions, else `/quest-iterate`.
