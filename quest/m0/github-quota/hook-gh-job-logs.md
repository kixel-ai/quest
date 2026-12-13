# [XS] Block per-job gh run view --log scrapes in quest hook

## Goal

Prevent agent sessions in Quest checkouts from draining the shared GitHub REST `core` rate limit by blocking `gh run view ... --job ... --log` in `quest hook`'s `PreToolUse` shell check across Claude Code, Codex, and Antigravity, directing agents to download the single-call run-level logs archive instead (`GET /repos/<owner>/<repo>/actions/runs/<id>/logs`, ~300× fewer REST calls). Non-checkout and host-wide shell protection is handled separately by the host `gh` reserve guard in [kixel-ai/dotfiles#1105](https://github.com/kixel-ai/dotfiles/issues/1105).

## Plan

On 2026-12-13, one agent looped `gh run view --repo moq-dev/moq --job <id> --log` across 1,414 jobs in 15 nightly runs (~3 REST calls/job = ~4,600 REST calls in 5 minutes), exhausting the fleet's shared 5,000/hr bucket. Downloading the run's single log archive costs 1 REST call per run.

1. Add a `ghJobLogs` rule to `RULES` in `packages/cli/src/rules.ts` (automatically included in `CHECKED_CONTEXT` for agents without hooks), explaining why `gh run view --job <id> --log` / `--log-failed` is blocked and naming the low-call alternatives (`gh api repos/<owner>/<repo>/actions/runs/<id>/logs > run.zip` to fetch and grep locally in 1 call, or `gh run view <run-id> --log-failed` without `--job` when debugging a failed run) plus the `QUEST_USER_ASKED=1` escape hatch when a human explicitly requests a single job's log.
   - Trade-off accepted explicitly: blocking `--job` + `--log`/`--log-failed` unconditionally (rather than trying to parse shell loop heuristics) also catches ad-hoc single-job fetches inside Quest checkouts, which can use `gh run view <run-id> --log-failed` (1 run-level archive call) or `QUEST_USER_ASKED=1`. Because `broken()` is gated on `questRoot(cwd)` (`packages/cli/src/hooks.ts:541, 644`), sessions running outside Quest checkouts rely on the host-level `gh` reserve guard in [kixel-ai/dotfiles#1105](https://github.com/kixel-ai/dotfiles/issues/1105).
2. Detect `gh run view` invocations carrying both `--job` (or `-j`) and `--log` / `--log-failed` in `broken()` (`packages/cli/src/rules.ts`), inspecting commands inside wrappers, subshells, loops, and `sh -c` just like the existing `pkill` and `load` rules, while allowing `--help`, run-level `gh run view <id> --log-failed` (without `--job`), and `QUEST_USER_ASKED=1`.
3. Add unit tests in `packages/cli/test/` covering direct calls, `for`/`while` loops, `sh -c`, `--log-failed`, run-level `--log-failed` (allowed), `--help`, and `QUEST_USER_ASKED=1` bypass across Claude, Codex, and Antigravity hook inputs.
