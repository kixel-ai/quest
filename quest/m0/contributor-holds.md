# [S] A fork author's session can hold and signal its PR

## Goal

A contributor's agent session, working on its own fork PR without write access upstream, can take the hold or set the signal a skill step needs, or the step skips it, so the session doesn't stall where it would label or hold the upstream PR.

## Plan

Found 2026-11-28 in a `/quest-run` of kixel-ai/rind ([kixel-ai/rind#1183](https://github.com/kixel-ai/rind/pull/1183)): `quest iterate` holds a PR by adding the `quest:active` label, which needs triage access upstream, so a fork author's own `/quest-iterate` and `/quest-review` stalled at taking the hold.

Open: the hold could live where the author can write, such as a PR comment the author posts, read back as a hold only when its poster is the PR's author or a writer, or on Kixel Quest; or a fork author's session could skip holds on its own PR, since only its sessions push to the fork. Weigh which keeps two of the author's sessions from colliding.
