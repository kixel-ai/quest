# [S] Mark same-repo squash-landed PRs merged and close linked issues in quest-land

## Goal

`quest-land` (`packages/land/src/land-queue.ts`) marks same-repo squash-landed PRs `MERGED` on GitHub (fixing `commits/{sha}/pulls`, `release-plz` / `sh/release-proved.sh`, and native issue auto-close without losing push-race safety or moving long-lived branches), and ensures default-branch landings also close linked `closingIssuesReferences` when a PR falls back to `closed` (forks, long-lived head branches, or refused head pushes), while leaving legacy `packages/web/src/queue.ts` untouched for retirement.

## Plan

Decided 2026-12-17 (maintainer, `/quest-import` for [#2179](https://github.com/kixel-ai/quest/issues/2179)):

- ✅ Plan `[S]` in `quest-land` (mark `MERGED` + close linked issues) (rejected: mark `MERGED` only, close issues only, fixing legacy `packages/web/src/queue.ts`).

Context: [#2179](https://github.com/kixel-ai/quest/issues/2179) cited legacy `packages/web/src/queue.ts` (slated for deletion in [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md)), while the live self-hosted merge queue daemon (`packages/land/src/land-queue.ts`) has the identical push-order bug: `land()` (lines 848–854) fast-forwards `refs/heads/${this.base}` to `active.tip` first, and `settleMember()` (lines 945–965) pushes `commit` to `refs/heads/${ref}` afterwards. In that order GitHub sees 0 commits ahead of base, never marks the PR `MERGED`, and `settleMember()` falls through to `PATCH { state: "closed" }`.

Implementation guidance:

- **Verify GitHub's association contract on a disposable repository first:** test atomic multi-ref `git push --atomic` vs moving topic head before base across a single same-repo PR, a multi-PR batch with intermediate landed SHAs, racing head/base pushes, and a fork PR control; assert `MERGED` / `mergedAt`, exact landed SHA, and `GET /repos/{owner}/{repo}/commits/{sha}/pulls`.
- **Preserve push-race safety and branch guards (`packages/land/src/land-queue.ts`):** keep compare-and-swap leases on both base and topic refs so a raced base fast-forward never leaves a topic branch pointing at an unlanded commit, a concurrent contributor push to a PR head is never overwritten, and `longLived(ref)` branches (lines 977–984) are never moved.
- **Close linked issues on default-branch `closed` fallbacks:** when a PR lands on the repository's default branch and falls back to `closed` (forks, `longLived(ref)` head branches, or refused head pushes), ensure its still-open `closingIssuesReferences` are closed (e.g., via squash commit closing trailers or explicit API close with `state: "closed", state_reason: "completed"`). Never close linked issues for landings into non-default branches (such as `stable`).
- **Tests:** unit/integration tests in `packages/land/` covering the updated push order, raced base/head pushes, `longLived(ref)` protection, and default-branch vs non-default-branch issue closing on `closed` fallback.

## Closes

- [#2179](https://github.com/kixel-ai/quest/issues/2179)

## Related

- [Retire the legacy Cloudflare D1/DO Worker](/quest/m0/visibility/retire-cf-worker.md) - removes legacy `packages/web/src/queue.ts` instead of fixing it
