# [S] Expand external-repo E2E test to exercise quest test, records route, loop, and /quest-iterate

## Goal

Close the coverage gaps in `#3118`'s hermetic outside-repository E2E test (`packages/cli/test/external-compat.test.ts`) so the external `/quest-run` compatibility floor is actually exercised end-to-end—including `quest test` on a Nix-less host, zero-config `quest records route` and `quest loop`, and a review-finding → fix → round-2 `/quest-iterate` cycle.

Non-goals: adding network calls, relaxing the zero-escape `fetch` guard, breaking Test 1's no-`quest.toml`/no-session contract, or adding Windows sandbox tests (covered separately).

## Plan

Decided 2027-01-02 (maintainer, `/quest-plan` PR audit): ✅ close the `#3118` E2E coverage gaps cleanly while keeping the test fast (~5–8s) and strictly hermetic.

- **Extend `quest()` helper and run `quest test`, `records route`, and `loop` in Test 2 only (`packages/cli/test/external-compat.test.ts:207`):**
  - Keep Test 1 (which runs without `quest.toml` or an agent session) untouched inside `lifecycle()`.
  - Extend the `quest()` child-process helper with optional `stdin`, `env`, and expected-`stderr` assertions (since `quest test` prints its `quest: base ...` line to stderr and `quest loop --save` reads stdin under a session env).
  - In Test 2 (which already writes `[tests.unit]\ntier = "gate"\nrun = "true"` into `quest.toml`), actually invoke `quest test --tier gate` on the Nix-less PATH, plus `quest records route --role coordinating` and `quest loop --save` / `quest loop --clear` (with stdin and a minimal session env matching `packages/cli/assets/skills/run.md:9,13,27`), asserting zero non-`api.github.com` network escapes when no Kixel ingest URL or token is configured.
- **Cover one review-finding → iterate → round-2 pass:**
  - Add a case where Round 1 returns a blocking finding, the outside user pushes a fix commit, and Round 2 passes and lands—proving `/quest-iterate` and multi-round saved review state work cleanly on an outside repo.
- **Verification:**
  - Run `bun test packages/cli/test/external-compat.test.ts` and `just gate`.
