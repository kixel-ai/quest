# Codex empty stdin waits

Codex 0.179.0 rollouts show model-authored JS in `response_item.payload.input`
explicitly passing `yield_time_ms: 1000` to `tools.write_stdin`. The same schema
also produced 30-second calls. During a queued test here, repeated 1000 ms
empty requests actually waited five seconds each. A model request followed
each return even while the process had nothing to report.

[Unified exec](https://github.com/openai/codex/blob/main/codex-rs/core/src/unified_exec/mod.rs)
sets a 5000 ms floor for empty writes. The [configuration schema](https://github.com/openai/codex/blob/main/codex-rs/core/config.schema.json)
exposes a maximum via `background_terminal_max_timeout`. Changing
`code_mode.default_exec_yield_time_ms` affects the outer script, which
finishes as soon as its nested call returns. Quest's Bash hook sees the
command, and the gate already waits for the process. Neither controls the
subsequent stdin calls. The [fleet rollout](https://github.com/kixel-ai/dotfiles/issues/1265)
needs a Codex change that coalesces idle waits while preserving exit, input
and cancellation. Check for a shift to outer `wait` calls as well.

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
