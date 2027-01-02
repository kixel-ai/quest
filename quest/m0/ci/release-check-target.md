# [M] Repair deterministic back-sync conflicts

## Goal

Resolve repeatable release conflicts on `quest-sync/stable-to-main` using real examples from the rind spike. Keep the merge history and leave `stable` and `quest-sync/main-to-stable` untouched. Until this ships, a conflicting back-sync opens or refreshes at the stable tip for `/quest-iterate`.

## Plan

[Back-sync decision](https://github.com/kixel-ai/quest/pull/1978#issuecomment-7677219460) (2026-12-13): apply published version fields from the pinned release to the merged manifests, preserve unrelated edits on `main`, and insert each released `CHANGELOG.md` section once below unreleased notes. Regenerate lockfiles and derived hashes from that tree with the repository's pinned tools. Hand ambiguous edits, genuine code conflicts, or failed generation to `/quest-iterate` without pushing partial repairs.

[Split from #3138](https://github.com/kixel-ai/quest/pull/3138#issuecomment-8297510861) on 2027-01-01. Tracking repairs on PRs nobody had picked required separate rules for ownership, review signals and repair history. Each review round found another gap. [3b9a4d17](https://github.com/kixel-ai/quest/commit/3b9a4d17a74798b119fc9c7681ab599a1bcfc2c5) was the last head with that implementation.

Use the conflicts recorded by the spike as fixtures before implementing a repair. Avoid adding watcher state for unpicked PRs. Either repair inside the back-sync workflow with a read-only build job and a separate trusted writer as in [promote.yml](/.github/workflows/promote.yml), or repair only after a pick using the existing recovery path.

Prove that repeating a repair at identical tips gives the same tree. Cover these cases with local Git and fake GitHub.

- A second conflict after a successful repair keeps earlier resolutions and adds each release section only once.
- Workspace manifests carry published versions for path dependencies while preserving unrelated edits on main.
- Unanswered findings and decisions still block landing after a repair.
- Moving either main or stable during generation prevents publication of stale output.
- A writer's commit on the bot branch survives a repair attempt.

## Required

- [Spike main/stable promotion on rind](/quest/m0/ci/spike-stable-release-plz.md) - wait for real back-sync conflicts and the commits that reproduce them

## Related

- [Reusable release-plz scheduled publish workflow on stable](/quest/m0/ci/shared-release-plz-publish.md) - produces the version and changelog changes to carry back
