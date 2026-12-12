# [XS] Report CLI exit status, signal, and phase when a reviewer returns no result

## Goal

Preserve subprocess exit codes and terminating signals through `run()` in `packages/cli/src/review.ts` (and `packages/cli/src/program.ts`) and include the harness, review phase, and exit status or signal whenever Claude (or `agy`) exits without emitting a final result event, without leaking raw model output or credentials.

Non-goals: weakening login/limit outage classification, treating missing-result exits as passing or recorded rounds, or duplicating reviewer status-check timeouts from `/quest/m0/review-status-timeout.md`.

## Plan

Verified in code (`packages/cli/src/program.ts:23-31`, `packages/cli/src/review.ts:1288-1295,2214-2220,2306-2391,2561-2613`): `spawnPiped` omits `signalCode`, `run()` collapses `child.exitCode === null` into `code: 1`, and `failure()` selects the synthetic `"claude printed no result"` (or `"agy printed no result"`) error ahead of process exit status/signal, hiding whether the CLI exited 0, exited nonzero, or was killed by a signal.

Implementation:
1. **Preserve subprocess outcome (`packages/cli/src/program.ts`, `packages/cli/src/review.ts`):**
   - Expose `signalCode: NodeJS.Signals | number | null` on `spawnPiped`'s returned handle (Bun can return numeric codes for unnamed signals such as Linux RT signal `34`) and return `{ code: number | null, signal: NodeJS.Signals | number | null, stderr }` from `run()`.
   - Keep Quest-initiated cancellation/timeout distinct from normal or signaled exits.
2. **Enrich missing-result diagnostics (`turn()`, `failure()`, `step()`, `ask()`):**
   - Pass the review phase (e.g. `review`, `findings`, `cross-check`, `tiebreak`, `advise`) into `turn()` and `failure()`.
   - Keep existing login/limit classification ahead of this fallback; when a reviewer prints no final result event, report the harness, phase, and exit code or terminating signal (sanitized—never raw stderr/model output or credentials). Cover both Claude and `agy` readers consistently.
3. **Verification (`test/review*.test.ts`):**
   - Fake-CLI tests emitting an initial event then exiting without a final result via: exit `0`, nonzero exit (e.g. `2`), and signal termination (`SIGTERM`/`SIGKILL`)—confirming each diagnostic is distinguishable and none passes or records a round.
   - Regression checks that ordinary results still pass and recognized login/limit errors retain their diagnosis.

## Closes

- [#1857](https://github.com/kixel-ai/quest/issues/1857)

## Related

- [Bound reviewer status probes and process-group teardown in review.ts](/quest/m0/review-status-timeout.md) - also updates `run()` in `packages/cli/src/review.ts`
