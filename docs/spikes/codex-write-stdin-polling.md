# Codex empty stdin waits

Codex 0.179.0 rollouts show model-authored JS in `response_item.payload.input`
explicitly passing `yield_time_ms: 1000` to `tools.write_stdin`. The same schema
also produced 30-second calls. During a queued test here, repeated 1000 ms
empty requests actually waited five seconds each. A model request followed
each return even while the process had nothing to report. The 4,613 30-second
outer yields observed on `azure-x64` in 24 hours are the resulting waste signal.

[Unified exec](https://github.com/openai/codex/blob/main/codex-rs/core/src/unified_exec/mod.rs)
sets a 5000 ms floor for empty writes. The [configuration schema](https://github.com/openai/codex/blob/main/codex-rs/core/config.schema.json)
exposes a maximum via `background_terminal_max_timeout`. The
`code_mode.default_exec_yield_time_ms` setting controls the outer unified-exec
call, including the time spent in a nested `write_stdin`. It does not rewrite
the nested call's requested duration, so a short `write_stdin` still returns
early. The old conclusion that the setting could not affect nested waits was
therefore wrong. Put the long wait in one outer `exec` script and loop there
until output or exit.

## Live matrix

A live Codex 0.180.0 run on `mini` used `bash -c 'sleep 55; printf marker'`
with `yield_time_ms=1000`. Each setting ran in a fresh session. The command
completed with marker output and exit status 0 for every setting. The measured
wall time includes model startup and was 61.7 to 62.8 seconds.

| Outer `features.code_mode.default_exec_yield_time_ms` | Active child | Completed child | Fresh or resumed session |
| --- | --- | --- | --- |
| default | marker and exit status 0 after the 55-second command | immediate marker and exit status 0 | fresh |
| 30,000 ms | marker and exit status 0 after the 55-second command | immediate marker and exit status 0 | fresh |
| 60,000 ms | marker and exit status 0 after the 55-second command | immediate marker and exit status 0 | fresh |
| 300,000 ms | marker and exit status 0 after the 55-second command | immediate marker and exit status 0 | fresh |

The same 300,000 ms setting was then exercised in one resumed session. The
fresh turn returned `fresh-marker` with exit status 0. The resumed turn
returned `resumed-marker` with exit status 0.

For process-group cancellation, the run used
`bash -c 'printf before | tee /tmp/codex-child-output; sleep 30; printf after | tee -a /tmp/codex-child-output'`.
The outer invocation was
`codex exec --ignore-user-config -c features.code_mode.default_exec_yield_time_ms=300000`.
The Codex process ran in its own process group. SIGTERM produced exit code 1,
terminated Codex and the sleeping child, left no matching processes, and left
`/tmp/codex-child-output` containing `before`. The post-sleep `after` write was
absent. This verifies group termination and that output written before
cancellation remains available. Completed commands preserve their marker and
exit status as shown above.

## Historical measurement

The following procedure describes the December 2026 experiment. The CLI has
stopped reporting empty polls and the query requires the pre-retirement schema.

The CLI sends measured sessions, including zeroes, to the expanded server. Count each model response once, matching an empty stdin
request to an idle, still-running result. Use its `token_usage_record.usage.input_tokens`
(includes cached input), never the cumulative task count or the duplicate
`token_count` event. Token-max separates cache reads in the denominator.

The CLI matches literal, empty `chars` in JS `exec` calls at any yield duration.
A structured result must identify the running session and have empty output.
When a script prints only empty `r.output`, a later poll of the same session
corroborates it. A final blank without that evidence stays uncounted.
Scripts with dynamic arguments or other tool calls can escape measurement.

On 60 retained December 19 rollouts from one Linux host, empty-input calls
accounted for 300.3M of 925.2M input tokens (32.5%). Restricting the same
sample to idle waits gave 719 responses and 94.1M tokens (10.2%). Calls
returning progress or exit status contribute to the first estimate only.
This difference reflects measurement, not a rollout effect.

Roll out the fix independently. Validate extraction against retained pre-fix
rollouts (28% fleet-wide, 27.4–34.9% on Linux hosts in the December 18–19
sample). Reconcile differences before claiming a reduction. Use any measured
pre-fix rows available. Substitute the Linux build host list
and actual UTC cutover below in `quest query -`. Exclude sessions crossing
the boundary. Compare the combined after share with the 5% target and check
coverage before interpreting a reduction. Historical unmeasured rows cannot
supply a baseline.

```sql
WITH toDateTime64('2026-12-19 00:00:00', 3, 'UTC') AS cut
SELECT if(start >= cut, 'after', 'before') AS period,
       count() AS sessions, count(empty_poll_tokens) AS measured,
       sum(empty_poll_turns) AS polls,
       100 * sum(empty_poll_tokens) /
           nullIf(sumIf(input_tokens + cache_read_tokens, isNotNull(empty_poll_tokens)), 0) AS pct
FROM v_sessions
WHERE harness = 'codex' AND host IN ('linux-build-role')
  AND start >= cut - INTERVAL 36 HOUR AND end < cut + INTERVAL 36 HOUR
  AND (end < cut OR start >= cut)
GROUP BY period
```
