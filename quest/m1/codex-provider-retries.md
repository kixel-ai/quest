# [S] Surface an unreachable Codex review provider

## Goal

A stateless Codex review reports an unreachable configured provider and releases its seat. A reachable provider still completes its review normally.

## Plan

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan [the refused-connection case](https://github.com/kixel-ai/quest/issues/1262). Use the provider’s normal retry budget so an unreachable endpoint releases the seat while preserving the configured provider.

Decided 2026-12-03 (maintainer): ✅ [#1316](https://github.com/kixel-ai/quest/pull/1316) handles the connected quota case ([#1269](https://github.com/kixel-ai/quest/issues/1269)): a routed turn ends at its first given-up 429 as the pool's usage limit.

Reproduce a refused connection through the stateless Codex runner, and check an available provider as a control. Preserve the endpoint selected by the [provider selection change](https://github.com/kixel-ai/quest/pull/1202). Prefer using the upstream bounded retry policy if the supported CLI versions recognize it. Preserve the provider's terminal error and use the existing outage path. A quiet stream can also be a healthy reasoning turn. Keep a generic inactivity timer out of this quest.

## Closes

- [#1262](https://github.com/kixel-ai/quest/issues/1262)
