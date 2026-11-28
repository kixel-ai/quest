# [XS] The record sender posts each host's GitHub quota

## Goal

Once an hour, the record sender calls `GET /rate_limit` with the person's own GitHub token, a call that costs no quota, and posts its `core` and `graphql` resources to `https://kixel.quest/quota` as `{host, at, samples[]}`, authorized by the token `quest login` keeps. Each sample is `{resource, limit, used, reset}` as GitHub reports it, and `at` is the epoch second it was sampled, so Kixel Quest's factory page shows each person's quota on each host as a series, and a host draining it shows before agents stall.

Non-goal: the endpoint and the factory page's series, which Kixel Quest already serves.

## Plan

Decided 2026-11-28 (maintainer, /quest-plan from kixel.quest's /quest-run): ✅ planned as its own quest (rejected: drop; folding it into [sessions](/quest/m0/telemetry/sessions.md)). The contract is the Plan of kixel.quest's `quest/m0/github-quota.md` ([kixel-ai/kixel.quest#273](https://github.com/kixel-ai/kixel.quest/pull/273)).

What the deployed `/quota` endpoint (`src/quota.tsx` there) does with an upload:

- It keeps one row per person, host, resource, and clock hour of `at`, so a sample queued through an outage is filed under the hour it was taken. It refuses an `at` older than a week, and a `reset` more than an hour past `at`.
- It answers 401 for a token it never issued, 403 for a person who can push to no repository here, 400 or 409 for a body it refuses whole, and 503 with `Retry-After` while it cannot tell the person's access.

So the sender queues each sample through an outage and a 503, and drops samples older than a week, which bounds the queue by time alone. It treats a 403 as final, dropping that upload rather than retrying it, since only a change in the person's push access clears it. A 401 is `quest login`'s to fix, reported as the sender reports a refused record.

Decided 2026-11-28 (maintainer, from CodeRabbit's review of [#1004](https://github.com/kixel-ai/quest/pull/1004#discussion_r4728896325)): ✅ the upload's shape and parser land in `quest/core` first, moved there from the Worker's `src/quota.tsx` by Kixel Quest's side in a PR that sends nothing, and the Worker imports them at a pinned commit, as the [epic](/quest/m0/telemetry/README.md) requires of every post; this sender then sends that shape rather than defining it (rejected: the sender defining the shape here with the parser move as a later follow-up, which lets sender and server drift).

Tests, with a mocked clock: the sender samples once an hour; a sample queued through an outage posts later with its original `at`; one older than a week is dropped; a 503 keeps the queue; a 403 drops the upload; and the posted body passes `quest/core`'s parser.

## Waiting

- kixel-ai/kixel.quest: moves the Worker's `/quota` upload parser from `src/quota.tsx` into `quest/core` in kixel-ai/quest, in a PR that sends nothing, and deploys the Worker importing it at a pinned commit. No quest there owns this yet: its `quest/m0/github-quota.md` waits on this sender instead, and the follow-up to plan it there is in [kixel-ai/quest#1008](https://github.com/kixel-ai/quest/pull/1008). Check that `quest/core` exports the upload's shape and parser, and that the Worker deployed at `https://kixel.quest` runs a kixel.quest commit whose `src/quota.tsx` imports them from `quest/core`.

## Related

- [Sessions](/quest/m0/telemetry/sessions.md) - plans the sender's similar hourly heartbeat
