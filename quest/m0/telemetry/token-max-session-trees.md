# [S] Pass targeted --session and --harness to token-max in quest records flush

## Goal

`quest records flush` passes `--session <id>` for its pass's queued stops, with token-max's flag that also prints their joined sessions, and repeats `--harness` for each harness quest reads (claude, codex, antigravity), instead of scanning every harness's sessions since the oldest queued start, so remembered `-7d`/`-30d` resends stop full-parsing the window (about 13 CPU-s and 750 MB peak RSS for `--since 7d` on a macOS agent host) while emitting the same records, subagents and forks included.

Non-goals: `quest implementer`, which already landed; `quest usage`, which [Delete quest usage](/quest/m1/slim-quest/delete-usage-and-messages.md) plans to remove.

## Plan

`token-max sessions --session` prints only the named sessions, not the subagents, spawned threads, and forks joined to them, and `packages/cli/src/send.ts` emits each queued session's routed descendants from that export, so `--session` alone would drop their records.

Released token-max v0.1.2 keeps only the last of repeated `--harness` flags and has no `--session`, and reports the same version as later builds, so a windowed export through it with every harness named would silently return only antigravity's sessions and `send.ts` would delete the other queued stops as missing. Released quest runs whatever token-max is on `PATH`, so this waits for a release, not just a pin.

1. Once a token-max release prints joined sessions ([kixel-ai/token-max#484](https://github.com/kixel-ai/token-max/issues/484)) and takes repeatable `--harness`, pin it in `flake.lock`, name it as the minimum in `SETUP.md` and the install hints, and pass the queued stops' IDs with that flag and each `TOKEN_MAX_HARNESSES` key as `--harness` from `quest records flush`.
2. Check the `owners(exported, started)` fallback in `send.ts` for a deleted-checkout subagent whose own transcript and `started` record name no repository: with synthetic tests, confirm whether the joined trees already supply its repository; if a case relies on an unrelated session sharing `cwd`, keep a narrow fallback rather than silently dropping or reassigning records.
3. Add `test/send.test.ts` cases comparing records from the targeted export against the windowed one (deleted-checkout fallback, remembered retries, subagent and fork trees, an unrelated session sharing `cwd`), and record before/after CPU and peak RSS on an agent host in PR `## Validation`.

## Waiting

- kixel-ai/token-max: a release that prints the sessions joined to `--session` selections ([kixel-ai/token-max#484](https://github.com/kixel-ai/token-max/issues/484)) and takes repeatable `--harness`; clear once it is published.

## Closes

- [#1713](https://github.com/kixel-ai/quest/issues/1713)
