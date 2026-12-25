# [M] Delete single-backend Forge indirection and unify repo and git helpers

## Goal

Delete the unused multi-forge wrapper layer (`Forge`, `ForgeWrites`, `Answer<T>`, `ForgeChoice`), deduplicate the parallel REST and GraphQL upstream fork-walks into one `RepoContext` resolver that fixes bare PR numbers on forks, and consolidate the three duplicate `git()` spawn helpers into `packages/cli/src/sys/git.ts`.

Non-goals: adding non-GitHub forge backends or changing GitHub REST/GraphQL caching and rate-limit retry behavior in `packages/github/src/client.ts`.

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan`): ✅ delete the single-backend `Forge` / `ForgeWrites` / `Answer<T>` (`asOf: null`) indirection, unify remote/fork/upstream resolution into one `resolveRepo` / `resolvePull` helper used everywhere (fixing bare PR numbers on forks), and collapse the three `git()` helpers into `sys/git.ts` (rejected: keeping the `Forge` interface and `Answer<T>` wrapper for a hypothetical second forge).

Implementation:

- **Remove dead multi-forge indirection (`packages/core/src/forge.ts`, `packages/github/src/forge.ts`, `packages/cli/src/pr/claims.ts`, `packages/cli/src/pr/writes.ts`, `packages/cli/src/pr/wait.ts`, `packages/cli/src/commands/cli.ts`)**:
  - Delete `Forge`, `ForgeWrites`, `Answer<T>` (always `{ value, asOf: null }` at `packages/github/src/forge.ts:85`), and `ForgeChoice`; keep the concrete domain types (`Status`, `PullView`, `PullFiles`, `OpenPull`, `Hold`, `LandingReceipt`, etc.) in `@kixel-ai/quest-core`.
  - Call `packages/github` read functions and `GitHubWrites` directly on `GitHubReader`/`GitHub` instead of threading both `client: GitHub` and async `forge(): Promise<Forge>` through `ClaimDependencies` and `Upstream`.
- **Single upstream & PR resolver (`packages/cli/src/pr/github.ts`, `packages/cli/src/pr/claims.ts`, `packages/cli/src/review/record.ts`)**:
  - Replace the duplicate REST fork-walk in `packages/cli/src/pr/claims.ts:88-167` (`upstream`/`base`/`destination`) and GraphQL fork-walk in `packages/cli/src/review/record.ts:329-396` (`reviewRemote`) with one shared `resolveRepo(root, remote)` helper preserving private-fork isolation.
  - Fix `pullRequest()` (`packages/cli/src/pr/github.ts:11-27`) so a bare PR number on a fork walks to the quest upstream (matching `quest pr create`, `quest next`, and `quest review --pr`) instead of targeting the fork repository.
- **Unify `git()` wrappers (`packages/cli/src/sys/git.ts`, `packages/cli/src/pr/land.ts`, `packages/cli/src/pr/landed.ts`, `packages/land/`)**:
  - Consolidate the three separate `git()` / `tryGit()` implementations (`packages/cli/src/sys/git.ts`, `packages/cli/src/pr/land.ts:138-162`, and `packages/cli/src/pr/landed.ts:483-492`) into `packages/cli/src/sys/git.ts` with explicit `{ trusted?: boolean; hooks?: boolean; allowFailure?: boolean }` options, keeping `packages/land`'s trusted hook-disabled environment guarantees intact.
- **Tests**: update unit tests in `packages/github/test/`, `packages/cli/test/`, and `packages/land/test/`, adding regression coverage for bare PR number resolution from a fork checkout and private-fork isolation.

## Related

- [Split quest review subcommands, fix exit codes, and decouple engine from recorder](/quest/m1/cli-redesign/review-subcommands-and-engine-split.md) - simplifies `review/record.ts` caller side
