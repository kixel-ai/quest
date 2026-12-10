# [M] The ingest server stores uploaded session transcripts as ClickHouse rows

## Goal

`packages/server` takes `POST /ingest/transcripts` from a host's ingest token and stores each transcript line as one ClickHouse row, readable through `/api/query` like every other table, so [the transcript sender](/quest/m1/transcript-upload.md) has a deployed endpoint to post to before it ships.

Non-goals: the CLI's consent and sender, checking consent on the server (only the host knows it), deleting stored rows when a host opts out, a dashboard over transcripts, or importing transcripts the retired Worker kept in R2.

## Plan

Decided 2026-12-08 (maintainer, `/quest-run`, on [kixel-ai/quest#1688](https://github.com/kixel-ai/quest/issues/1688)):

- ✅ Reverse the 2026-12-01 decision to keep session transcripts local, as a default-off opt-in, so cost, routing, and review analysis can read whole sessions (rejected: close).
- ✅ Store ClickHouse rows, one per transcript line (rejected: gzip blobs on disk or in B2).
- ✅ Give the table the same `quest_ro` read access and no TTL as every other table, and document both (rejected: a separate grant and a TTL).

Design:

- Add `transcripts` to the core `INGEST` registry with a body limit, and its upload type and parser to `packages/core`, so the endpoint is authorized, bounded, and parsed as the others are. One post is a chunk: one transcript file's consecutive complete lines from a byte offset, as the harness wrote them, with the repository's ID and name, the harness, the session, and the file's name (never its local path).
- Each line is one row of a new table, keyed so a retried chunk replaces its own rows: the repository ID, harness, session, file, and the line's byte offset. A row also holds the line as sent and the host its ingest token names. Ordering by offset within a file reproduces that file. The key names an entity and holds no time, so the table takes no partition, as `0001_telemetry.sql` sets out: a retry must never land in another partition than the rows it replaces.
- Refuse a chunk for a repository the App does not admit (`app_repositories`), so a server with none admitted stores no transcript. `POST /ingest/records` has no server-side eligibility yet; [the Worker retirement](/quest/m0/visibility/retire-cf-worker.md) adds it there and on reviews. Write the check for those endpoints to call, or call theirs when that quest lands first.
- `/api/query` reads every table with `FINAL` under `quest_reader`'s fixed limits (10 s, 1 GB of memory, 100,000 rows and 64 MiB a result), which one long session exceeds whatever the layout. Order the table so a session reads in pages by file and offset and a search bounds its repository and sessions, and say in the table's `COMMENT` how to page. Measure a page of a large session and a bounded search on synthetic rows, and record the numbers in the PR.
- No measured volume exists: the 774 MB in [sender cadence](/quest/m0/telemetry/sender-cadence.md) is what one pass re-read, not what sessions appended. Measure the bytes one busy host's harnesses append in a day, size the synthetic rows from that, and report the compressed bytes per uploaded gigabyte. With no TTL the table and its B2 backups only grow, so that number is what the maintainer revisits retention from.
- State in the table's `COMMENT` who can read it (every `quest_ro` token) and that rows never expire.
- The server lands first, as [server-skew](https://github.com/kixel-ai/quest/pull/1653) gates: list the endpoint under `Unposted` in `packages/server/test/wire.ts`, leaving its payload list empty until the sender posts, and cover it in the e2e smoke test with a fixture of its own.

Tests, with synthetic transcripts: a post without an ingest token, with a `quest_ro` token, or for a repository the App does not admit stores nothing; a retried chunk and an overlapping one leave one row per line; rows read back in offset order equal the posted file byte for byte; an oversized body is refused whole.

## Related

- [Transcript sender](/quest/m1/transcript-upload.md) - posts to this endpoint and closes the issue
- [Worker retirement](/quest/m0/visibility/retire-cf-worker.md) - moves records and reviews onto the same repository eligibility
