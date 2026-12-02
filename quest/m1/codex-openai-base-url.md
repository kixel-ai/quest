# [XS] Honor top-level openai_base_url from Codex config.toml in quest review

## Goal

When `OPENAI_BASE_URL` is unset, `quest review` reads a top-level (or active profile) `openai_base_url` from the user's Codex `config.toml` and carries it past `--ignore-user-config` under the exact same gateway routing and bare-gateway credential rules as `OPENAI_BASE_URL`, so Codex gateway users do not silently fall back to OpenAI's stored login.

Non-goals: carrying other built-in Codex providers (`ollama`, `lmstudio`, `amazon-bedrock`, rejected in [kixel-ai/quest#1220](https://github.com/kixel-ai/quest/issues/1220)) or letting `config.toml` override `OPENAI_BASE_URL`.

## Plan

Introduced by [kixel-ai/quest#271](https://github.com/kixel-ai/quest/pull/271) and deferred as a follow-up from [kixel-ai/quest#1202](https://github.com/kixel-ai/quest/pull/1202): `--ignore-user-config` drops `openai_base_url` from `$CODEX_HOME/config.toml`, and newer Codex releases no longer read `OPENAI_BASE_URL` directly, so users configuring an OpenAI-compatible gateway via `openai_base_url` in `config.toml` fall back to OpenAI's stored login.

- Reuse the Codex TOML reader and profile resolution landed in [kixel-ai/quest#1202](https://github.com/kixel-ai/quest/pull/1202) (`packages/cli/src/review.ts`, `codexProvider`): when `OPENAI_BASE_URL` is unset and no custom `[model_providers.<id>]` is active, read `openai_base_url` from the active profile or top level of `$CODEX_HOME/config.toml` (else `~/.codex/config.toml`).
- Validate `openai_base_url` with the same fail-loud rules (refuse userinfo in the URL, invalid types, or malformed TOML).
- Wire the carried `openai_base_url` through the exact same path as `OPENAI_BASE_URL` (`codexFlags`, `bareGateway` credential check, `routeUnchecked` preflight, and `RETRIED_429` handling), with `OPENAI_BASE_URL` still taking precedence when set.
- Update `quest review --help` and `README.md` if gateway routing wording names `OPENAI_BASE_URL`.

Tests: extend `test/review-gateways.test.ts` covering top-level and profile `openai_base_url` passed as `-c openai_base_url=...` on review and resume turns, bare-gateway credential check firing when `CODEX_API_KEY`/`CODEX_ACCESS_TOKEN` are absent, `OPENAI_BASE_URL` overriding `config.toml`, and URLs with userinfo refused.

## Closes

- [#1221](https://github.com/kixel-ai/quest/issues/1221)
