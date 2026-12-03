# [S] Surface an unavailable Codex review provider

## Goal

A stateless Codex review reports an unavailable configured provider and releases its seat. A reachable provider still completes its review normally.

## Plan

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan [the refused-connection case](https://github.com/kixel-ai/quest/issues/1262). Use the provider’s normal retry budget so an unreachable endpoint releases the seat while preserving the configured provider.

Decided 2026-12-03 (maintainer, /quest-run): ✅ Fold [the connected quota case](https://github.com/kixel-ai/quest/issues/1269) into this quest. A WebSocket 429 can leave the same seat waiting after connection, so verify both paths and preserve healthy quiet turns.

Reproduce a refused connection and the [reported quota response](https://github.com/kixel-ai/quest/issues/1269#issuecomment-7355426076) through the stateless Codex runner. The second case is a WebSocket error sent by a connected provider. Check an available provider as a control. Preserve the endpoint selected by the [provider selection change](https://github.com/kixel-ai/quest/pull/1202). Prefer using the upstream bounded retry policy if the supported CLI versions recognize it. Preserve the provider's terminal error and use the existing outage path.

If a quota response still leaves the seat waiting, determine where its terminal error is lost and fix that boundary. If Codex or the gateway owns the remaining defect, track the upstream fix before resolving that case. A quiet stream can also be a healthy reasoning turn. Keep a generic inactivity timer out of this quest.

## Closes

- [#1262](https://github.com/kixel-ai/quest/issues/1262)
- [#1269](https://github.com/kixel-ai/quest/issues/1269)
