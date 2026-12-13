# [S] Stop attributing private-fork sessions to their public parent

## Goal

Stop Quest from attributing sessions, reviews, host runs, transcripts, or cached responses on a private fork of a public repository (such as a GitHub security advisory's temporary private fork) to its public parent repository. `base()` and `destination()` in `packages/cli/src/claims.ts` stop walking when a private repository's parent is public (`up.private && !parent.private`), and `send.ts`, `review-record.ts`, transcript upload, `host-logs.ts`, and `response-cache.ts` never send or log a private-of-public fork's slug, PR, or session to a public repository's records or on-disk cache.

Non-goals: building a private-fork review or merge workflow on Kixel Quest, changing how public contributor forks walk up to their public upstream or how private forks of private repositories walk up to their private upstream, disabling response caching for ordinary private Quest repositories, or retroactively purging existing historical records.

## Plan

Decided 2026-12-11 (maintainer, `/quest-import` follow-up alongside [kixel-ai/quest#1843](https://github.com/kixel-ai/quest/issues/1843) and review-round-1 decision on [kixel-ai/quest#1856](https://github.com/kixel-ai/quest/pull/1856)):

- ✅ **Stop fork-chain walks across the private-to-public boundary only**: `base()`/`destination()` stop only when a private repository's parent is public (`up.private && !parent.private`), preserving walks for private forks of private upstreams (and public forks of public upstreams) while preventing private-of-public forks from leaking sessions, PR URLs, transcripts, review runs, or cached responses into the public parent's records.
- ✅ **Upload-time unserved-slug nulling in `host-logs.ts`**: replace any producer-side `*-ghsa-*` naming heuristic with upload-time nulling of unserved repository slugs in `host-logs.ts`.
- ✅ **Narrow response-cache bypass**: bypass `diskResponseCache` only for `/security-advisories` requests and private-of-public forks so ordinary private Quest repositories keep ETag/TTL caching.

Implementation guidance:

- **Verify GHSA temporary private fork metadata first**:
  - Before writing the fork-walk and cache plumbing, inspect a real `GET /repos/{owner}/{repo}-ghsa-*` response for a draft/triage security advisory's temporary private fork to confirm its `private`, `fork`, and `parent` (including `parent.private`) fields, and record the observed shape in the implementation PR's `## Validation`.
  - If GitHub returns `fork: false` or `parent: null` for GHSA temporary forks, `repositoryInfo()` already yields `parent: null` and never walks to the public parent; document that finding and surface whether any `claims.ts` / `review-record.ts` / `response-cache.ts` fork-walk plumbing should be trimmed before shipping unneeded complexity (upload-time unserved-slug nulling in `host-logs.ts` and `/security-advisories` cache bypass still apply regardless).
- **`packages/cli/src/claims.ts`**:
  - Read and validate `private` (`typeof info.private === "boolean"`, failing loud if absent) in `repositoryInfo()`, and when `parent` is present also read and validate `parent.private` (`typeof parent.private === "boolean"`, failing loud if absent), exposing `private` and whether the repository is a private-of-public fork (`self.private && self.parent !== null && !self.parent.private`) on `Info` / `Upstream.github` / `destination()`.
  - Update `base()` to stop walking only when the current repository is private and its parent is public (`while (up.parent !== null && !(up.private && !up.parent.private) && (await has(client, up.parent.repository, ...)))`), so private forks of public parents resolve to themselves (without probing the public parent's `quest/README.md`), while private forks of private upstreams and public forks of public upstreams continue walking to their upstream. Keep `fixed: self.parent === null` in `destination()` so a fork's served status is never cached as immutable.
- **`packages/cli/src/send.ts` and transcript upload (`packages/cli/src/transcripts.ts`)**:
  - Because `destination()` stops at a private-of-public fork, `prepare()` in `send.ts` resolves a private-of-public fork's queued sessions (and `reportIncident()`) to the fork itself; when Kixel Quest does not serve it, `prepare()` drops the group without running `token-max`, without naming it in heartbeats (`noteGroup()`), and without posting session records, decisions, or transcripts (`sendTranscripts()`, and future ingest uploads per [transcript-upload.md](/quest/m1/transcript-upload.md)) under the public parent.
  - Verify `routed()` in `send.ts` never pulls a sub-agent session run inside a private-of-public fork into a public parent session's upload group.
  - Private forks of served private upstreams continue to resolve to their private upstream and upload normally.
- **`packages/cli/src/review-record.ts`**:
  - Because `upstream()` stops at a private-of-public fork, `openPull()` stays on the fork instead of matching or probing the public parent's PRs or posting runs/outcomes to the public parent.
  - Preserve unserved-fork handling in `requirePosting()` and `recordRounds()` when `up.github` stopped at a private-of-public fork (where `same(head, repository)` is now `true` so the old `pull.fork` fallback flag alone would be `false`), ensuring unserved private-of-public forks do not post to Kixel Quest or attribute runs to the public parent.
- **`packages/cli/src/host-logs.ts`**:
  - At upload time in `host-logs.ts` (with no `*-ghsa-*` producer heuristic in `host-runs.ts`), null any `repository` slug on `gateRuns` and `cacheSavings` entries that Kixel Quest does not serve before uploading to `/ingest/host-metrics` (which is readable via `quest_ro`), failing closed to `null` when Kixel Quest's served repository list cannot be verified so unserved private forks — regardless of naming — never leak their slugs.
- **`packages/cli/src/response-cache.ts`, `packages/core/src/github/client.ts`, and `packages/cli/src/github-requests.ts`**:
  - Bypass `diskResponseCache` (`$XDG_CACHE_HOME/quest/github`) only for `/security-advisories` paths and private-of-public forks (detecting `private && fork && parent?.private === false` on repository metadata responses and propagating/remembering the opt-out for follow-up requests against that fork), keeping ETag/TTL caching enabled for ordinary private Quest repositories.
  - Avoid recording `/security-advisories` paths and private-of-public fork slugs in `packages/cli/src/github-requests.ts` route logs.
- **Tests**:
  - Add unit tests in `test/claims.test.ts` (or `test/send.test.ts`, `test/review-forks.test.ts`, `test/host-logs.test.ts`, `test/response-cache.test.ts`) proving:
    - `base()`, `upstream()`, and `destination()` stop at a private fork whose public parent holds `quest/README.md`, while both public forks of public upstreams and private forks of private upstreams still walk to their upstream.
    - `sendPass` drops an unserved private-of-public fork's sessions without posting records, heartbeats, decisions, or transcripts to the public parent, excludes private-of-public fork sub-agents from public-parent uploads, and still resolves private forks of served private upstreams.
    - `review-record.ts` never attributes a private-of-public fork's PR/review to its public parent.
    - `host-logs.ts` nulls unserved `repository` slugs on `gateRuns` and `cacheSavings` (and fails closed to `null` when served status is unavailable) before uploading to `/ingest/host-metrics`, while preserving served slugs.
    - `response-cache.ts` / `GitHubReader` bypasses disk caching for `/security-advisories` requests and private-of-public forks while continuing to cache ordinary private repositories.

## Related

- [Add opt-in read-only quest advisories command](/quest/m1/advisories-command.md) - surfaces draft/triage security advisories and their temporary private-fork PRs
- [An opted-in host uploads its new sessions' transcripts to its ingest server](/quest/m1/transcript-upload.md) - relies on `destination()` and record enrollment so unserved private forks upload no transcripts
