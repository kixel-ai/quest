# [S] quest flags a contributor PR to agents and reviewers

## Goal

Agents and reviewers learn from `quest` itself, not a manual `gh api` lookup, when a PR's author cannot push to its base:

- `quest status <pr>` prints an `author` line with the login and whether it can push (`write` or `read`), as `writersOf` in `src/github/signals.ts` already decides for comments.
- `quest review` on such a head tells each reviewer the author lacks write access, so it runs nothing from the checkout and makes the security pass `/quest-review` asks of the skill agent today, which then moves out of `assets/skills/review.md` into the reviewer prompt.

## Plan

Found 2026-11-28 while adding the `## Contributors` guide section: in kixel-ai/rind, 60 of 71 open PRs came from one read-only contributor's fork sessions, and nothing in `quest status` or the reviewer prompt (`reviewPrompt` in `src/cli/review.ts`) says so.

`quest land watch`'s fixer also repairs a picked contributor head on GitHub's queue (`src/cli/land-watch.ts`, `src/cli/land-watch-fix.ts`): its agent runs sandboxed, but the daemon pushes the repair to the fork and requeues the new head with no security pass on it. Decided 2026-11-28 (maintainer, `/quest-run`): accept that gap in the guide PR and fix it here: the fixer hands a contributor head back to its author, unless the maintainer picked a takeover, instead of pushing a repair no security pass has read.

Recommended: read the permission once per PR through the forge, refusing loudly when it cannot be read rather than treating the author as a writer.
