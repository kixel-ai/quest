# [S] quest agent stops a routed Codex run at the 429 it gives up on

## Goal

A `quest agent` Codex run routed through a gateway or custom provider (such as a CLIProxyAPI pool whose credentials are all cooling down) ends as `limited` at the first 429 Codex gives up on, instead of sleeping through a `Retry-After` that can be days away. Native OpenAI throttles and runs whose route is unknown are unchanged.

## Plan

Decided 2026-12-03 (maintainer, `/quest-import` of [#1317](https://github.com/kixel-ai/quest/issues/1317)): ✅ share review's routed-429 decision with the agent (rejected: close).

[kixel-ai/quest#1316](https://github.com/kixel-ai/quest/pull/1316) fixed this for `quest review`: its Codex reader ends the turn when the route is set and an `error` event matches `RETRIED_429`. The agent's Codex reader (`packages/cli/src/agent.ts`) records `error` events but keeps waiting for exit, and it runs Codex with the user's config (no `--ignore-user-config`), so it doesn't know the route.

- Reproduce first with the fake Codex CLI: a routed run that prints a given-up 429 `error` event, then hangs, keeps the agent waiting today.
- Resolve the effective route from the config, profile, and overrides the agent actually hands Codex, sharing review's resolver (`codexRoute` in `packages/cli/src/review.ts`) rather than a model label or the bare presence of a provider table. Review's resolver reads only `OPENAI_BASE_URL` and `$CODEX_HOME/config.toml` and throws a review-specific error on config it can't carry; for the agent, which runs Codex without `--ignore-user-config`, it must also cover the config layers that Codex loads (project config, `-c` overrides) and return an unknown route instead of throwing, so an unparseable config leaves the run unchanged.
- On a routed, given-up 429, end the run through the agent's normal child shutdown and report `limited` (exit 3) with no invented reset time, so the existing fallback and accounting apply.

Tests: custom provider, gateway, native, and unknown routes against the fake CLI; a reconnect `error` followed by a hang ends `limited` only when routed; a normal turn still finishes.

## Closes

- [#1317](https://github.com/kixel-ai/quest/issues/1317)
