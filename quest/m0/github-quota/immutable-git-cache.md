# [S] Permanently cache immutable Git objects and SHA compares in history.ts

## Goal

Eliminate redundant GitHub REST calls for immutable Git objects (`/git/commits/:sha`, `/git/trees/:oid`, `/git/blobs/:oid`) and 40-hex SHA-to-SHA comparisons (`/compare/:sha1...:sha2`) in `packages/core/src/github/history.ts` (~10.8k charged `core`/week across the fleet) by caching them permanently (`ttl: Infinity`) on disk and reading local git objects directly when the CLI already has them in the checkout.

## Plan

1. **Permanent cache TTL (`packages/core/src/github/history.ts`, `packages/core/src/github/client.ts`):**
   - Pass `ttl: Infinity` on `github.request` for `/git/commits/${sha}`, `/git/trees/${oid}`, `/git/blobs/${oid}` (when the identifier is a 40-character lowercase/uppercase hex SHA), and for `/compare/${from}...${to}?per_page=1` when both `from` and `to` are 40-character hex SHAs (never when either side is a mutable branch name like `main`).
   - Verify `GitHubReader.send` handles `ttl: Infinity` cleanly (`age >= 0 && age < Infinity` serves cached `200`s without hitting GitHub) and keeps private-of-public fork cache bypass intact ([kixel-ai/quest#1890](https://github.com/kixel-ai/quest/pull/1890)).
2. **Local checkout fast path (`packages/cli` callers of `history()`):**
   - When `quest merge` or `quest status` runs inside a git checkout whose local object database already contains the target commit/tree/blob SHAs, read them locally via `git cat-file` / `git merge-base` before falling back to GitHub REST.
3. **Tests:**
   - Unit tests verifying immutable SHA requests serve from `ResponseCache` with zero network calls on repeat reads, mutable branch compares (`main...<sha>`) still revalidate by ETag, and local-git fallback resolves objects offline when present.
