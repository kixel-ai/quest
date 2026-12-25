# Keep `quest` public and post telemetry to kixel.quest

Status: Partly superseded

Superseded by:

- [Delete `quest eval` and judge routing from real PRs](2026-11-23-stop-evals.md)

## Record

Decided 2026-11-22 (maintainer, `/quest-plan` in
the earlier change),
reversing both decisions below on where tooling lives: ✅ "`quest` is public.
… quest is the public binary that contributors and maintainers run that
posts metrics to kixel.quest, which is a public website and dashboard. We're
focusing on metrics first but the idea is to move spawning/workers/etc to
kixel.quest eventually" (rejected: a `kixel-quest` binary; a generic Quest
with no kixel.quest references). `records`, `eval`, `agent`, `worktree`,
`gate`, and model routing stay here. Quest posts telemetry to kixel.quest.
