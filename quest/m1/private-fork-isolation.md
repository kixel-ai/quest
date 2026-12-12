# [S] Stop attributing private-fork sessions to their public parent

## Goal

Stop Quest from attributing sessions, reviews, host runs, transcripts, or cached responses on a private fork (such as a GitHub security advisory's temporary private fork) to its public parent repository. `base()` and `destination()` in `packages/cli/src/claims.ts` stop walking at a private repository, and `send.ts`, `review-record.ts`, transcript upload, `host-runs.ts`/`host-logs.ts`, and `response-cache.ts` never send or log a private fork's slug, PR, or session to a public repository's records or on-disk cache.

Non-goals: building a private-fork review or merge workflow on Kixel Quest, changing how public contributor forks walk up to their public upstream, or retroactively purging existing historical records.

## Plan

Decided 2026-12-11 (maintainer, `/quest-import` follow-up alongside [kixel-ai/quest#1843](https://github.com/kixel-ai/quest/issues/1843)):

- ✅ **Stop fork-chain walks at private repositories**: a private fork (including a temporary GitHub security advisory fork) must never walk up to its public parent repository via `base()`/`destination()`, preventing private-fork sessions, PR URLs, transcripts, review runs, host-run slugs, or cached GitHub responses from leaking into the public parent's records or local response cache.

Implementation guidance:

- **`packages/cli/src/claims.ts`**:
  - Read and validate `private` (`typeof info.private === "boolean"`, failing loud if absent) in `repositoryInfo()`, and expose `private` (and whether the repository is a private fork, `self.private && self.parent !== null`) on `Info` / `Upstream.github` / `destination()`.
  - Update `base()` to stop walking whenever `up.private` is `true` (`while (!up.private && up.parent !== null && ...)`), so both `upstream()` and `destination()` resolve a private fork to itself rather than walking to its public parent. Keep `fixed: self.parent === null` in `destination()` so a fork's served status is never cached as immutable.
- **`packages/cli/src/send.ts` and transcript upload (`packages/cli/src/transcripts.ts`)**:
  - Because `destination()` stops at a private repository, `prepare()` in `send.ts` resolves a private fork's queued sessions (and `reportIncident()`) to the private fork itself; when Kixel Quest does not serve it, `prepare()` drops the group without running `token-max`, without naming it in heartbeats (`noteGroup()`), and without posting session records, decisions, or transcripts (`sendTranscripts()`, and future ingest uploads per [transcript-upload.md](/quest/m1/transcript-upload.md)) under the public parent.
  - Verify `routed()` in `send.ts` never pulls a sub-agent session run inside a private fork into a public parent session's upload group.
- **`packages/cli/src/review-record.ts`**:
  - Because `upstream()` stops at a private repository, `openPull()` stays on the private fork instead of matching or probing the public parent's PRs or posting runs/outcomes to the public parent.
  - Preserve unserved-fork handling in `requirePosting()` and `recordRounds()` when `up.github` is a private fork (where `same(head, repository)` is now `true` so the old `pull.fork` fallback flag alone would be `false`), ensuring unserved private forks do not post to Kixel Quest or attribute runs to the public parent.
- **`packages/cli/src/host-runs.ts`, `packages/cli/src/test.ts`, and `packages/cli/src/host-logs.ts`**:
  - Ensure `host-runs/` and `cache-savings/` never upload a private fork's `owner/repo` slug to `/ingest/host-metrics` (which is readable via `quest_ro`): keep `repository` nullable (`null`) when redacting temporary GitHub advisory fork slugs (e.g. `*-ghsa-*`) locally in `host-runs.ts` and drop or null unserved repository slugs in `host-logs.ts` before uploading.
- **`packages/cli/src/response-cache.ts` and `packages/core/src/github/client.ts`**:
  - Do not persist responses for private repositories (or PRs/resources carrying `private: true` on the repository or `base.repo`/`head.repo`, or `/security-advisories` paths) into `diskResponseCache` (`$XDG_CACHE_HOME/quest/github`), and avoid recording private-fork slugs in `packages/cli/src/github-requests.ts` route logs.
- **Tests**:
  - Add unit tests in `test/claims.test.ts` (or `test/send.test.ts`, `test/review-forks.test.ts`, `test/host-runs.test.ts`, `test/host-logs.test.ts`, `test/response-cache.test.ts`) proving:
    - `base()`, `upstream()`, and `destination()` stop at a private fork whose public parent holds `quest/README.md`, while public forks still walk to their public parent.
    - `sendPass` drops an unserved private fork's sessions without posting records, heartbeats, decisions, or transcripts to the public parent, and excludes private-fork sub-agents from public-parent uploads.
    - `review-record.ts` never attributes a private fork's PR/review to its public parent.
    - `host-runs.ts` / `host-logs.ts` never send a private fork's slug to `/ingest/host-metrics`.
    - `response-cache.ts` / `GitHubReader` never caches responses for private repositories on disk.

## Related

- [Add opt-in read-only quest advisories command](/quest/m1/advisories-command.md) - surfaces draft/triage security advisories and their temporary private-fork PRs
- [An opted-in host uploads its new sessions' transcripts to its ingest server](/quest/m1/transcript-upload.md) - relies on `destination()` and record enrollment so unserved private forks upload no transcripts
