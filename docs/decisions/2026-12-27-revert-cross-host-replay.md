# Revert cross-host review replay

Status: Current

Supersedes:

- [Seat Opus first in reviews and escalate stalled rounds](2026-12-25-opus-first-reviews.md)

## Record

On 2026-12-27 the maintainer decided to reverse only the cross-host replay clause of the December 25 decision. [#2714](https://github.com/kixel-ai/quest/pull/2714) let telemetry alone authorize a passing GitHub status under a writer's credentials. Matching digests proved neither that a review covered the change nor that all required seats had passed. The maintainer rejected adding status and ancestry checks to that path. Only locally saved rounds can replay an identical diff. Older clients can still post their digests.

The same audit found that [#2600](https://github.com/kixel-ai/quest/pull/2600) let a writer edit a declared generated file or replace it with a symlink in a base merge and keep the previous pass. Checking file modes and instruction paths would still leave ordinary edits unverified. The maintainer removed the exemption. Conflict preflight can still leave regeneration to `quest-land`, whose sandboxed output can carry a review. Clean merges, `quest resolve` and byte-exact quest pruning keep their existing checks.
