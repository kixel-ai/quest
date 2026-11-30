# [S] Token collection deadline

## Goal

A local transcript decline always wins over a pending `quest login` on the same host: once the client gives up on a token collection, the Worker can no longer issue that token, so a decline saved after the client's timeout never meets a token whose transcript opt-in the Worker committed later.
`quest setup --no-transcripts` applies its decline without waiting on a slow token poll that holds the sign-ins lock.

Non-goals: a monotonic consent revision replacing the decline marker; changing the device login or upload wire formats beyond the deadline the client sends.

## Plan

Decided 2026-11-30 (maintainer, /quest-run on [#1074](https://github.com/kixel-ai/quest/pull/1074#issuecomment-7294519206)): ✅ accept the client-side collection timeout window and setup's wait on a slow poll in #1074, and close both here with one Worker-side collection deadline (rejected: fixing them in #1074; `/quest-advice` on a consent revision counter; dropping the PR).

- Today `post` in `packages/cli/src/login.ts` aborts a token collection after 30 seconds and releases the sign-ins lock, while the Worker's `packages/web/src/login.ts` may still issue the token with transcripts enabled.
- The client sends an absolute deadline with each collection request, set before its own timeout releases the lock (allowing for clock skew), and the Worker refuses to issue once it has passed. A deadline measured from the Worker's receipt time would not work, since a request delayed in transit could still commit after the client gave up.
- With collection bounded well below the lock's wait, `setTranscripts` in `packages/cli/src/telemetry-config.ts` can record a decline without waiting the full collection, for example by writing the decline marker the pending login checks before it saves.

Tests: a collection that reaches the Worker after its deadline, including one delayed in transit, issues no token; a decline saved while a collection is pending is never overridden; `quest setup --no-transcripts` returns promptly while a slow poll holds the lock.

## Related

- [Decision record opt-in](/quest/m0/telemetry/decision-opt-in.md) - shares the transcript consent this protects
