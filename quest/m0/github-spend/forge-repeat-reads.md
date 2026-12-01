# [M] Answer repeat forge misses without paying GitHub

## Goal

A `/forge` read the index cannot answer, and a signed-in viewer's brief read, costs the installation nothing when GitHub's answer has not changed since Kixel Quest last read it: answered by a 304, or from the index once a webhook says what changed.

Non-goals: moving these reads onto the viewer's token (rejected in the [epic](/quest/m0/github-spend/README.md)).

## Plan

Decided 2026-11-30 (maintainer, reopened after the plan's first review): ✅ keep misses on the installation token and make repeats free (rejected: the asker's own user token).

Since the webhook and reconcile cuts, `forge` is the largest caller on kixel-ai: 1,793 of about 6,470 paid requests in the three windows ending 2026-12-01 01:59Z to 03:59Z. Nearly all of these routes had no 304: `pulls?per_page,state`, `rules/branches/*`, `branches/*`, `issues/:x/comments?since`, `issues/:x/timeline`, `pulls/:x/comments?since`, `activity`, `pulls/:x`, `pulls/:x/commits`.

- Find each route's caller in the forge read path and in `onGitHub` in `packages/web/src/briefs.ts`, which charges viewers' brief reads as `forge`.
- Send what can be conditional through the installation's conditional client, so an unchanged answer is a 304. A `since=` read keeps its paginated `since` query as the GitHub fallback, sent conditionally: idle `quest wait` polls reuse the same cursor (`packages/core/src/github/wait.ts`), so the same URL revalidates as a 304 until something changes, and a cold cache costs one page, not the whole history. Answer from the index only where it can show it holds every event in the interval, since a dropped webhook followed by a later delivered one would otherwise let `quest wait` advance its reply cursor past the missing reply.
- Index what is cheap to keep current from webhooks, such as a PR's commits and comments, where a repeat read would otherwise pay.
- Keep the person's per-installation forge budget and the reserve as they are.

Tests: a repeat `quest status` and `quest pr view` of an unchanged PR sends only conditional requests that the fake answers 304, and none at all where the index answers; a comment delivered by webhook shows on the next read without a paid request; a brief read twice pays once.

Verify in production: measure `forge` by route before and after as the epic describes, and record it in the PR.
