# [M] Make session routing, local hold liveness, review recording, and experiment gating work cleanly without ingest config

## Goal

Let standalone hosts with no ingest configuration (no `ingest.json`, no `QUEST_INGEST_URL`, and no `QUEST_INGEST_TOKEN`) run the full quest coordination, PR hold, and review loop cleanly instead of failing, printing Kixel-ingest noise, or drawing Kixel internal A/B arms — while keeping configured hosts and broken/partial fleet configs loudly enforced and byte-for-byte unchanged:

- **`quest records route` without ingest config:** stop exiting 2 when a user skipped optional `quest setup` hooks, has not yet trusted Codex hooks, or uses another agent harness on an unconfigured host.
- **Local single-host ended-hold detection:** persist local hold-owner records and evaluate `gone(sessionProcess)` on the newest local owner when unconfigured so `quest pr hold --takeover=ended`, `quest pr status` (`idle abandoned`), and `quest next` work on a single machine without `ingest.json`.
- **Quiet review recording on unconfigured hosts:** silence `; post skipped: this host has no ingest configuration` in `quest review` and avoid accumulating uncommitted `pending` finding outcomes locally.
- **Skip Kixel internal A/B experiments without ingest:** keep unconfigured hosts on the nominal control ladder (`arm: null`, `cohort: null`, no `--excluded` flag) instead of flipping 25% of external PRs between experiment arms whose outcomes are never uploaded.

Non-goals: changing behavior when an ingest target or `QUEST_INGEST_URL` is configured, removing `kixel.quest` telemetry support ([2026-11-22 decision](/docs/decisions/2026-11-22-public-quest-cli.md)), or adding cross-host hold sync without a server.

## Plan

1. **Shared unconfigured-host helper (`packages/cli/src/telemetry/tokens.ts`):**
   - Define "unconfigured" consistently across all four steps below as: `ingestTarget(env) === null` **and** `QUEST_INGEST_URL` is unset (matching `reviewedPull()` in `packages/cli/src/telemetry/pr-state.ts`), so a Kixel host with `QUEST_INGEST_URL` set but a missing token still counts as configured and complains loudly instead of silently dropping telemetry.
   - Where callers should not crash on a broken config file (such as `ingest.json` with mode 644 during `quest next` or `questWriters()`), catch `ingestTarget()` errors, emit a warning, and treat the host as configured.

2. **Graceful `quest records route` when unconfigured (`packages/cli/src/commands/telemetry.ts`, `packages/cli/src/telemetry/route-command.ts`):**
   - `readRouting()` and `readRole()` are only consumed by telemetry upload (`packages/cli/src/telemetry/send.ts`) and telemetry branch tracking (`packages/cli/src/review/routing.ts`), yet `quest next --json` emits `routeCommand` unconditionally and `/quest-run` / `/quest-start` run `quest records route`.
   - In `registerRecords()`'s `route` action, still parse and validate CLI flags through `routeCommand()` and `routeOptions()` (using `given ?? "claude"` when no session env is present) so malformed invocations still exit 2.
   - When the host is unconfigured, skip requiring `quest setup` hook interception (`--claude-session`, Codex `PreToolUse` rewrite) or agent session env vars and exit 0 quietly (still writing local routing state if hook/session identity is present, or no-oping cleanly when absent).
   - Keep strict hook and session enforcement unchanged whenever the host is configured so fleet telemetry never silently drops routing.

3. **Local single-host hold-owner tracking (`packages/cli/src/pr/hold-owners.ts`, `packages/cli/test/hold-owners.test.ts`):**
   - Today `recordHold()`, `resumeHolds()`, and `holdEnds()` return early or report `"this host has no ingest token, so whether its session ended is unknown"` whenever `ingestTarget(deps.env) === null`, even though `sessionProcess()` and `gone()` operate purely on local OS PID + boot/start identity.
   - Extend `Kept` so `url: string | null` represents a local-only hold record on an unconfigured host. Persist local records in `recordHold()` and refresh them in `resumeHolds()` without ingest config (skipping remote `post()` when `url === null`).
   - Prune stale local-only records (`url === null`) older than `RESUMABLE` (30 days) by `Date.parse(kept.owner.goneAt ?? kept.owner.at)` inside `recordHold()` (as well as `flushHolds()` and `holdEnds()`), so abandoned or closed-PR holds stay bounded without relying on background flushes.
   - In `holdEnds()`, when the host is unconfigured, collect all local records matching `(repositoryId, number, key)` and judge **only the record with the newest `owner.at`** (matching the server's latest-owner semantics so an earlier exited session can never evict a newer live session sharing the same label key):
     - If no local record exists for this host, return `{ unknown: "no local session record for this hold on this host" }`.
     - If the newest record has `process === null` (for example, a handoff or platform without process start identity), treat it as `{ unknown: "<harness> session <id> has no tracked local process" }`, never `ended`.
     - If `gone(newest.process)` is true (or `newest.owner.goneAt !== null`) AND GitHub's hold author `login` matches `viewer()`, return `{ ended: { harness, session, host, at } }` (persisting `goneAt` on first detection); otherwise return `{ unknown: "<harness> session <id> on host <host> has not been found gone" }`.
   - Preserve existing remote `prState` lookup and security checks verbatim whenever the host is configured.

4. **Silence unconfigured ingest skip in `quest review` (`packages/cli/src/review/queue.ts`, `packages/cli/src/review/record.ts`, `packages/cli/src/review/state.ts`, `packages/cli/src/commands/review.ts`):**
   - Distinguish an unconfigured host from a missing-token host (`QUEST_INGEST_URL` set without token) or actual queue/upload failures (`cannot queue review: ...`, `review upload permanently skipped`).
   - When the host is unconfigured, omit `post` from the recorded result (printing clean `record https://...` without `; post skipped: ...`) and drop `pending` outcomes explicitly in `packages/cli/src/review/state.ts` (since `markCommitted({ at: null })` leaves `saved.pending` untouched) so settled findings do not pile up across local rounds.
   - Keep warning and reporting `post skipped: ...` loudly on partial/broken ingest configs and real queue failures.

5. **Skip Kixel A/B experiment draws without ingest (`packages/cli/src/review/models.ts`, `packages/cli/src/review/review.ts`, `packages/cli/src/pr/next/route.ts`, `packages/cli/src/commands/review.ts`):**
   - Gate writer experiment enrollment in `questWriters()` (`packages/cli/src/review/models.ts`), review experiment drawing in `drawn()` (`packages/cli/src/review/review.ts`), and `--excluded` emission in `routeWork()` (`packages/cli/src/pr/next/route.ts`) on `enrolled` (true when configured, or on ingest config parse error with warning; false when unconfigured).
   - Unconfigured hosts stay on the nominal control ladder (`arm: null`, `cohort: null`, `excluded: null`), while configured hosts keep byte-identical cohort hashing, arm selection, and telemetry recording.

6. **Verification:**
   - Add unit tests in `packages/cli/test/` covering: unconfigured vs `QUEST_INGEST_URL`-without-token distinction; `quest records route` exiting 0 with valid flags and 2 with invalid flags when unconfigured (and still enforcing hooks when configured or partial); `recordHold` + `resumeHolds` + `holdEnds` newest-`owner.at` selection when two sessions share a hold key, `process === null` staying `unknown`, dead-PID detection, `viewer()` mismatch refusal, and 30-day pruning in `recordHold()`; `quest review` text/JSON output + dropping `pending` outcomes when unconfigured vs loud failure when `QUEST_INGEST_URL` lacks a token; and `questWriters()` / `drawn()` / `routeWork()` returning nominal control arms without `--excluded` when unconfigured, unchanged hashed arms when configured, and warn-and-continue on malformed `ingest.json`.
   - Run `just check` and `just test`.
