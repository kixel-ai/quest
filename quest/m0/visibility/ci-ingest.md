# [M] Post CI run status, JUnit results, and benchmark points to the ingest server

## Goal

Every CI run attempt that today leaves `metrics.json` or `junit.xml` artifacts for the legacy Worker to download instead posts its status, parsed JUnit results (failures and flakes included), and Bencher-style benchmark points directly to `POST /ingest/ci`, authorized by the job's GitHub Actions OIDC token or the merge queue runner's ingest token, so the server downloads no ZIP artifacts.

## Plan

Split from the [ingest server](/quest/m0/visibility/ingest.md) quest, whose `POST /ingest/ci` [kixel-ai/quest#1177](https://github.com/kixel-ai/quest/pull/1177) adds to `packages/server` (`ingest.md` keeps listing this work until that PR's rewrite drops it): it takes `packages/core`'s `CiUpload` (`parseCi`, bounded by `CI_TEST_LIMIT`, `CI_BENCHMARK_LIMIT`, `CI_MESSAGE_LIMIT`, and `CI_NAME_LIMIT`), with an OIDC token (audience `OIDC_AUDIENCE`) for its own repository, run ID, attempt, commit, event, and branch only, from an owner the server's `QUEST_OIDC_OWNERS` allows.

- Add a `quest` command that reads a run's JUnit XML (reusing an existing JUnit reader, such as the one `quest run` or `packages/web/src/junit.ts` uses, moved to `packages/core` if shared) and `metrics.json`, builds a `CiUpload`, truncates failure messages to `CI_MESSAGE_LIMIT`, and posts it, taking an OIDC token in GitHub Actions or `QUEST_INGEST_TOKEN` elsewhere.
- Call it from the workflows and the `quest land` gate that produce those reports today, after the run attempt ends, without failing the job when the post fails.

Tests: the command builds a `parseCi`-valid upload from fixture JUnit and `metrics.json` files (flaky retries, skipped tests, crates), truncates long messages, and posts with an OIDC token or ingest token; an end-to-end test posts through the real `packages/server` against ClickHouse.

## Waiting

- kixel-ai/quest: [kixel-ai/quest#1177](https://github.com/kixel-ai/quest/pull/1177) adds `POST /ingest/ci`, `CiUpload`/`parseCi`, and `OIDC_AUDIENCE`, which this quest posts with; delete this item once it merges.
