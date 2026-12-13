# GitHub API rate-limit resilience

## Goal

Cut `quest` CLI's charged GitHub REST `core` usage across multi-host fleets by ~68% (from ~542 req/hr to ~173 req/hr, ~3.5% of a 5,000/hr bucket) via GraphQL migrations and permanent immutable-SHA / 24h rename caching, and block high-burn per-job `gh` log scrapes in `quest hook`—while keeping `kixel.quest` strictly visibility-and-metrics-only (`quest/README.md`) and delegating host-side `gh` reserve guards (`core.remaining < 500`) and `bin/runner-waits` ClickHouse migration to [kixel-ai/dotfiles#1105](https://github.com/kixel-ai/dotfiles/issues/1105).

## Plan

On 2026-12-13 (`20:11–20:20 UTC`), a single agent session looped `gh run view --repo moq-dev/moq --job <id> --log` across 15 nightly runs (~1,414 jobs, ~4,600 REST calls in ~5 minutes), draining the shared `gh` OAuth (`gho_`) bucket to `0/5,000` across all 9 fleet hosts and blocking `quest review` and `quest merge`. A 7-day fleet audit of `.routes` logs showed `quest` itself averages ~542 charged `core` req/hr (~91.1k/week across 9 hosts, with 54% free `304` hits; `quest/m1/slim-quest/slim-review-and-status.md` also recorded a 14-day REST peak of 61.6% with zero exhaustions) while GraphQL stays at 78.7–97% headroom.

Settled decisions (2026-12-13, `/quest-plan` and Round 1 review redesign):
- ✅ **Trim to the five self-contained CLI quests + `dotfiles#1105`** — `hook-gh-job-logs.md`, `review-graphql-preflight.md`, `graphql-holds-and-writes.md`, `immutable-git-cache.md`, and `repo-metadata-ttl.md` remove ~62k of `quest`'s ~91.1k/week charged REST calls (~68%) and shift `iterate`/`ready`/`release`/comment mutations to GraphQL alongside [kixel-ai/dotfiles#1105](https://github.com/kixel-ai/dotfiles/issues/1105)'s host reserve guard and ClickHouse `runner-waits`.
- ✅ **Drop the `kixel.quest` `GET /github/*` read-through proxy and keep `quest/README.md` untouched** (rejected: adding a server-side GitHub proxy on `kixel.quest`, which reverses the 2026-12-01 visibility-only boundary, creates private-repo access-control and token-scoped `GET /repos` permission hazards, and requires unsubscribed webhook events for a bucket already down to ~3.5% baseline use).
- ✅ **Drop the dedicated `quest` CLI GitHub App (`ghu_`) setup and auth quests** (rejected: adding a second write-scoped GitHub App without a reproducible same-user `/rate_limit` delta proof contradicting GitHub's documented shared user rate limit, and risking 8-hour token rotation wiping `ResponseCache` keys; revisit only if post-change telemetry shows sustained REST pressure).
- ✅ **Block `gh run view ... --job ... --log` in `quest hook` (`PreToolUse`)** — directs agents to single-call `GET /repos/:o/:r/actions/runs/:id/logs` zip (~300× fewer calls) with `QUEST_USER_ASKED=1` escape hatch (rejected: also blocking `gh api --paginate` in loops; leaving `quest hook` untouched).

Overlaps: coordinate `packages/cli/src/review-record.ts` and `packages/cli/src/response-cache.ts` edits with [kixel-ai/quest#1890](https://github.com/kixel-ai/quest/pull/1890) so private-of-public forks and `/security-advisories` keep bypassing the local response cache.
