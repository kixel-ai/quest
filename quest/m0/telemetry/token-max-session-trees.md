# [S] Pass targeted --session and --harness to token-max in quest records flush

## Goal

`quest records flush` passes `--session <id>` for its pass's queued stops, with token-max's flag that also prints their joined sessions, and repeats `--harness` for each harness quest reads (claude, codex, antigravity), instead of scanning every harness's sessions since the oldest queued start, so remembered `-7d`/`-30d` resends stop full-parsing the window (about 13 CPU-s and 750 MB peak RSS for `--since 7d` on a macOS agent host) while emitting the same records, subagents and forks included.

## Plan

token-max 0.2.0 supports repeatable `--harness` and `--session`. Flush needs the full set of joined sessions for each queued stop. Descendants alone miss forks, so keep the windowed export until [kixel-ai/token-max#484](https://github.com/kixel-ai/token-max/issues/484) ships.

1. Once a token-max release prints joined sessions ([kixel-ai/token-max#484](https://github.com/kixel-ai/token-max/issues/484)), pin it in `flake.lock`, name it as the minimum in `SETUP.md` and the install hints, and pass the queued stops' IDs with that flag and each `TOKEN_MAX_HARNESSES` key as `--harness` from `quest records flush`.
2. Check the `owners(exported, started)` fallback in `send.ts` for a deleted-checkout subagent whose own transcript and `started` record name no repository: with synthetic tests, confirm whether the joined trees already supply its repository; if a case relies on an unrelated session sharing `cwd`, keep a narrow fallback rather than silently dropping or reassigning records.
3. Add `test/send.test.ts` cases comparing records from the targeted export against the windowed one (deleted-checkout fallback, remembered retries, subagent and fork trees, an unrelated session sharing `cwd`), and record before/after CPU and peak RSS on an agent host in PR `## Validation`.

## Waiting

- kixel-ai/token-max: a release that prints the sessions joined to `--session` selections ([kixel-ai/token-max#484](https://github.com/kixel-ai/token-max/issues/484)); clear once it is published.

## Closes

- [#1713](https://github.com/kixel-ai/quest/issues/1713)
