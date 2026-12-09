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
- Each line is one row of a new table, keyed so a retried chunk replaces its own rows: the repository ID, harness, session, file, and the line's byte offset. A row also holds the line as sent and the host its ingest token names. Ordering by offset within a file reproduces that file.
- Refuse a repository `POST /ingest/records` would refuse, through one check both endpoints call, so the enforcement [the Worker retirement](/quest/m0/visibility/retire-cf-worker.md) adds there covers transcripts without a second copy. Whichever lands second extends the other.
- `/api/query` reads every table with `FINAL` under `quest_reader`'s fixed limits (10 s, 1 GB of memory, 64 MiB of result). Order and partition the table so reading one session and searching a bounded time range both fit. Measure both on synthetic rows at a year of the volume below, and record the numbers in the PR.
- Volume to size against: one host's sender read 774 MB of transcripts touched in a 9-hour window ([sender cadence](/quest/m0/telemetry/sender-cadence.md)). With no TTL the table only grows, and the scheduled B2 backups grow with it; report the compressed bytes per uploaded gigabyte so the maintainer can revisit retention from a number.
- State in the table's `COMMENT` who can read it (every `quest_ro` token) and that rows never expire.
- Follow the server-first rollout [server-skew](https://github.com/kixel-ai/quest/pull/1653) gates: add the endpoint's payload to `packages/server/test/wire.ts`, and the endpoint to the e2e smoke test.

Tests, with synthetic transcripts: a post without an ingest token, with a `quest_ro` token, or for an ineligible repository stores nothing; a retried chunk and an overlapping one leave one row per line; rows read back in offset order equal the posted file byte for byte; an oversized body is refused whole.

## Related

- [Transcript sender](/quest/m1/transcript-upload.md) - posts to this endpoint and closes the issue
- [Worker retirement](/quest/m0/visibility/retire-cf-worker.md) - adds the server-side repository eligibility this endpoint shares with records
