# [S] Migrate hold labels, PR/comment writes, and permission checks to GraphQL

## Goal

Move `quest`'s hold-label mutations and ready-state body update (`packages/cli/src/hold.ts`), PR/comment writes (`packages/cli/src/writes.ts`), and collaborator push-permission checks (`packages/core/src/github/claims.ts`, `packages/core/src/github/signals.ts`, and `packages/core/src/github/review-trust.ts`) from REST `core` to GraphQL so ~5k+ charged `core` calls/week shift to GraphQL and `iterate`, `release`, `ready`, and commenting keep working even if REST `core` is exhausted.

## Plan

1. **Collaborator push-permission checks (`packages/core/src/github/claims.ts:126`, `packages/core/src/github/signals.ts:170`, `packages/core/src/github/review-trust.ts:502`):**
   - All three sites check another account's permission (PR author or status creator), never the viewer (`viewerPermission` does not apply).
   - Extract a shared helper in `packages/core/src/github/` querying GraphQL `repository(owner, name) { collaborators(query: $login, first: 100) { pageInfo { hasNextPage } edges { permission node { login } } } }`, matching exact case-insensitive `node.login === login` and returning a three-state result (`"write" | "no-write" | { unreadable: string }`) so each caller preserves its own refusal/error handling (`claims.ts` `null`, `signals.ts`, and `review-trust.ts` `unreadable` fault). Map `ADMIN` / `MAINTAIN` / `WRITE` to `"write"`, and fall back to REST `/collaborators/:login/permission` only if `hasNextPage` is true without an exact match.
2. **Hold labels & `ready` body clear (`packages/core/src/github/hold.ts:26`, `packages/cli/src/hold.ts`):**
   - Extend the `HoldOwnership` GraphQL query in `packages/core/src/github/hold.ts:26` to also read the repository's `quest:active` label node ID (`label(name: "quest:active") { id }`) alongside `pullRequest.id`.
   - Apply and remove `quest:active` in `packages/cli/src/hold.ts` via GraphQL `addLabelsToLabelable` and `removeLabelsFromLabelable` mutations (falling back to label creation only when `quest:active` does not yet exist on the repository).
   - Also switch `finish()`'s `## Waiting`-clearing body update (`packages/cli/src/hold.ts:93`) from REST `PATCH /pulls/:n` to GraphQL `updatePullRequest` using the snapshot's PR node ID so `quest ready` needs zero REST calls.
3. **PR/comment writes & idempotent retries (`packages/cli/src/writes.ts`, `packages/core/src/github/client.ts:591-604`):**
   - Switch `close`, `edit`, and issue-level `comment` to GraphQL mutations (`closePullRequest`, `updatePullRequest`, `addComment`), matching `resolve` and review-thread `comment` which already use GraphQL. Keep `open` on REST `POST /pulls` where cross-fork `head_repo` disambiguation requires it, or use `createPullRequest` for same-repo PRs.
   - Add confirmation checks in `GitHub.mutationRepeat` (`packages/core/src/github/client.ts:591-604`) for the new GraphQL mutations so transient 5xx/connection-drop retries preserve the same idempotency guarantees REST had (`client.ts:445-460`).
4. **Tests:**
   - Update/add tests covering label add/remove, missing-label creation, `finish()` body update on `ready`, PR edit/close/comment, `mutationRepeat` retry confirmation, and three-state collaborator permission checks across `claims.ts`, `signals.ts`, and `review-trust.ts`.
