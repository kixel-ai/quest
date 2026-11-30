# [S] Token collection deadline

## Goal

A local transcript decline always wins over a pending `quest login` on the same host: once the client gives up on a token collection, the Worker can no longer issue that token, so a decline saved after the client's timeout never meets a token whose transcript opt-in the Worker committed later.
`quest setup --no-transcripts` applies its decline without waiting on a slow token poll that holds the sign-ins lock.

Non-goals: a monotonic consent revision replacing the decline marker; changing the device login or upload wire formats beyond the deadline the client sends.

## Plan

Decided 2026-11-30 (maintainer, /quest-run on [#1074](https://github.com/kixel-ai/quest/pull/1074#issuecomment-7294519206)): ✅ accept the client-side collection timeout window and setup's wait on a slow poll in #1074, and close both here with one Worker-side collection deadline (rejected: fixing them in #1074; `/quest-advice` on a consent revision counter; dropping the PR).

- Today `post` in `packages/cli/src/login.ts` aborts a token collection after 30 seconds and releases the sign-ins lock, while the Worker's `packages/web/src/login.ts` may still issue the token with transcripts enabled.
- The client sends a deadline with each collection request (or the Worker derives one from the request's own receipt time) and the Worker refuses to issue once it has passed; the client's timeout outlasts that deadline, so a released lock implies no later issuance.
- With collection bounded well below the lock's wait, `setTranscripts` in `packages/cli/src/telemetry-config.ts` can record a decline without waiting the full collection, for example by writing the decline marker the pending login checks before it saves.

Tests: a collection whose Worker answer arrives after the deadline issues no token; a decline saved while a collection is pending is never overridden; `quest setup --no-transcripts` returns promptly while a slow poll holds the lock.

## Related

- [Decision record opt-in](/quest/m0/telemetry/decision-opt-in.md) - shares the transcript consent this protects
