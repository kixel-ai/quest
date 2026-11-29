# [M] quest reads only GitHub-backed repositories

## Goal

`quest` has no support for repositories Kixel Quest hosts itself: an origin such as `https://kixel.quest/<owner>/<repo>.git` is not a forge `quest` recognizes, and every PR it names is a GitHub PR, read through Kixel Quest's GitHub-backed `/forge/*` calls or GitHub directly.
The code that exists only for hosted repositories goes, such as `hostedForge` and `hostedRepository` and the hosted branch of `locatePull` (`src/cli/forge.ts`), the `kixel` origin in `src/cli/github.ts`, the hosted origins in `src/cli/claims.ts` and `src/cli/messages.ts`, the `gh` guard for hosted repositories in `src/cli/rules.ts`, the `hosted` paths in `src/cli/main.ts` and `src/cli/start.ts`, and the `github === null` paths in `src/cli/review-record.ts`.
Non-goals: Kixel Quest as the GitHub-backed forge `quest` reads through, and kixel.quest's server side, which [drop hosted forge](https://github.com/kixel-ai/kixel.quest/blob/main/quest/m0/drop-hosted-forge.md) deletes.

## Plan

Decided 2026-11-29 (maintainer, `/quest-plan` closing kixel-ai/quest's `/quest-run`): ✅ plan the CLI's side of kixel.quest's 2026-11-29 reset here, which dropped the hosted Git forge and named PRs by GitHub number at `https://kixel.quest/<repo>/<number>` ([short links](https://github.com/kixel-ai/kixel.quest/blob/main/quest/m0/short-links.md)) instead of `k<n>` (rejected: leaving it to another session). The `k<n>` identity quest and the hosted-origins quest were deleted unfinished with it, and their PRs, [#1023](https://github.com/kixel-ai/quest/pull/1023) and [#1025](https://github.com/kixel-ai/quest/pull/1025), closed unmerged.

- Hosted repositories are scratch repositories only, so no user loses a working path; pre-production, so the `quest/core` shapes change directly without a shim.
- Land it independently of kixel.quest's deletion: the Worker keeps serving GitHub repositories either way, and kixel.quest bumps its `quest` pin once both sides have landed. Check first that kixel.quest's pinned `quest` does not import anything this removes from `quest/core`; if it does, remove that export in a later PR after its pin moves.
- Since [#1036](https://github.com/kixel-ai/quest/pull/1036), `quest review` refuses a hosted PR because Kixel Quest's status names no author (`src/cli/review-record.ts`); that path goes with the rest.

Tests: an origin on `kixel.quest` is refused or ignored as any unsupported forge is, PR arguments accept only GitHub PRs and URLs, and the GitHub-backed Kixel Quest paths keep their tests.
