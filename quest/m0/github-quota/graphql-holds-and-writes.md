# [S] Migrate hold labels, PR/comment writes, and permission checks to GraphQL

## Goal

Move `quest`'s hold-label mutations (`POST`/`DELETE .../labels` in `packages/cli/src/hold.ts`), PR/comment writes (`PATCH /pulls/:n` and `POST /issues/:n/comments` in `packages/cli/src/writes.ts`), and collaborator push-permission checks (`GET /repos/:o/:r/collaborators/:login/permission` in `packages/core/src/github/claims.ts`, `packages/core/src/github/signals.ts`, and `packages/core/src/github/review-trust.ts`) from REST `core` to GraphQL so ~5k+ charged `core` calls/week shift to GraphQL and `iterate`, `release`, `ready`, and commenting keep working even if REST `core` is exhausted.

## Plan

1. **Collaborator push-permission checks (`packages/core/src/github/claims.ts:126`, `packages/core/src/github/signals.ts:170`, `packages/core/src/github/review-trust.ts:502`):**
   - All three sites check another account's permission (PR author or status creator), never the viewer (`viewerPermission` does not apply).
   - Extract a shared helper in `packages/core/src/github/` querying GraphQL `repository(owner, name) { collaborators(query: $login, first: 100) { pageInfo { hasNextPage } edges { permission node { login } } } }`, matching exact case-insensitive `node.login === login`, treating `ADMIN` / `MAINTAIN` / `WRITE` as push access, mapping `FORBIDDEN` to `null` / `unreadable` (matching HTTP 403), and falling back to REST `/collaborators/:login/permission` only if `hasNextPage` is true without an exact match.
2. **Hold labels (`packages/core/src/github/hold.ts:26`, `packages/cli/src/hold.ts`):**
   - Extend the `HoldOwnership` GraphQL query in `packages/core/src/github/hold.ts:26` to also read the repository's `quest:active` label node ID (`label(name: "quest:active") { id }`) alongside `pullRequest.id`.
   - Apply and remove `quest:active` in `packages/cli/src/hold.ts` via GraphQL `addLabelsToLabelable` and `removeLabelsFromLabelable` mutations (falling back to label creation only when `quest:active` does not yet exist on the repository).
3. **PR/comment writes (`packages/cli/src/writes.ts`):**
   - Switch `close`, `edit`, and issue-level `comment` to GraphQL mutations (`closePullRequest`, `updatePullRequest`, `addComment`), matching `resolve` and review-thread `comment` which already use GraphQL. Keep `open` on REST `POST /pulls` where cross-fork `head_repo` disambiguation requires it, or use `createPullRequest` for same-repo PRs.
4. **Tests:**
   - Update/add tests covering label add/remove, missing-label creation, PR edit/close/comment, and collaborator permission checks (`ADMIN`/`MAINTAIN`/`WRITE` vs `READ`/`TRIAGE`, non-collaborator, `FORBIDDEN`, and truncated-page fallback) over GraphQL across `claims.ts`, `signals.ts`, and `review-trust.ts`.
