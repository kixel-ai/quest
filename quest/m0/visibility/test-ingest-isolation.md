# [XS] Isolate tests from host ingest and query environment variables

## Goal

Running `just test` on an agent host with `QUEST_INGEST_URL`, `QUEST_INGEST_TOKEN`, `QUEST_QUERY_TOKEN`, or `QUEST_KIXEL_URL` exported never contacts a real Kixel Quest server or fails due to inherited host environment variables.

Non-goals: changing how production CLI commands read those variables.

## Plan

`test/preload.ts` clears `GIT_CONFIG_GLOBAL`, `QUEST_FORGE`, `QUEST_GATE_GROUP`, and session IDs, and imports `test/state.ts` to isolate `HOME`, `XDG_STATE_HOME`, `XDG_CONFIG_HOME`, and `CLAUDE_CONFIG_DIR`, but neither clears `QUEST_INGEST_URL`, `QUEST_INGEST_TOKEN`, `QUEST_QUERY_TOKEN`, or `QUEST_KIXEL_URL`. On an agent host exporting them, review tests post fake runs to the live visibility server and fail `test/review-tiebreak.test.ts` ([kixel-ai/quest#1504](https://github.com/kixel-ai/quest/issues/1504)).

- Strip every real-service `QUEST_*` endpoint and credential variable (`QUEST_INGEST_URL`, `QUEST_INGEST_TOKEN`, `QUEST_QUERY_TOKEN`, `QUEST_KIXEL_URL`) in `test/preload.ts` (and `test/state.ts` `beforeEach` if any test mutates `process.env` in process) before test modules run, while letting individual tests opt in to fake local servers by passing explicit `env` objects.
- Add a regression test verifying that a populated host `process.env` with `QUEST_INGEST_URL` and tokens cannot leak into a test run.

## Closes

- [#1504](https://github.com/kixel-ai/quest/issues/1504)
