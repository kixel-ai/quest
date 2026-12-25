# [XS] Name Antigravity callers in host gate runs and admission waits

## Goal

Name the calling Antigravity session in the host-metrics gate runs and admission waits a host uploads, as Claude Code and Codex sessions already are.

## Plan

https://github.com/kixel-ai/quest/pull/2536 landed the shared resolver (`packages/cli/src/sys/session.ts`), Antigravity waits in session records, and `quest records route`'s inferred harness, `--entry`, and `--json`. It also added `agy` to `HOST_HARNESSES`, so the server accepts it. The sender still withholds it, because a server from before that change refuses the whole upload and the sender then drops it.

- Drop the `agy` exception in `hostCaller()` (`packages/cli/src/telemetry/host-runs.ts`) and update its test.
- Drop the `host-metrics` line of `Unemitted` in `packages/server/test/wire.ts`, and add `agy` to `HARNESSES` there so `server-skew` covers it.

## Waiting

- kixel-ai/quest: the kixel.quest server deployed from a `main` containing https://github.com/kixel-ai/quest/pull/2536 (compare the deployed revision with that PR's merge commit)
