# [S] Migrate hold labels, PR/comment writes, and permission checks to GraphQL

## Goal

Move `quest`'s hold-label mutations (`POST`/`DELETE .../labels` in `packages/cli/src/hold.ts`), PR/comment writes (`PATCH /pulls/:n` and `POST /issues/:n/comments` in `packages/cli/src/writes.ts`), and repository push-permission checks (`GET /repos/:o/:r/collaborators/:login/permission` in `packages/core/src/github/claims.ts` and `packages/core/src/github/signals.ts`) from REST `core` to GraphQL so ~5k+ charged `core` calls/week shift to GraphQL and `iterate`, `release`, `ready`, and commenting keep working even if REST `core` is exhausted.

## Plan

1. **Permission checks (`packages/core/src/github/claims.ts`, `packages/core/src/github/signals.ts`):**
   - Replace `GET /repos/:o/:r/collaborators/:login/permission` with GraphQL `repository(owner, name) { viewerPermission }` (when checking the authenticated viewer) or `collaborators(query: $login)` / existing GraphQL query fields, preserving exact push/write/admin semantics (`ADMIN`, `MAINTAIN`, `WRITE`).
2. **Hold labels (`packages/cli/src/hold.ts`, `packages/core/src/github/hold.ts`):**
   - Resolve the PR node ID and label node ID in the existing `HoldOwnership` GraphQL query (`packages/cli/src/hold.ts`) and apply/remove `quest:active` via `addLabelsToLabelable` and `removeLabelsFromLabelable` mutations (falling back to label creation only when `quest:active` does not yet exist on the repository).
3. **PR/comment writes (`packages/cli/src/writes.ts`):**
   - Switch `close`, `edit`, and issue-level `comment` to GraphQL mutations (`closePullRequest`, `updatePullRequest`, `addComment`), matching `resolve` and review-thread `comment` which already use GraphQL. Keep `open` on REST `POST /pulls` only where cross-fork `head_repo` disambiguation requires it, or use `createPullRequest` for same-repo PRs.
4. **Tests:**
   - Update/add tests covering label add/remove, PR edit/close/comment, missing-label creation, and permission checks (`ADMIN`/`MAINTAIN`/`WRITE` vs `READ`/`TRIAGE`) over GraphQL.
