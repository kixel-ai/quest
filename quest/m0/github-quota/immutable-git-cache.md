# [S] Read local Git objects before REST in history.ts and skip ETag RTTs on immutable SHAs

## Goal

Cut `quest merge` and `quest status`'s first-fetch GitHub REST calls for immutable Git objects (`/git/commits/:sha`, `/git/trees/:oid`, `/git/blobs/:oid`) and 40-hex SHA-to-SHA comparisons (`/compare/:sha1...:sha2`) in `packages/core/src/github/history.ts` (~10.8k charged `core`/week across the fleet) by reading local git objects directly when the CLI runs inside a checkout that already has the SHAs, and avoid repeat ETag network round-trips by caching immutable SHA responses with `ttl: Infinity`.

## Plan

Note: `GitHubReader.send` (`packages/core/src/github/client.ts:267-316`) already revalidates cached GETs with free `304` ETags, so charged `core` calls on `history.ts` routes come from first fetches (or LRU evictions from the 64 MB `diskResponseCache`), not repeat hits. Step 1 delivers the charged-quota reduction; Step 2 eliminates repeat network RTTs on already-cached immutable SHAs.

1. **Local checkout fast path (`packages/core/src/github/history.ts` and CLI callers in `packages/cli`):**
   - Add an optional local-git `History` overlay (using `git cat-file` for commits/trees/blobs and `git merge-base --all` / `git merge-base --is-ancestor` for `mergeBase` and `onBase`) that `quest merge` and `quest status` pass when running inside a checkout whose local object database already contains the referenced commit/tree/blob SHAs (verifying the target `base` ref matches the remote base tip SHA before answering `onBase` locally).
   - Fall back transparently to the GitHub REST `history()` implementation whenever an object is absent locally or the command runs outside a checkout.
2. **Skip repeat ETag RTTs on immutable SHAs (`packages/core/src/github/history.ts`, `packages/core/src/github/client.ts`):**
   - Pass `ttl: Infinity` on `github.request` for `/git/commits/${sha}`, `/git/trees/${oid}`, `/git/blobs/${oid}` (when the identifier is a 40-hex SHA) and for `/compare/${from}...${to}?per_page=1` when both `from` and `to` are 40-hex SHAs (never when either side is a mutable branch name like `main`).
   - Preserve private-of-public fork cache bypass ([kixel-ai/quest#1890](https://github.com/kixel-ai/quest/pull/1890)).
3. **Tests:**
   - Unit tests verifying local-git resolution serves commits, trees, blobs, and single/multi-merge-base checks with zero GitHub REST calls when objects exist locally, falls back cleanly to GitHub REST when objects are missing, and skips repeat ETag network requests for cached immutable SHAs while still revalidating mutable branch compares (`main...<sha>`).
