# [M] Eliminate Codex 1-second write_stdin polling burn and measure polling waste

## Goal

Stop Codex sessions from burning full-context LLM turns on 1-second empty `write_stdin` polls while waiting on long builds, tests, or proofs, and record empty-poll turn and token waste in Quest session telemetry so the reduction is verified in ClickHouse.

Non-goals: capping build/test timeouts or changing non-Codex harnesses.

## Plan

Server expansion first. After the deployed server accepts `emptyPolls`, remove it from `Unsent`, enable CLI extraction and emission, and validate against retained rollouts independently of the [fleet change](https://github.com/kixel-ai/dotfiles/issues/1265). See the [spike](../../docs/spikes/codex-write-stdin-polling.md) for response accounting and the comparison query.

Decided 2026-12-19 (maintainer, `/quest-plan`): ✅ Plan spike + fix to eliminate 1s `write_stdin` polling at the right layer (Codex/harness/Quest) and measure empty-poll tokens in telemetry (rejected: prose-only rule first; drop).

Measured baseline (36h across 2026-12-18 to 2026-12-19 across five agent hosts):
- Across all five hosts, **14,116 empty `tools.write_stdin({chars:"", yield_time_ms:1000})` turns** consumed **3.61B of 12.89B Codex input+cached tokens (28.0% of all Codex tokens fleet-wide)** — roughly **$185/week subscription-effective** (~$8.5k/week API list price).
- By host role: **27.4%–34.9%** of Codex tokens on Linux build/proof/workstation hosts vs **3.9%** on a macOS host running shorter tasks; individual long-build sessions hit **34%–47%** empty-poll turns (up to 278 empty `write_stdin` polls in one 813-turn session).
- Sampled transcripts on both `codex-cli 0.177.4` and `0.179.0` show Codex running inside its JS `exec` tool calling `tools.exec_command({..., yield_time_ms: 1000})` followed by repeated 1-second `tools.write_stdin({session_id, chars: "", yield_time_ms: 1000})` turns returning empty output while `just ci`, `cargo nextest`, or Lean proofs run.

Implementation steps:
1. **Pin down the cause and land a structural fix:** Inspect why Codex chooses `yield_time_ms: 1000` in JS `exec` mode (Codex CLI tool schema/defaults, harness prompt/wrapper, or `quest gate` interaction) and eliminate multi-turn 1s polling structurally (Codex CLI config, harness `exec` wrapper/default, or blocking `quest gate` wait path — filing a follow-up issue in the owning repo if the fix lives outside Quest rather than closing the quest with a prose-only rule). Any context note is allowed only alongside a structural fix.
2. **Measure in telemetry:** Extract empty-poll `write_stdin` turn count and input+cached token count from Codex rollouts in `packages/cli/src/transcript.ts` and carry them as optional fields on `SessionRecord` (`packages/core` -> `packages/server` ingest -> `sessions` / `v_sessions`), keeping `packages/server` ingest backward-compatible with older senders (`expand before contract`).
3. **Verify the drop:** Add unit tests covering Codex JS `exec` `write_stdin` empty-poll extraction (distinguishing interactive input from empty `chars: ""` polls) and document the pre/post measurement query for verifying the fleet-wide drop below 5% on Linux build hosts.

## Related

- [Spend tail and unmatched reviews](/quest/m1/spend-tail-and-unmatched-reviews.md) - broader long-session spend analysis
