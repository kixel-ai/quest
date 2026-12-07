# [XS] Strip host Kixel Quest ingest and query env vars in tests

## Goal

Tests never depend on the host's Kixel Quest environment variables or post to a real Kixel Quest server: `test/preload.ts` clears `QUEST_INGEST_URL`, `QUEST_INGEST_TOKEN`, `QUEST_QUERY_TOKEN`, `QUEST_KIXEL_URL`, and any other host-only `QUEST_*` variables before tests run, so `just test` passes identically on configured agent hosts and clean machines.

Non-goals: deleting synthetic records already posted to staging, or changing production env-var resolution.

## Plan

Found when running `just test` on an agent host with `QUEST_INGEST_URL`, `QUEST_INGEST_TOKEN`, and `QUEST_QUERY_TOKEN` exported (during [kixel-ai/quest#1499](https://github.com/kixel-ai/quest/pull/1499)): `test/preload.ts` clears only five variables (`GIT_CONFIG_GLOBAL`, `QUEST_FORGE`, `QUEST_GATE_GROUP`, `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`), leaving ingest/query env intact. Because `packages/cli/src/review-record.ts` lets `QUEST_INGEST_URL` + `QUEST_INGEST_TOKEN` override `QUEST_KIXEL_URL`, `test/review-tiebreak.test.ts` fails 7 tests on an unmodified head, and any unstubbed subprocess test can send fake records with real host tokens to a live server.

- Clear `QUEST_INGEST_URL`, `QUEST_INGEST_TOKEN`, `QUEST_QUERY_TOKEN`, and `QUEST_KIXEL_URL` in `test/preload.ts` (and audit other host service/user vars such as `QUEST_LAND_BASE` and `QUEST_USER_ASKED`, while explicitly preserving `quest test` and gate runner controls: `QUEST_LIVE`, `QUEST_TEST_RUN`, `QUEST_TEST_FIXERS`, `QUEST_GATE_ADMITTED`, `QUEST_GATE_PRIORITY`, and `QUEST_GATE_GROUP_TREE` so subprocess tests do not re-enter the host gate while an outer `quest test` task holds a slot).
- Ensure any subprocess test helper that passes `process.env` inherits the stripped environment and opts into explicit loopback URLs and synthetic tokens only where a test explicitly starts a local fake server.
- Add a regression test verifying that an inert local HTTP sentinel named via inherited `QUEST_INGEST_URL`/`QUEST_INGEST_TOKEN`/`QUEST_QUERY_TOKEN` receives zero requests and does not break `review-tiebreak` or other review-recording tests.

## Closes

- [#1504](https://github.com/kixel-ai/quest/issues/1504)
