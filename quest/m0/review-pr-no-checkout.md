# [L] Review pull requests without checking them out into the agent worktree

## Goal

Add `quest review --pr <number|url>` so `quest review` can run a full read-only review, security pass, and commit-status attestation against any open pull request directly from a clean checkout without checking the PR head out into the caller's working tree, and update the bundled Quest guide and skills so uncleared contributor PRs are always reviewed via `--pr` (and inspected via Git object reads) before any checkout.

Non-goals: modifying user or host dev-shell hooks outside Quest, weakening `quest review`'s read-only or network confinement, or blocking the existing checkout-based `quest review` path when invoked directly.

## Plan

During a contributor PR takeover (`kixel-ai/rind#1543`), checking out an uncleared contributor PR head into an agent worktree before `security-pass clear` allowed an ambient worktree dev-shell hook to evaluate the contributor's modified `flake.nix`. Reviewing uncleared PRs without checking them out into the agent's working tree removes the entire class of ambient worktree triggers (dev-shell hooks, `direnv`, editor LSPs, Git hooks, and harness project hooks) for every Quest user.

Decided 2026-12-12 (maintainer, `/quest-plan`):
- ✅ Add `quest review --pr <number|url>`, working for any open PR and required by Quest's skills for uncleared contributor PRs (rejected: requiring callers to manually `git fetch pull/<n>/head` and pass commit/branch flags, which adds error-prone plumbing and collides with `/quest/m2/review-range.md`'s offline-only `--head` design).
- ✅ Keep `quest review` without `--pr` working for direct calls and cleared checkouts, and update `assets/AGENTS.md`, `assets/skills/review.md`, and `assets/skills/iterate.md` to mandate `quest review --pr <pr>` before checking out an uncleared contributor PR (rejected: refusing checkout-based `quest review` on an uncleared contributor head, which would fire only after the checkout already exposed ambient hooks).

Implementation design (`packages/cli/src/review.ts`, `packages/cli/src/review-record.ts`, `packages/cli/src/main.ts`, `assets/AGENTS.md`, `assets/skills/review.md`, `assets/skills/iterate.md`, `README.md`):

1. **CLI flag & PR resolution (`packages/cli/src/main.ts`, `packages/cli/src/review.ts`, `packages/cli/src/review-record.ts`):**
   - Accept `--pr <number|url>` on `quest review` (refusing conflicting branch/head selectors such as `--branch`, and `--head` if `/quest/m2/review-range.md` has landed).
   - Resolve the PR directly by number/URL from GitHub (recording its exact `headRefOid`, `headRefName`, `baseRefName`, base repository, author write permission, and body) and plumb that resolved PR through `openPull` / `pullContributor` / `pullModels` / `pullBody` / `pullOn` / status attestation rather than requiring `HEAD` to contain the PR head or searching open PRs by branch name, so contributor fork PRs whose head branch collides with a base branch name (such as `fork:main`) resolve unambiguously.
   - Resolve the base remote from the remote matching the PR's base repository (or `--base <remote>/<branch>` when given, following `parseBase`/`upstream` in `packages/cli/src/review-record.ts`) instead of hardcoding `origin`, so clones where `origin` is a fork and `upstream` is the base repository fetch the right base.
   - Fetch the PR head (`refs/pull/<number>/head`) into a quest-owned ref (`refs/quest/pr/<number>`, keeping previously reviewed heads reachable across `git gc` for incremental rounds) and fetch the base ref (`<base-remote>/<baseRefName>`) into the repository's object store without touching the caller's `HEAD`, index, or working tree. Verify the fetched commit matches the resolved `headRefOid` (failing loudly on race/force-push rather than reviewing a different commit than the PR body/metadata came from).
2. **Safe ephemeral detached worktree & session continuity (`packages/cli/src/review.ts`):**
   - Create a private temporary detached worktree outside the caller's checkout using `git worktree add --detach --no-checkout`, then populate it with `git -c core.symlinks=false -c core.attributesFile=/dev/null --attr-source=<empty-tree> reset --hard <headRefOid>` (sharing or matching the helper introduced by [kixel-ai/quest#1897](https://github.com/kixel-ai/quest/pull/1897) if landed), with `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, and hooks/filters disabled so no `.gitattributes` filter, LFS smudge, or Git hook runs during export.
   - Run the existing review pipeline (including base-commit `AGENTS.md`/`CLAUDE.md`/`REVIEW.md`, contributor security-pass prompt, confinement, cross-check, tiebreaker, session persistence, and commit-status attestation) against that temporary worktree, passing the resolved PR metadata and base ref, and remove/prune the temporary worktree in `finally` on every exit path.
   - Keep `BASH_ENV` and ambient dev-shell environment variables unset/isolated for the temporary worktree lifecycle so no shell hook evaluates the exported head.
   - Keep review sessions continuous across `--pr` rounds and post-takeover checkout-based rounds: key or resolve sessions by PR identity (while avoiding collisions when a fork PR's `headRefName` matches an unrelated local branch such as `main`), so taking over a PR after `--pr` rounds preserves round count, the Round-3 `next decide` lock, and refuted/accepted findings.
3. **Guide, skills, and docs (`assets/AGENTS.md`, `assets/skills/review.md`, `assets/skills/iterate.md`, `README.md`):**
   - Update `assets/AGENTS.md` (`Contributors`), `assets/skills/review.md` (steps 1–3), and `assets/skills/iterate.md` (step 1): on an uncleared contributor PR (`security-pass` not `clear` or `exempt`), do not check out the PR head into a worktree; run `quest review --pr <pr>` directly from a clean base checkout (using installed `quest --root` outside any untrusted tree) to perform the read-only review and security pass, and inspect any code needed for feedback via `git show <sha>:<path>` / `git diff` / `git grep <sha>` rather than checking out the head. On takeover, check out the PR head only after a live `QUEST_FORGE=github quest status <pr>` confirms `security-pass clear` (or `exempt`).
   - Keep `README.md` examples consistent with `quest review --help`.
4. **Verification:**
   - Add unit/integration tests covering:
     - `quest review --pr <n>` against a local bare/remote fixture with a contributor PR whose head modifies `flake.nix` / `.envrc` / `.gitattributes` (including a hostile filter attribute): caller checkout's `HEAD`, branch, and working tree remain untouched; no filter or hook executes; reviewer sees the PR head with the base's rules; security-pass status attests the exact head SHA and body; `refs/quest/pr/<n>` records the fetched head; temporary worktree is removed on both success and failure.
     - Fork PR whose `headRefName` is `main` resolves by PR number, does not collide with local `main` sessions, and preserves session state (round count, lock, refuted findings) when a subsequent post-takeover checkout review runs on the same PR.
     - Clone where `origin` is a fork and `upstream` is the base repository fetches the base from `upstream` rather than `origin`.
     - Mismatch between resolved PR `headRefOid` and fetched `refs/pull/<n>/head` fails loudly without running reviewers.
   - Run `just check` and `just test`.

## Related

- [Offline commit-range review for mesh reviewer hosts](/quest/m2/review-range.md) - [kixel-ai/quest#1897](https://github.com/kixel-ai/quest/pull/1897) introduces the safe `--no-checkout` + `--attr-source=<empty-tree>` detached worktree helper that `--pr` should share or match
