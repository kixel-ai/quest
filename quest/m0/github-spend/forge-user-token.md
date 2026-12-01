# [M] Read forge misses on the asker's own token

## Goal

A `/forge` read the index cannot answer goes to GitHub on the asking person's own user access token, never an installation's, so people's `quest` activity cannot spend the Worker's budget. A person without a usable token is told to sign in at kixel.quest again.

Non-goals: what the index answers itself, and the [GitHub API proxy](/quest/m0/github-proxy.md)'s `gh` traffic.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan`): ✅ every `/forge` miss goes on the asker's token (rejected: keeping misses on the installation token and making them conditional or indexed, which leaves the budget shared, and reads like `comments?since=` can never be conditional). This replaces [forge-spent-reads](https://github.com/kixel-ai/quest/blob/1f935112/quest/m0/forge-spent-reads.md), deleted with this plan: Kixel Quest's quota can no longer be spent by a `/forge` read, so the CLI needs no fallback to GitHub for it.

Since the webhook and reconcile cuts, `forge` is the largest caller on kixel-ai: 1,793 of about 6,470 paid requests in the three windows ending 2026-12-01 01:59Z to 03:59Z, nearly all with no 304 (`pulls?per_page,state`, `rules/branches/*`, `branches/*`, `issues/:x/comments?since`, `issues/:x/timeline`, `pulls/:x/comments?since`, `activity`, `pulls/:x`, `pulls/:x/commits`).

- Build the `/forge` read path's GitHub client on `auth.userToken` instead of `charged(env, { asker }, …)` on the installation. A person's ETags differ from the installation's, so any conditional cache is keyed by person.
- GitHub refusing the person's own limit answers like today's per-person limit: a 429 naming when to retry. Delete Kixel Quest's own per-person forge budget (`gate_spend` points for forge askers, the `Asker` path and `RESERVE` for forge reads in `spend.ts`); `RESERVE` stays for background reads.
- In [github-proxy](/quest/m0/github-proxy.md), the rule "use the installation token for viewer-independent reads while above reserve" becomes "the caller's token", with one less credential scope to partition.
- No usable token: refuse with the sign-in message in a status `quest` reports and does not treat as a dropped login.

Tests: against the fake GitHub, with every installation's limit spent, `quest status` and `quest pr view` through the forge still read on the asker's token; two people's reads never share a cached answer; GitHub's rate limit on the asker's token is a 429 with the reset; no token is refused with the sign-in message.

Verify in production: a day after deploy, installations show no `forge` spend in `github_spend`.

## Related

- [Check membership and review push access on the person's own token](/quest/m0/github-spend/user-token-checks.md) - the same move for membership and review checks
