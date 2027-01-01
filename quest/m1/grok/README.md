# Grok Build harness support

## Goal

Add xAI's native Grok Build CLI (`grok`) as a first-class 4th harness in Quest alongside `claude`, `codex`, and `agy`—covering server pricing and subscription multipliers, CLI routing/hooks/session tracking, a confined headless `quest review` harness verified by `just review-sandbox`, `token-max` transcript telemetry, and built-in `grok-5-beta` fallback entries in `models.ts`—so hosts with xAI API keys/credits or X Ultra subscriptions can route Quest writers, advice, and reviews to Grok 5.

Non-goals: routing Grok through Claude Code's Anthropic-compatible endpoint, enrolling a built-in Grok writer or reviewer A/B experiment before gathering host-steered PR data, or managing host CLI installs/keys here (tracked in [host configuration](https://github.com/kixel-ai/dotfiles/issues/2251)).

## Plan

Decided 2027-01-01 (maintainer):
- ✅ Build around the native Grok Build CLI (`grok`) as a 4th harness alongside `claude`, `codex`, and `agy` so Grok runs on its RL-trained agent loop, uses native `--sandbox`/`--effort`/ACP, and can occupy its own review seat beside Claude Opus (rejected: reusing `claude` via `ANTHROPIC_BASE_URL=https://api.x.ai`, which shares Claude's review seat and relies on xAI's compatibility endpoint).
- ✅ Add `grok` (`grok-5-beta`) to built-in `WRITERS` and `REVIEWS` as a fallback behind Astra with no built-in A/B yet—leaving `WRITER_EXPERIMENTS` empty and `review-opus-xhigh` undisturbed while hosts steer traffic via `models.json` (`writerStarts` / `reviews`)—and let monthly `model-check` bump `grok-5-beta` to `grok-5` on GA (rejected: enrolling a built-in 75/25 writer A/B or displacing Astra in Seat 2 immediately; deferring built-in enrollment until `grok-5` GA).
- ✅ Map `grok-5` and `grok-5-beta` at Priors' preliminary `45.50x` X Ultra multiplier in `v_subscription_multipliers` so dashboard sub-cost views compare Grok 5 against Opus, Astra, and Neon from day one, rechecking in the Jan 28 `model-check` (rejected: leaving `grok-5*` unmapped/`NULL` in `v_subscription_multipliers`).

Companion cross-repository issues:
- Upstream transcript reader: https://github.com/kixel-ai/token-max/issues/586
- Maintainer host rollout and `models.json` routing: https://github.com/kixel-ai/dotfiles/issues/2251
