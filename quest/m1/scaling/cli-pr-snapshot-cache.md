# [M] Adopt kixel.quest PR snapshot cache in CLI next, status, and list

## Goal

Opt read-only CLI sweeps (`quest next`, `quest pr status`, and `quest pr list`) into `POST /ingest/pr-snapshots` on `kixel.quest` for open-PR lists, status snapshots, and changed-file lists when configured with a broker token, falling back transparently to direct brokered GitHub reads whenever the server is unconfigured, unreachable, or does not cover a repository, while keeping every other caller (`quest start`, `abortQuest`, `quest pr land`, `quest pr ready`, `quest review`, `quest wait`) live against GitHub.

Non-goals: changing standalone CLI behavior without `kixel.quest`, caching `quest wait`'s specialized watch queries (`packages/github/src/wait.ts`) or `next/gather.ts` auxiliary reads outside `status.ts`/`files.ts`, or making cached reads the default for ownership/mutation callers.

## Plan

Decided 2026-12-26 (maintainer, `/quest-plan` GitHub quota resilience): ✅ split CLI adoption of `POST /ingest/pr-snapshots` into a follow-up `[M]` quest in `quest/m1/scaling/` behind the server endpoint, opt-in strictly for sweep commands so ownership and write callers stay live (rejected: bundling server cache and CLI adoption into one large PR).

Implementation:

- **CLI snapshot client (`packages/cli/src/telemetry/pr-snapshots.ts`, `packages/cli/src/commands/cli.ts`)**:
  - Add a bounded-timeout client for `POST /ingest/pr-snapshots` using **only** the host's broker credential (`github-broker.json`, never `ingest.json`), with a short failure backoff (e.g. 60s on 5xx/network outage) so an unreachable server never slows down CLI loops.
- **Strictly opt-in sweep wiring**:
  - Make the snapshot cache **opt-in** exclusively for the read-only sweep callers (`quest next`, `quest pr status`, `quest pr list`) for the open-PR list, status snapshot, and changed-files reads that `POST /ingest/pr-snapshots` serves.
  - Keep `openPullRequests`, `pullRequestStatuses`, and `headFiles` live against GitHub by default so claim-ownership and mutation callers (`quest start` / `start.ts:537`, `abortQuest`, `quest pr land`, `quest pr ready`, `quest review`) can never observe a stale cache.
  - When a repository is uncovered by `kixel.quest` (`404`/unadmitted/outside broker `repos=` scope) or the request fails transiently, fall back silently (with a single warning on repeated errors) to direct brokered GitHub GraphQL reads via `readTokenResolver`.
- **Verification**:
  - Unit and integration tests in `packages/cli/test/` verifying: (1) `quest next`, `quest pr status`, and `quest pr list` serve open-PR list, status, and changed-files reads from `POST /ingest/pr-snapshots` with zero direct GitHub GraphQL calls for those reads on cache hit (and never send `ingest.json` tokens); (2) transparent fallback to direct brokered GitHub reads on `404`/`503`/network error; and (3) live GitHub reads preserved by default for `quest start`, `quest pr land`, `quest pr ready`, and `quest review`.
  - Run `just check` and `just test`.

## Required

- [Add webhook-invalidated single-flight PR snapshot cache on kixel.quest](/quest/m1/scaling/server-pr-snapshot-cache.md) - provides the `POST /ingest/pr-snapshots` server endpoint and protocol schema
