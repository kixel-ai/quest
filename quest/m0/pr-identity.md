# [M] quest/core names a PR by its identity

## Goal

`quest` names every PR by its identity: `k<n>` for a PR Kixel Quest hosts, such as `k42`, and the decimal number for a GitHub one, so a hosted PR and a GitHub PR of the same paired repository are never taken for each other. It reads either form wherever it reads a PR today:

- `PullRequest` in `src/core/forge.ts`, today `{ owner, repo, number: number }`, and the other PR shapes there that carry a `number`, on every `/forge/*` request and answer;
- records' `pulls` in `src/core/record.ts`, today `number[]`;
- review posts in `src/core/reviews.ts`, the runs and finding outcomes `quest review` sends to `POST /reviews`, so a passing review of a hosted PR is recorded for landing;
- breakages in `src/core/breakage.ts`, whose culprit `number` and `fix` are numbers today, and `quest usage`, which reads a hosted culprit through Kixel Quest's forge rather than GitHub;
- the `## Caused by` parser, `culprits()` in `src/cli/breakage.ts`, which also accepts `[owner/repo#k<n>](https://kixel.quest/<owner>/<repo>/pull/k<n>)`, in a culprit and in `replaces`;
- the PR argument of `quest merge`, `status`, `wait`, and every other command that takes one (`locate()` in `src/cli/forge.ts`): a hosted PR's URL, `https://kixel.quest/<owner>/<repo>/pull/k<n>`, or a bare `k<n>`.

It lands before Kixel Quest issues any `k<n>`: a GitHub PR goes on the wire as it does today, so the deployed Worker sees no change. The Worker must accept `k<n>` on `POST /reviews` as well as `/forge/*` and `POST /records` before it issues one, or a passing review of a hosted PR cannot be recorded; its quest's rollout check gains `/reviews`, a follow-up for kixel-ai/kixel.quest.

Non-goal: the Worker's side (storage, the hosted counter, its `/forge/*` and `POST /records` parsers, `forge.reverted`, URLs), which kixel-ai/kixel.quest's `quest/m0/forge/migrate/pr-identity.md` owns.

## Plan

Decided 2026-11-28 (maintainer, /quest-plan from kixel.quest's /quest-run): ✅ plan it here, from [kixel-ai/kixel.quest#263](https://github.com/kixel-ai/kixel.quest/pull/263)'s identity scheme (rejected: drop). Kixel Quest decided the scheme on 2026-11-27: a per-repository counter with a letter prefix for hosted PRs, a GitHub PR keeping its number.

Recommended:

- Expand before contract: this client accepts both forms first, so it lands before the Worker issues any `k<n>`.
- One identity type in `quest/core`, ``number | `k${number}` ``, parsed as a positive integer or a string matching `^k[1-9]\d*$`, and refused otherwise. A GitHub PR stays a JSON number on the wire and in memory, so the deployed Worker, every stored record, and every GitHub call are unchanged, and no contract step follows; only a hosted PR is a string. Keep the field named `number`, since renaming it breaks the Worker's pinned import for no gain.
- `GitHubForge` refuses a `k<n>` loudly, as a PR GitHub cannot hold.
- In a clone whose origin Kixel Quest hosts, a bare `k<n>` names that repository's hosted PR and a bare number its paired GitHub PR, both read through Kixel Quest's forge, since the two never collide.

Found 2026-11-28: `quest` neither writes nor parses a `Reverts owner/repo#N` line; only kixel.quest's `forge.reverted` does, so `Reverts owner/repo#k<n>` is the Worker's work, not this quest's.

Tests: each PR shape, a record's `pulls`, and the PR argument accept a number and a `k<n>`, and refuse `k0`, `k`, `042`, `K42`, and `k4.2`; `culprits()` reads a hosted culprit and a hosted `replaces`, and a GitHub one still parses; a GitHub PR is serialized exactly as before, as a differential check against today's fixtures; `GitHubForge` refuses a `k<n>`; a passing review of a hosted PR posts and counts for its head; and a GitHub fix naming a hosted culprit in a paired repository is sent as a breakage and attributed to that culprit in `quest usage`.

## Related

- [Hosted origins](/quest/m0/telemetry/hosted-origins.md) - reads a hosted repository's PRs, whose identities this widens
- [Sessions](/quest/m0/telemetry/sessions.md) - also changes `culprits()`, to keep a reviewer's name
- [Caused by severity](/quest/m0/caused-by-severity.md) - also changes `culprits()`, for a severity; whichever lands second rebases onto the other's regex
