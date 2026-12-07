# [M] Enforce contributor security-pass clearance in quest review, status, and merge

## Goal

`quest review` encodes contributor security-pass clearance and a 12-hex SHA-256 prefix of the reviewed PR body into its `quest review` commit status description (and raises `BODY_LIMIT` from 20,000 to 100,000 characters), `quest status` reports the resulting security-pass state against the PR's current head and body, `quest merge --land` and `quest land watch`'s fixer enforce a clear security pass on contributor PRs in code, and agent skills drop manual `Security pass: clear` PR comment conventions and comment scraping.

Non-goals: adding a separate pre-review security pass, adding a second GitHub commit status context, or altering how `quest review`'s read-only sandboxes run.

## Plan

Today contributor security-pass attestation lives only in prose PR comments (`assets/AGENTS.md` -> `## Contributors`), which agents post in inconsistent formats and scrape with ad-hoc `jq`/GraphQL loops while `quest merge --land` (`packages/cli/src/hold.ts`) does not verify a security pass in code. Meanwhile, `BODY_LIMIT = 20_000` (`packages/cli/src/review.ts`) repeatedly blocked legitimate contributor and dependabot PRs whose validation logs or release notes exceeded 20k characters ([moq-dev/moq#9688](https://github.com/moq-dev/moq/pull/9688), [#9598](https://github.com/moq-dev/moq/pull/9598), [#10131](https://github.com/moq-dev/moq/pull/10131), [#10088](https://github.com/moq-dev/moq/pull/10088)).

Decided 2026-12-07 (maintainer, `/quest-plan`):
- ✅ Extend the existing `quest review` commit status description for contributor PRs with `body <12-hex>, security clear|failed` (e.g. `Risk medium, risk file <12-hex>, body <12-hex>, security clear: <outcome>`, max ~115 of GitHub's 140-char limit) rather than adding a separate commit status context (rejected: a separate `quest security` commit status context, which doubles status writes/reads and adds a second check row without extra expressiveness).
- ✅ Raise `BODY_LIMIT` in `packages/cli/src/review.ts` from `20_000` to `100_000` characters (rejected: keeping `20_000`).

Implementation:
- **Status description & parser (`packages/core/src/github/review-trust.ts`, `packages/cli/src/review-record.ts`)**:
  - Extend `attestation(...)` and `ATTESTED` to carry an optional contributor segment `, body <12-hex>, security (clear|failed)` before `: <outcome>` (using the first 12 lowercase hex chars of SHA-256 of the PR body string reviewed by `quest review`).
  - Mark `security clear` when a contributor review round leaves zero open `Security pass:` findings (case-insensitive title prefix), or when the maintainer explicitly accepts open findings via `QUEST_USER_ASKED=1 quest review --accept`; mark `security failed` when any open unaccepted `Security pass:` finding remains. Crucially, `security clear` is independent of `outcome === "findings open"`, so a contributor PR with open non-security code findings still attests `security clear` and allows an approved takeover to run checks.
  - Keep existing writer (non-contributor) status descriptions unchanged and continue parsing pre-change descriptions cleanly.
- **Reviewer body limit (`packages/cli/src/review.ts`)**:
  - Raise `BODY_LIMIT` from `20_000` to `100_000` and update the refusal message/tests accordingly.
  - Pass the security-pass verdict (`clear` / `failed`) and reviewed body digest into `recordRounds(...)` (`packages/cli/src/review-record.ts`) for contributor PRs (`contributor !== null`).
- **Status reporting (`packages/core/src/core/forge.ts`, `packages/core/src/github/status.ts`, `packages/cli/src/status.ts`)**:
  - For contributor PRs (`status.author?.access !== "write"`), derive `securityPass` from the newest counting writer `quest review` status covering the head's diff (even when `outcome === "findings open"`, so `countedReview` / `status.ts` exposes the security verdict without requiring `passed === true`) compared against the 12-hex SHA-256 of the PR's current `body`:
    - `clear` when `attested.security === "clear"` and `attested.body === bodyHash(body)`,
    - `failed` when `attested.security === "failed"` and `attested.body === bodyHash(body)`,
    - `stale-body` when a current/diff-identical contributor status exists but `attested.body !== bodyHash(body)` (or lacks a body hash),
    - `missing` when no writer `quest review` status covers the head's diff.
  - Print `security-pass <state>` in `quest status` output for contributor PRs (and omit for write-access authors).
- **Code-level enforcement (`packages/cli/src/hold.ts`, `packages/cli/src/land-watch-fix.ts`)**:
  - In `land(...)` (`packages/cli/src/hold.ts`), check the PR author's write access; for any contributor PR, refuse to land (before `request.check` and re-verifying `fresh.body === snapshot.body` in `unchanged()`) unless a counting writer `quest review` status on the head's diff attests `security clear` matching the current PR body hash.
  - In `packages/cli/src/land-watch-fix.ts`, even after `Maintainer decision: takeover`, also require a counting `security clear` status matching the head and current PR body before running checks or the fixer (protecting against a contributor pushing a new head or editing the body after takeover).
- **Skills & guide cleanup (`assets/AGENTS.md`, `assets/skills/run.md`, `assets/skills/review.md`, `assets/skills/iterate.md`, `assets/skills/merge.md`)**:
  - Update `assets/AGENTS.md` (`## Contributors`) and the skills so a clear security pass is read from `quest status` (`security-pass clear`) and enforced by `quest review`/`quest merge`, removing instructions to post separate `Security pass: clear` PR comments or check comment timestamps/body edits manually.
- **Tests**: cover status description formatting/parsing (including 140-char worst-case bound), `BODY_LIMIT = 100_000`, `security clear` with `findings open` vs `security failed`, body-edit invalidation (`stale-body`), `quest status` output, `quest merge --land` refusal on missing/failed/stale-body security pass and acceptance on `clear`, and `land-watch-fix` refusal on post-takeover un-cleared head/body.

## Related

- [Gate untracked feature PRs in quest-run and check quest Goal fidelity in REVIEW.md](/quest/m1/contributor-pr-triage-and-quest-fidelity.md) - pairs with this quest to tighten contributor PR triage and review alignment
