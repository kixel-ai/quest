# [S] Bound reconnection attempts in stateless Codex review

## Goal

A stateless review exits with the configured provider’s connection error after its normal retry budget and a reachable provider still completes a review.

## Plan

The [provider selection change](https://github.com/kixel-ai/quest/pull/1202) preserves the chosen endpoint. The reporter’s Codex 0.172.0 probe at a closed loopback port kept reconnecting with its defaults and exited after disabling `features.unbounded_connection_retries`. Compare both cases through Quest’s stateless review entry point. Verify the flag on supported Codex versions and run a reachable endpoint as a control. Keep provider selection intact and scope the change to unattended review. Host rollout has its own verification.

## Waiting

- Maintainer: Should stateless Codex reviews bound reconnection attempts to the configured provider? [1262](https://github.com/kixel-ai/quest/issues/1262)
  - Plan the Codex retry setting (Recommended) - The reporter verified the normal retry budget exits on a refused connection. Check supported CLI versions and preserve the configured provider.
  - Rely on the reviewer inactivity deadline - Avoids a version-specific flag but makes a known connection failure wait for the silence budget.
  - Close - Leaves provider availability to Codex, including its unattended unbounded reconnect mode.

## Closes

- [#1262](https://github.com/kixel-ai/quest/issues/1262)
