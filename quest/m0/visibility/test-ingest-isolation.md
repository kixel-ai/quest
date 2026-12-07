# [XS] Isolate tests from host ingest and query environment variables

## Goal

Running `just test` on an agent host with `QUEST_INGEST_URL`, `QUEST_INGEST_TOKEN`, `QUEST_QUERY_TOKEN`, or `QUEST_KIXEL_URL` exported never contacts a real Kixel Quest server or fails due to inherited host environment variables.

Non-goals: changing how production CLI commands read those variables.

## Plan

`test/preload.ts` (and test `setup()` helpers) currently clear `HOME` and `CLAUDE_CONFIG_DIR` but leave `QUEST_INGEST_URL`, `QUEST_INGEST_TOKEN`, `QUEST_QUERY_TOKEN`, and `QUEST_KIXEL_URL` inherited from the host, causing review tests to post fake runs to the live visibility server and failing `test/review-tiebreak.test.ts` ([kixel-ai/quest#1504](https://github.com/kixel-ai/quest/issues/1504)).

- Strip every real-service `QUEST_*` endpoint and credential variable (`QUEST_INGEST_URL`, `QUEST_INGEST_TOKEN`, `QUEST_QUERY_TOKEN`, `QUEST_KIXEL_URL`) in `test/preload.ts` (and any shared test env builder) before test modules run, while letting individual tests opt in to fake local servers by passing explicit `env` objects.
- Add a regression test verifying that a populated host `process.env` with `QUEST_INGEST_URL` and tokens cannot leak into a test run.

## Closes

- [#1504](https://github.com/kixel-ai/quest/issues/1504)
