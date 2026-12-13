# [S] Pass targeted --session to token-max in quest records flush

## Goal

`quest records flush` passes `--session <id>` for its pass's queued stops, with token-max's flag that also prints their joined sessions, instead of scanning every session since the oldest queued start, so remembered `-7d`/`-30d` resends stop full-parsing the window (about 13 CPU-s and 750 MB peak RSS for `--since 7d` on a macOS agent host) while emitting the same records, subagents and forks included.

Non-goals: `quest implementer` and the `--harness` filter, which already landed; `quest usage`, which [Delete quest usage](/quest/m1/slim-quest/delete-usage-and-messages.md) plans to remove.

## Plan

`token-max sessions --session` prints only the named sessions, not the subagents, spawned threads, and forks joined to them, and `packages/cli/src/send.ts` emits each queued session's routed descendants from that export, so `--session` alone would drop their records.

1. Once token-max prints joined sessions ([kixel-ai/token-max#484](https://github.com/kixel-ai/token-max/issues/484)) and `flake.lock` pins it, pass the queued stops' IDs (via `runTokenMax`'s `ids`) with that flag from `quest records flush`.
2. Check the `owners(exported, started)` fallback in `send.ts` for a deleted-checkout subagent whose own transcript and `started` record name no repository: with synthetic tests, confirm whether the joined trees already supply its repository; if a case relies on an unrelated session sharing `cwd`, keep a narrow fallback rather than silently dropping or reassigning records.
3. Add `test/send.test.ts` cases comparing records from the targeted export against the windowed one (deleted-checkout fallback, remembered retries, subagent and fork trees, an unrelated session sharing `cwd`), and record before/after CPU and peak RSS on an agent host in PR `## Validation`.

## Waiting

- kixel-ai/token-max: print the sessions joined to `--session` selections ([kixel-ai/token-max#484](https://github.com/kixel-ai/token-max/issues/484)); clear once its default branch ships the flag.

## Closes

- [#1713](https://github.com/kixel-ai/quest/issues/1713)

## Related

- [Deduplicate token-max runs across mixed URL buckets in quest records flush](/quest/m0/telemetry/sender-dedup-token-max.md) - independent sender-pass optimization
