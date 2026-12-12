# [M] Review pull requests without checking them out into the agent worktree

## Goal

Add `quest review --pr <number|url>` so `quest review` can run a full read-only review, security pass, and commit-status attestation against any open pull request directly from a clean checkout without checking the PR head out into the caller's working tree, and update the bundled Quest guide and skills so uncleared contributor PRs are always reviewed via `--pr` before any checkout.

Non-goals: modifying user or host dev-shell hooks outside Quest, weakening `quest review`'s read-only or network confinement, or blocking the existing checkout-based `quest review` path when invoked directly.

## Plan

During a contributor PR takeover (`kixel-ai/rind#1543`), checking out an uncleared contributor PR head into an agent worktree before `security-pass clear` allowed an ambient worktree dev-shell hook to evaluate the contributor's modified `flake.nix`. Reviewing uncleared PRs without checking them out into the agent's working tree removes the entire class of ambient worktree triggers (dev-shell hooks, `direnv`, editor LSPs, Git hooks, and harness project hooks) for every Quest user.

Decided 2026-12-12 (maintainer, `/quest-plan`):
- ✅ Add `quest review --pr <number|url>`, working for any open PR and required by Quest's skills for uncleared contributor PRs (rejected: extending `--head <commit> + --branch <name>` with manual `git fetch pull/<n>/head`, which adds error-prone caller plumbing and collides with `--head`'s offline-only semantics).
- ✅ Keep `quest review` without `--pr` working for direct calls and cleared checkouts, and update `assets/AGENTS.md`, `assets/skills/review.md`, and `assets/skills/iterate.md` to mandate `quest review --pr <pr>` before checking out an uncleared contributor PR (rejected: refusing checkout-based `quest review` on an uncleared contributor head, which would fire only after the checkout already exposed ambient hooks).

Implementation design (`packages/cli/src/review.ts`, `packages/cli/src/main.ts`, `assets/AGENTS.md`, `assets/skills/review.md`, `assets/skills/iterate.md`, `README.md`):

1. **CLI flag & PR resolution (`packages/cli/src/main.ts`, `packages/cli/src/review.ts`):**
   - Accept `--pr <number|url>` on `quest review` (refusing conflicting flags such as `--head` or `--branch` if set alongside `--pr`).
   - Resolve the PR directly by number/URL from GitHub (recording its exact `headRefOid`, `headRefName`, `baseRefName`, author write permission, and body) rather than searching open PRs by branch name, so contributor fork PRs whose head branch collides with a base branch name (such as `fork:main`) resolve unambiguously.
   - Fetch the PR head (`refs/pull/<number>/head` or the PR's head commit) and base ref (`origin/<baseRefName>`) into the repository's object store without touching the caller's `HEAD`, index, or working tree. Verify the fetched commit matches the resolved `headRefOid` (failing loudly on race/force-push rather than reviewing a different commit than the PR body/metadata came from).
2. **Safe ephemeral detached worktree (`packages/cli/src/review.ts`):**
   - Create a private temporary detached worktree outside the caller's checkout using `git worktree add --detach --no-checkout`, then populate it with `git -c core.symlinks=false -c core.attributesFile=/dev/null --attr-source=<empty-tree> reset --hard <headRefOid>` (matching or sharing the helper introduced by [kixel-ai/quest#1897](https://github.com/kixel-ai/quest/pull/1897) if landed), with `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, and hooks/filters disabled so no `.gitattributes` filter, LFS smudge, or Git hook runs during export.
   - Run the existing review pipeline (including base-commit `AGENTS.md`/`CLAUDE.md`/`REVIEW.md`, contributor security-pass prompt, confinement, cross-check, tiebreaker, session persistence keyed to the PR, and commit-status attestation) against that temporary worktree, passing the resolved PR metadata and base ref, and remove/prune the temporary worktree in `finally` on every exit path.
   - Keep `BASH_ENV` and ambient dev-shell environment variables unset/isolated for the temporary worktree lifecycle so no shell hook evaluates the exported head.
   - Ensure review sessions for `--pr` persist cleanly across rounds (e.g., when a contributor pushes a follow-up commit or after a takeover) without colliding with an unrelated local branch sharing the same name (key or disambiguate fork PR sessions by PR number/identity).
3. **Guide, skills, and docs (`assets/AGENTS.md`, `assets/skills/review.md`, `assets/skills/iterate.md`, `README.md`):**
   - Update `assets/AGENTS.md` (`Contributors`), `assets/skills/review.md` (steps 1–2), and `assets/skills/iterate.md` (step 1): on an uncleared contributor PR (`security-pass` not `clear` or `exempt`), do not check out the PR head into a worktree; run `quest review --pr <pr>` directly from a clean base checkout (using installed `quest --root` outside any untrusted tree) to perform the read-only review and security pass. On takeover, check out the PR head only after a live `QUEST_FORGE=github quest status <pr>` confirms `security-pass clear` (or `exempt`).
   - Keep `README.md` examples consistent with `quest review --help`.
4. **Verification:**
   - Add unit/integration tests covering:
     - `quest review --pr <n>` against a local bare/remote fixture with a contributor PR whose head modifies `flake.nix` / `.envrc` / `.gitattributes` (including a hostile filter attribute): caller checkout's `HEAD`, branch, and working tree remain untouched; no filter or hook executes; reviewer sees the PR head with the base's rules; security-pass status attests the exact head SHA and body; temporary worktree is removed on both success and failure.
     - Fork PR whose `headRefName` is `main` resolves by PR number and does not collide with local `main` sessions.
     - Mismatch between resolved PR `headRefOid` and fetched `refs/pull/<n>/head` fails loudly without running reviewers.
   - Run `just check` and `just test`.

## Related

- [Offline commit-range review for mesh reviewer hosts](/quest/m2/review-range.md) - [kixel-ai/quest#1897](https://github.com/kixel-ai/quest/pull/1897) introduces the safe `--no-checkout` + `--attr-source=<empty-tree>` detached worktree helper that `--pr` should share or match
