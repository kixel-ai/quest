# [XS] Fetch unfetched remote candidate lease before diffing workflows in quest land

## Goal

Fetch an unfetched remote candidate `lease` commit before diffing `.github/workflows` in `Queue.publish` (`packages/cli/src/land-queue.ts`) so `quest land` replaces a candidate branch pushed from another checkout or pruned locally instead of failing in an infinite `bad object` retry loop.

Non-goals: deleting the candidate branch automatically as a fallback, requesting workflow-write tokens unconditionally when an object is missing, or replacing watcher coordination across hosts.

## Plan

Verified in code (`packages/cli/src/land-queue.ts:592-613`, `packages/cli/src/land-head.ts:25-40`, introduced in PR `#1773`): `Queue.publish` looks up `lease = await remoteHead(...)` via `git ls-remote` without fetching it, then `push()` diffs `[from, lease]` against `to` for `.github/workflows`, throwing `fatal: bad object <lease>` on every pass when another checkout pushed `quest-queue/<base>/candidate`.

Implementation:
1. Before calling `push()` in `Queue.publish`, check whether `lease` already exists locally (`git cat-file -e <lease>^{commit}`) so same-checkout pushes incur zero extra network calls.
2. When `lease` is non-empty and missing locally, fetch that exact commit using the existing `read` credential so `push()` can diff `.github/workflows` against both `candidate.base` and `lease`.
3. If the remote candidate ref moved between `remoteHead` and fetch so `lease` cannot be fetched, discard the stale observation and replan cleanly on the next pass rather than looping on a missing object.
4. Preserve the exact `--force-with-lease=${ref}:${lease}` on push so a concurrent writer still wins.
5. Add regression tests in `test/land-queue-*.test.ts` covering:
   - replacing a candidate branch pushed by an independent checkout with no `.github/workflows` changes;
   - replacing a candidate branch pushed by an independent checkout where `.github/workflows` changed relative to the replaced candidate;
   - a candidate ref that moves between lookup and push/fetch so the push discards and replans cleanly.

## Closes

- [#1904](https://github.com/kixel-ai/quest/issues/1904)

## Related

- [Split quest land into an internal package and delete land-fix and land-bump](/quest/m1/slim-quest/split-and-trim-land.md) - moves `land-queue.ts` and `land-head.ts` into `packages/land`
