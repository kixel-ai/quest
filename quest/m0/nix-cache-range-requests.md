# [S] Honor single-byte Range requests on nix.kixel.quest downloads

## Goal

Honor single-byte-range `GET` `Range` requests on public (edge-cached and B2-backed) and private NAR/narinfo downloads in `packages/cache/src/nix.ts` with `206 Partial Content`, `Content-Range`, `Content-Length`, `Accept-Ranges: bytes`, `ETag`, and `416 Range Not Satisfiable`, without storing `206` responses in the edge cache or weakening private access checks.

Non-goals: multi-range `multipart/byteranges` responses (fall back to `200 OK` per RFC 9110) or investigating why upstream HTTP/2 streams reset mid-NAR (track separately if resets persist).

## Plan

Decided 2026-12-08 (maintainer, `/quest-import` of [kixel-ai/quest#1625](https://github.com/kixel-ai/quest/issues/1625)): ✅ support single-byte-range `GET` (`bytes=start-`, `bytes=start-end`, `bytes=-suffix`) and drop the separate upstream HTTP/2 stream-reset investigation from this quest (rejected: bundling open-ended network diagnosis into the `Range` fix; implementing `multipart/byteranges`).

`serve()` in `packages/cache/src/nix.ts` currently ignores incoming client `Range` headers on both `caches.default.match()` hits and B2 reads, returning `200 OK`, which causes Nix/curl resumes (`Range: bytes=<offset>-`) to abort (`Requested range was not delivered by the server`) and fail scheduled CI runs in `kixel-ai/rust2`. It also omits `ETag` and `Accept-Ranges: bytes` from downstream headers.

- Parse single-byte `Range` headers on `GET` (`bytes=start-`, `bytes=start-end`, `bytes=-suffix`):
  - Ignore malformed or multi-range headers and serve `200 OK` as today.
  - Return `416 Range Not Satisfiable` with `Content-Range: bytes */<size>` when the requested range cannot be satisfied against the object size.
  - On valid ranges, return `206 Partial Content` with exact `Content-Range: bytes <start>-<end>/<size>`, `Content-Length: <end - start + 1>`, `Accept-Ranges: bytes`, and `ETag`.
  - Include `Accept-Ranges: bytes` and `ETag` on `200` and `HEAD` responses too.
- Public edge-cache hits (`caches.default`): keep caching only complete `200` objects (never store a `206` under the canonical key), and slice cached entries (or leverage Workers Cache API range slicing when `Content-Length` is present) cleanly. Treat pre-rollout cached entries that lack an `ETag` (previously cached as immutable without one) as cache misses so they refill with `ETag` and `Accept-Ranges: bytes`.
- Cold B2 reads and private reads: preserve private admission and `no-store` handling, issue a validated ranged `b2.fetch` starting at `<start>`, and adjust `resume()` so mid-stream B2 retries resume from `start + sent` up to `end` (not from 0). On a public cold miss, keep `keep()` populating the edge cache with the full `200` object and full-object headers.
- Expand `packages/cache/test/cache.test.ts` (whose fake B2 currently only matches `^bytes=0-(\d+)$` and whose `caches.default` always misses) to cover warm edge-cache hits, cold B2 ranged reads, mid-range B2 stream resume, authorized private ranged reads, `416` unsatisfiable ranges, invalid/multi-range `200` fallback, and ensuring `206` never poisons `caches.default`.
- Verification: `just check` and `just test` pass.

## Closes

- [#1625](https://github.com/kixel-ai/quest/issues/1625)
