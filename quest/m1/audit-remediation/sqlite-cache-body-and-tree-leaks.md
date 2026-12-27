# [M] Fix SQLite WAL contention, patchBody/ETag collisions, cache bearer URLs, and tree.ts memory leaks

## Goal

Fix five verified P1 CLI/client runtime bugs introduced in the last 72h: `disk-cache.ts` serializing every read behind `BEGIN IMMEDIATE` and taking an init lock on every warm open (`#2706`, `#2820`), `patchBody` throwing on empty initial PR bodies and cross-credential ETag cache collisions (`#2775`), absolute task-cache `hit.url` bearer token scoping (`#2773`), and `quest/tree.ts` unbounded memory growth and mutable-ref symlink caching in `quest-land` (`#2703`).

Non-goals: replacing `bun:sqlite` with another store, or modifying the Cloudflare cache Worker (`packages/cache`).

## Plan

Implementation:
- **SQLite WAL read concurrency & `git maintenance` isolation (`packages/cli/src/sys/disk-cache.ts:55-190`, `packages/cli/src/telemetry/flush.ts:229-231`):**
  - Remove `.immediate` (`BEGIN IMMEDIATE`) from `sqliteCache.get()` (`disk-cache.ts:101-116`): perform a plain read-only `SELECT` so 50–200 concurrent agents read concurrently under WAL, and debounce `accessed_at` updates (e.g. only touch on hits older than 60s, outside the miss path).
  - Acquire `lockedSync(`${databasePath}.init`, ...)` (`disk-cache.ts:145-155`) only on cold creation or when `journal_mode !== "wal"`, never on every warm CLI start.
  - Delete the unused `entries_size_bytes` index (`disk-cache.ts:73`), fail open cleanly on Windows `EBUSY` during corrupt recovery instead of throwing on `rmSync`, and register/close SQLite caches cleanly in long-lived `packages/land` callers.
  - Add a bounded timeout or detach `git maintenance run --auto` out of the synchronous `flush/lock` critical path (`flush.ts:229-231`) so repo repacking never stalls telemetry flushes or heartbeats.
- **`patchBody` `null`-diff handling & per-token ETag cache keys (`packages/cli/src/pr/body.ts:33-46`, `packages/cli/src/commands/forge.ts:152`, `packages/github/src/client.ts:632-664,713-811`, `packages/github/src/hold.ts:138-143`):**
  - In `body.ts:33-46`, preserve `null` slots from `userContentEdits.nodes` rather than dropping them via `flatMap`, distinguishing the two `null` cases: map `null` to `""` **only** for an originally empty initial PR body (the earliest/initial revision on a PR created with an empty body), and represent deleted/redacted intermediate edits with a distinct sentinel that falls back to the body read before the `PATCH` (or fails closed without reapplying the edit onto `""`), so redacting a secret from edit history can never wipe a PR body.
  - Change `cacheIdentity` (`forge.ts:152`, `client.ts:632`) to a function `(token: string) => string | undefined` (never reusing an App token's `cacheIdentity` on personal-token fallback), and recompute `cacheOwner`, `key`, and `cached` inside `client.ts:send()` whenever `token` rotates on 401 or primary rate-limit failover.
  - Ensure `hold.ts:138-143` preserves `forkAuthorWithoutLabels` accurately for all callers (not only `forge.ts`).
- **Tighten self-hosted cache download bearer URL check (`packages/cli/src/ci/task-cache-remote.ts:347-358`):**
  - Enforce `url.href.startsWith(server.base + "/tasks/pass/")` (and `url.search === "" && url.hash === ""`) for **both** relative and absolute `own` URLs before attaching `Authorization: Bearer`, preventing a compromised lookup response on a shared reverse-proxy origin from forwarding write bearer tokens to unrelated paths. Align `http://localhost` handling between line 55 and line 135.
- **Bound `quest/tree.ts` caches & resolve mutable refs (`packages/cli/src/quest/tree.ts:150,187-213`, `packages/cli/src/quest/history.ts:10-21`):**
  - Resolve `commit` to a full 40-char OID before constructing symlink cache keys (`${oid}:${rootPrefix}${entry.path}`) so mutable refs (`HEAD`, `main`) never return stale symlink blobs.
  - Copy extracted blob slices (`Uint8Array.from(...)`) instead of retaining full `cat-file --batch` buffers, key `blobCache` by common gitdir rather than per-worktree `dir:`, and cap both `blobCache` and `parsedDocs` with a bounded LRU so `quest-land` stops leaking memory across runs.
- **Verification:**
  - Unit tests covering concurrent WAL reads without `BEGIN IMMEDIATE` serialization, warm open skipping `.init` lock, `patchBody` on an empty-initial-body PR and a PR with `diff: null` edit history, ETag cache isolation across App -> personal fallback and mid-request token rotation, refusal of absolute `hit.url` outside `/tasks/pass/` or with query/fragment, and `blobCache` ref invalidation + LRU cap.
  - Run `just check` and `just test`.
