# [XS] Raise currentName rename TTL to 24h and skip redundant repo lookups on records flush

## Goal

Cut `records sender` and `records flush`'s ~14.7k/week charged `GET /repos/:o/:r` REST calls by giving repository-rename resolution (`currentName`) a 24-hour TTL and avoiding redundant `GET /repos/:o/:r` fetches during `records flush` when the repository's current name and ID are already cached locally.

## Plan

1. In `packages/core/src/github/client.ts`, add `RENAME_TTL = 24 * 60 * 60_000` (24 hours) for `GitHubReader.currentName()` while keeping `METADATA_TTL = 15 * 60_000` for callers that need fresher default-branch or parent metadata.
2. In `packages/cli/src/sessions.ts` (`currentNamer`) and `packages/cli/src/send.ts`, avoid calling `GET /repos/:o/:r` on every `records flush` cycle for repositories whose canonical name was confirmed within `RENAME_TTL` (and skip network lookup altogether when the session record already carries a resolved `repository_id` that `kixel.quest` resolves server-side via `v_repositories`).
3. Add unit tests confirming `currentName` serves from cache for up to 24 hours without revalidating on every repo push ETag change, and refreshes cleanly after 24 hours.
