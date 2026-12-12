# [S] Add opt-in read-only quest advisories command

## Goal

Add an opt-in, strictly read-only `quest advisories` command that prints a repository's open `draft` and `triage` GitHub security advisories and their temporary private-fork open PRs directly to the maintainer, with no disk caching, telemetry, or public outputs, and without dispatching private-fork PRs into the ordinary PR or review loop. Distinguish "0 advisories" from a token lacking advisory read access.

Non-goals: surfacing advisories in `/quest-run`, `quest unblocked`, `quest waiting`, or `quest pr list`; running `quest review`, `/quest-iterate`, or `/quest-merge` on private-fork PRs; mutating advisories (severity, private-fork creation, publishing, CVE requests); or caching advisory or private-fork data on disk or in Kixel Quest.

## Plan

Decided 2026-12-11 (maintainer, `/quest-import` on [kixel-ai/quest#1843](https://github.com/kixel-ai/quest/issues/1843) and review-round-1 decision on [kixel-ai/quest#1856](https://github.com/kixel-ai/quest/pull/1856)):

- ✅ **Opt-in, strictly read-only `quest advisories` command**: surface draft and triage advisories directly to the maintainer through a standalone `quest advisories` command (and optionally `/quest-import` per [separate-quest-import-loop.md](/quest/m1/separate-quest-import-loop.md), never `/quest-run`), with zero disk caching, zero telemetry, zero public outputs, and no private-fork dispatch into the ordinary PR/review loop (rejected: closing `#1843`; full L-sized private-fork review/dispatch loop in `/quest-run`).
- ✅ **Distinguish empty from unauthorized (verify `200 []` vs `403`/`404` during implementation)**: never conflate missing advisory read access with "0 advisories" and never probe beyond the caller's permissions; verify GitHub's `security-advisories` response for missing scope and insufficient repository role before settling the empty-result check and wording.

Implementation guidance:

- **Verify GitHub's `security-advisories` access behavior first**:
  - Before implementing the empty-vs-unauthorized handling, test `GET /repos/{owner}/{repo}/security-advisories?state=draft` and `?state=triage` against GitHub's API (and docs) with a token lacking `repository_advisories:read` and with a token whose caller lacks admin, security-manager, or advisory-collaborator role, recording the observed status codes (`403`/`404` vs `200 []`) in PR `## Validation`.
  - If GitHub filters unpublished advisories into `200 []` when the caller lacks role/scope access, handle `200 []` explicitly without misclaiming zero advisories exist (either by verifying role where possible without extra permission-probing calls or by qualifying plain empty output as `"0 draft/triage advisories visible to this token"`, raising a maintainer decision if choosing between a role gate and visibility-qualified output).
- **Direct, uncached, unlogged GitHub reads (`packages/cli/src/advisories.ts`, `packages/cli/src/main.ts`, `packages/cli/src/github.ts`)**:
  - Resolve the target GitHub repository from `--remote` (default `origin`) directly from git remote config (avoiding `KixelQuest` / `/forge` and any on-disk metadata cache).
  - Construct a read-only `GitHubReader` on the caller's GitHub token (`GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`) with **no `ResponseCache`** (bypassing `diskResponseCache` / `$XDG_CACHE_HOME/quest/github`) and **raw `fetch`** (bypassing `countGitHubRequests` / `$XDG_STATE_HOME/quest/github-requests/<hour>.routes` so advisory endpoints and temporary private-fork slugs never touch disk logs or quota telemetry).
  - Fetch paginated `GET /repos/{owner}/{repo}/security-advisories?state=draft&per_page=100` and `?state=triage&per_page=100` using `link(response, "next")`.
  - When GitHub returns `403` or `404` on `security-advisories`, stop without probing extra endpoints and surface a clear permission/unavailable error naming `repository_advisories:read` (non-zero exit), never conflating it with 0 advisories; apply the `200 []` visibility/role handling settled by the API verification step above.
  - For each advisory with a `private_fork`, fetch paginated `GET /repos/{forkOwner}/{forkRepo}/pulls?state=open&per_page=100` on the same uncached, unlogged `GitHubReader`; if GitHub returns `403`/`404` for that fork, mark that advisory's fork PRs as unavailable rather than silently reporting 0 PRs.
- **Output (`quest advisories [--remote <name>] [--json]`)**:
  - Print directly to stdout only (never writing files, quest entries, PR bodies, or telemetry). Include GHSA ID, state (`draft`/`triage`), severity, created/updated timestamps (and age in plain output), advisory URL, temporary private-fork status, and each open private-fork PR's number, URL, draft state, and updated timestamp — omitting advisory descriptions/summaries by default to minimize accidental paste exposure.
  - On a `200 []` result (using the verified empty/visibility wording or role check from the API verification step above), print a clear empty-state message in plain mode (and `[]` in `--json`) with exit code `0`.
  - Document `quest advisories` in `README.md` consistent with `--help` output.
- **Tests (`test/advisories.test.ts`)**:
  - Use synthetic HTTP fixtures to prove:
    - `draft` and `triage` pagination, severity/age formatting, and private-fork open PR listing (including per-fork 403/404 unavailable handling).
    - Clear distinction between `200 []` (exit 0, matching the verified empty/visibility behavior) and `403`/`404` lacking `repository_advisories:read` (non-zero error naming the permission, with no extra permission-probing requests).
    - Zero writes to `XDG_CACHE_HOME/quest/github` (`response-cache`) and `XDG_STATE_HOME/quest/github-requests` (request counts/routes), and zero calls to Kixel Quest endpoints.

## Closes

- [#1843](https://github.com/kixel-ai/quest/issues/1843)

## Related

- [Stop attributing private-fork sessions to their public parent](/quest/m1/private-fork-isolation.md) - ensures working in an advisory's temporary private fork never sends or logs its slug, PR, or session under the public parent repository
- [Split /quest-import out of /quest-run into its own loop](/quest/m1/separate-quest-import-loop.md) - standalone triage boundary; advisories surface via `quest advisories` (or `/quest-import`), never `/quest-run`
