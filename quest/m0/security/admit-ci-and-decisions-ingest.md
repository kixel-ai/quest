# [S] Require repository admission and push access on /ingest/decisions and token-posted /ingest/ci

## Goal

Close the authorization gap left after [kixel-ai/quest#2664](https://github.com/kixel-ai/quest/pull/2664) so no static ingest token holder can write rows to `decisions`, `ci_runs`, `ci_stages`, or `benchmarks` for a repository the Kixel Quest App does not admit or that the token holder cannot push to, by resolving the repository names already carried on the wire (`run.repository` and every `decisions[].repository`) on the server without changing any wire schema or breaking older CLIs.

Non-goals: adding new `repositoryId` fields to `CiUpload` or `DecisionUpload` (which would break `server-skew` and older CLI senders for tables that store only repository names), weakening GitHub Actions OIDC claim verification on `/ingest/ci`, or retiring `/ingest/decisions` ahead of [retire-server-decisions-turns-and-quota.md](/quest/m1/slim-quest/retire-server-decisions-turns-and-quota.md).

## Plan

Implementation:

- **Admit by existing wire repository names (`packages/server/src/endpoint.ts`, `packages/server/src/ingest.ts`, `packages/server/src/endpoints/ci.ts`, `packages/server/src/endpoints/decisions.ts`)**:
  - Extend `Post["admit"]` and `checkAdmission` (`packages/server/src/ingest.ts`) to support repository-name admission (`CiUpload` via `upload.run.repository` and `DecisionUpload` via all distinct `d.repository` values in `upload.decisions`) without altering the existing `repositoryId`-checked path for `RecordUpload`, `ReviewUpload`, `HoldUpload`, `MergeUpload`, and `QueueUpload`.
  - Resolve each named repository through `repositories(db)` (`packages/server/src/admission.ts`), which already excludes names taken over by another repository, and verify push access for every resolved repository with `writable(poster, targets, config)`.
  - Return `422` (and write zero rows) if any named repository is not admitted by the App or the poster cannot push to it; return `503` (same `Unconfirmed` handling as the other endpoints) when GitHub push verification is unavailable.
  - In `packages/server/src/endpoints/ci.ts`, return `{ rows: ci(upload, poster.sender.host), admit: upload }` when `poster.kind === "token"`, keeping OIDC-authenticated `/ingest/ci` posts bound to their verified Actions token claims as today.
  - In `packages/server/src/endpoints/decisions.ts`, return `{ rows: decisions(upload), admit: upload }` (rejecting the entire upload if any decision names an unadmitted or non-writable repository). Existing pre-#2497 CLI decision uploads continue to work for repositories the sender can push to until [retire-server-decisions-turns-and-quota.md](/quest/m1/slim-quest/retire-server-decisions-turns-and-quota.md) removes the route.
- **Tests (`packages/server/test/`, `tests/e2e/ingest/`)**:
  - Add negative and positive authorization tests for both `/ingest/decisions` and static-token `/ingest/ci`:
    1. A valid static token naming an unrelated, unadmitted, or non-writable repository returns `422` and inserts zero rows into `decisions`, `ci_runs`, `ci_stages`, and `benchmarks`.
    2. A `/ingest/decisions` batch mixing one writable repository and one non-writable repository fails whole (`422`) and inserts zero rows.
    3. A repository whose name was taken over or removed from App admission returns `422`.
    4. Static-token `/ingest/ci` passes when admitted and writable; OIDC `/ingest/ci` stays bound to its run claims.
    5. Unavailable push-access verification (`canPush` failure / absent App) returns `503` without writing rows.
  - Run `just check` (including `server-skew`) and `just test`.

## Closes

- [#2670](https://github.com/kixel-ai/quest/issues/2670)

## Related

- [Retire server decisions, turns, empty polls, and GitHub quota endpoints once no host sends them](/quest/m1/slim-quest/retire-server-decisions-turns-and-quota.md) - removes `/ingest/decisions` once no active host sends it
