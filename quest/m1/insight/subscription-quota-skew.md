# [XS] Guard the subscription quota wire contract in the skew check

## Goal

`server-skew` checks `POST /ingest/subscription-quota` like every posted endpoint, so a later parser change that refuses what the `kixel-ai/dotfiles` sender posts fails the check instead of dropping live quota readings.

## Plan

- In `packages/server/test/wire.ts`, drop `subscription-quota` from `Unposted`, add a canonical payload filling every field (including a `fable` sample with `share_of_weekly` and a `grant_claim`) plus one leaving `grant_claim` out, and list `provider`, `pool`, and `window` values in `ENUMS` (varying `pool` with a matching `provider` base).
- It was left `Unposted` in [kixel-ai/quest#1950](https://github.com/kixel-ai/quest/pull/1950) because its merge base had no such route; any PR after that merge can do this.
