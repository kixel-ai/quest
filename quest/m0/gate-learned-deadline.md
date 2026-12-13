# [S] Size quest gate default deadline from recent successful run times

## Goal

When `quest gate` runs an outermost command without `--timeout`, size its execution deadline from the command's recent successful runs in `$XDG_CACHE_HOME/quest/gate/runs/<host>/` (learning 2× drift headroom from runs under 55 minutes and longer deadlines from runs that succeeded with an explicit `--timeout`, while keeping the 55-minute cold default, a bounded ceiling, and explicit `--timeout` overrides) so commands known to succeed longer than 55 minutes on a host are not cancelled mid-run while failures and timeouts never inflate future deadlines.

Non-goals: changing how the admission ledger charges CPU or memory (which keeps recording long failures and cancellations), changing `--timeout` parsing, or raising harness foreground command caps (tracked in [gate backlog](/quest/m0/gate-backlog/README.md)).

## Plan

- **Record run outcome in `packages/cli/src/gate-runs.ts`:** add an optional `ok?: boolean` field to `Usage`/`Run` (`readRuns` keeps accepting legacy entries lacking `ok` so existing CPU/memory history is preserved for admission and light-lane charging, treating a missing `ok` as not a proven success for deadline sizing). Keep `gate.ts`'s recording rule (`(result === 0 && !cancel.signal.aborted) || ran >= LIGHT_MS`) so long failures and cancellations still record `cpu` and `memory` for admission charging, setting `ok: result === 0 && !cancel.signal.aborted`.
- **Compute bounded learned default deadline:** in `packages/cli/src/gate.ts` (and `gate-lifetime.ts`), add a pure helper (e.g. `defaultTimeout(recent)`):
  - Filter `recent` to non-stale runs with `ok === true`.
  - If none exist, return `DEFAULT_TIMEOUT` (55 minutes).
  - Otherwise return `Math.max(DEFAULT_TIMEOUT, Math.min(MAX_DEFAULT_TIMEOUT, Math.ceil(2 * maxOkMs)))`, with a bounded ceiling (e.g. `MAX_DEFAULT_TIMEOUT = 4 * 60 * 60_000`, 4 hours) so one outlier never turns the deadline unbounded.
  - Keep explicit `options.timeout` taking precedence over the learned default, and keep nested gates without a deadline of their own (`outermost ? ... : undefined`).
  - Log a concise stderr line when a learned deadline longer than `DEFAULT_TIMEOUT` is selected (naming the chosen duration) so agents and logs can tell which deadline governed the run.
- **Verification:** add unit tests in `test/gate.test.ts` (and `test/gate-runs.test.ts` if split) covering:
  - a command with a recent successful run exceeding 55 minutes gets the longer learned deadline (and is capped at `MAX_DEFAULT_TIMEOUT`), logging the selected deadline;
  - long failed, cancelled, or timed-out runs (`ok: false`) still charge CPU/RAM for admission but do NOT raise the default deadline on subsequent runs;
  - missing or stale (`> RUN_AGE_MS`) history keeps the 55-minute cold default;
  - an explicit `--timeout` overrides the learned deadline in both directions;
  - `just check` and `just test` pass.

## Closes

- [#1985](https://github.com/kixel-ai/quest/issues/1985)

## Related

- [Gate backlog backpressure and async wait](/quest/m0/gate-backlog/README.md) - addresses harness foreground caps for commands whose queue wait plus execution time exceeds 55 minutes
