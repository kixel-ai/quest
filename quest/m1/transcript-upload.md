# [M] An opted-in host uploads its new sessions' transcripts to its ingest server

## Goal

A host whose user ran `quest setup --transcripts` with an ingest server configured uploads the transcripts of the sessions it starts from then on to that server, where they are queryable in ClickHouse beside its session records. Consent is off by default and bound to that host and that origin.

Non-goals: uploading sessions that started before the opt-in, inferring consent from `--decisions`, the ingest token, or a Kixel Quest sign-in, deleting local sessions or stored rows on opt-out, changing the legacy signed-in `PUT /transcripts` path (which [the Worker retirement](/quest/m0/visibility/retire-cf-worker.md) deletes), or enabling it on the maintainer's hosts (owned by host configuration).

## Plan

Decided 2026-12-08 (maintainer, `/quest-run`, on [kixel-ai/quest#1688](https://github.com/kixel-ai/quest/issues/1688)):

- ✅ Reverse the 2026-12-01 decision to keep session transcripts local, as a default-off opt-in (rejected: close).
- ✅ Reuse `quest setup --transcripts` and `--no-transcripts` when ingest is configured, stored in `config.json` as `telemetry.transcripts` holding the consented origin and never read from `login.json` (rejected: a new `--ingest-transcripts` flag).
- ✅ Stored rows take the same `quest_ro` read access and no TTL as every other table, documented (rejected: a separate grant and a TTL).

Consent:

- With ingest configured, setup's transcript question and flags address the ingest origin, and say which origin and that only sessions started from now on are in scope. The question also says a transcript holds everything a session saw, that every `quest_ro` token can read it, that rows never expire, and that opting out later deletes nothing already stored.
- `telemetry.transcripts` holds the origin and the instant of the opt-in. Consent holds only while the configured ingest origin equals the stored one, so a changed origin uploads nothing until a new opt-in. Repeating `--transcripts` for the stored origin keeps its instant and leaves `config.json` alone, so a scripted rerun neither moves which sessions are in scope nor voids a host-metrics consent captured from the file.
- `--no-transcripts` declines every store: it clears `telemetry.transcripts`, drops this host's cursors and pending uploads, and still declines the sign-in's consent.

Sender:

- A session is in scope when its transcript starts at or after the opt-in instant and the server stored its record at the consented origin, sub-agent files included. Sending its record is what enrolls it, so a repository records do not cover uploads no transcript.
- Upload each file as append-only chunks from a per-file cursor: only complete lines past the cursor, never the whole file again. A line over the endpoint's limit is dropped with a note and the cursor passes it. A file shorter than its cursor is reported once and skipped, never re-sent from the start.
- Bind cursors and pending uploads to the origin they were queued for. They never move to another origin, and an opt-in elsewhere drops them.
- Recheck consent before each chunk, inside the lock the opt-out's purge takes, as host metrics does, so no chunk leaves after an opt-out returns.
- Transcripts never hold back records. A server without the endpoint (404) leaves them pending, said once, and a later pass uploads them once it has one. A failure that may pass leaves the chunk pending for a later pass; a refused body drops that chunk with a note; a repository the server does not admit drops its sessions' pending uploads with a note; a refused token stops as its record's refusal does.
- Keep the sender and its setup question apart from the legacy `transcripts.ts` and `login.ts`, so the Worker retirement deletes the signed-in path without touching this one.
- Move the endpoint from `Unposted` into `CANONICAL` (and `ENUMS` if any new enum applies) in `packages/server/test/wire.ts`, since this is the PR whose sender starts posting.

Update `README.md` and `quest setup --help`, which say transcripts stay local under ingest.

Tests, against a local ingest server and ClickHouse with synthetic transcripts: after an opt-in, a new session's rows in offset order equal its files byte for byte, and appending lines posts only those; a session started before the opt-in, a host that never opted in, and one whose origin changed post nothing to either origin; an opt-out between chunks sends no further chunk and leaves the local files; against a server without the endpoint the records are stored and the transcripts arrive once it gains one.

## Required

- [Transcript ingest endpoint](/quest/m1/transcript-ingest-server.md) - the endpoint, upload type, and table this posts to

## Closes

- [#1688](https://github.com/kixel-ai/quest/issues/1688)
