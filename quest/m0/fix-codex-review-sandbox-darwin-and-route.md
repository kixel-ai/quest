# [S] Fix macOS Codex review-sandbox probe scope and carry validated codexRoute config

## Goal

Restore green live `just review-sandbox` for Codex on macOS and Linux by scoping the nested-`CODEX_HOME` binary execution probe in `test/live/review-sandbox.test.ts` to Linux (matching `codexSandbox()`'s settled contract without weakening macOS Seatbelt) and carrying the host's allowlist-validated Codex route (`codexRoute`) into the suite's disposable `CODEX_HOME/config.toml`.

Non-goals: relaxing macOS Seatbelt confinement (no `CODEX_HOME/packages/standalone` read carve-out, and mirroring `linuxMasks()` does not resolve Seatbelt `:minimal` symlink `file-read-metadata` denials), copying raw host `~/.codex/config.toml` wholesale, or changing unrelated macOS symlinked `$HOME` `PATH` handling (such as `~/.nix-profile` outside `nix develop`).

## Plan

Decided 2026-12-30 (maintainer, `/quest-import` [#2965](https://github.com/kixel-ai/quest/issues/2965)):

- ✅ Gate the inner nested-`CODEX_HOME` binary probe in `test/live/review-sandbox.test.ts` to Linux without relaxing macOS Seatbelt, and serialize allowlist-validated `codexRoute()` output into the suite's disposable `CODEX_HOME/config.toml` (rejected: carving out `CODEX_HOME/packages/standalone` in macOS Seatbelt; splitting into two quests without carrying custom proxy provider config).
- Note for the implementation PR's `## Caused by`: verified culprit PR for the macOS Seatbelt probe regression is [#2844](https://github.com/kixel-ai/quest/pull/2844) (`d6cc3f298`); [#2353](https://github.com/kixel-ai/quest/pull/2353) (`77204de58`) is prior art for carrying explicit host proxy config in `test/live/review-sandbox.test.ts`.

### 1. Gate the nested-`CODEX_HOME` binary exec check to Linux (`test/live/review-sandbox.test.ts:564-652`, `packages/cli/test/claude-sandbox.test.ts:276-318`)

- Keep macOS Seatbelt strict (`packages/cli/src/review/harnesses/codex.ts:168-238`, where `profile()` at line `216` applies `linuxMasks()` only on `linux` and leaves `deny` intact on `darwin`, matching `codexSandbox()` at `codex.ts:251-375` — specifically lines `270, 290-305, 360` — and `docs/review/sandbox.md:14-15`).
- In `test/live/review-sandbox.test.ts:564-652` (`a writer's Codex reviewer confines tool subprocesses`), gate **only** the inner `'"$2" --version || exit 1'` check at line `619` behind `process.platform === "linux"` (keeping the `shift 2` positional argument handling intact so `$@` still iterates every hidden canary). Keep the outer nested-path `spawnSync(join(bin, "codex"), ["sandbox", ...])` launch (`review-sandbox.test.ts:641-645`), `git show HEAD:src/lib.ts`, patch read (`cat "$1"`), write/network/env denials, and all 7 hidden canaries (`checkout/.git/quest/review/state.json`, `home/note`, `codexHome/auth.json`, `codexHome/sessions/note`, `release/note`, `runtime/note`, `temporary/note`) enforced on both macOS and Linux.
- Add a Darwin-enabled unit test in `packages/cli/test/claude-sandbox.test.ts` alongside lines `276-318` confirming that on macOS `codexPermissions()` keeps `CODEX_HOME` (and its realpath) mapped to `"deny"` (no `packages/standalone` carve-out) while allowing the canonical Codex executable, checkout, and diff directory.

### 2. Serialize allowlist-validated `codexRoute()` into disposable `CODEX_HOME/config.toml` (`packages/cli/src/review/codex-route.ts`, `test/live/review-sandbox.test.ts:237-260, 318-327, 361-379`, `docs/review/sandbox.md:36-45`)

- Move the HTTP(S) protocol and URL userinfo (`url.username || url.password`) validation from the `config.toml` branch (`packages/cli/src/review/codex-route.ts:149-151`) into `codexGateway()` (`codex-route.ts:222-233`) so `env.OPENAI_BASE_URL` (which currently returns early at `codex-route.ts:125`) fails closed on non-HTTP(S) URLs and embedded credentials just like `config.toml`'s `openai_base_url`.
- Export a small TOML serializer (e.g., `codexRouteToml(route: CodexRoute): string`) from `packages/cli/src/review/codex-route.ts` (`codex-route.ts:50-52, 95-115, 124-219`) that formats an already allowlist-validated `CodexRoute` as top-level TOML lines with zero literal secrets (defensively re-verifying HTTP(S) protocol and absence of URL userinfo before emitting `openai_base_url`):
  - For a custom `provider`: emit `model_provider = "<id>"` and `model_providers.<id> = <inline>` (with `auth.cwd` already pinned and checkout-escape checked by `codexRoute()`).
  - For a `gateway`: emit `openai_base_url = "<url>"` — because Codex ignores `OPENAI_BASE_URL` in the environment directly (`packages/cli/src/review/harnesses/codex.ts:415-417`), serializing `gateway.url` as `openai_base_url = "..."` ensures the unsandboxed `control()` run (`test/live/review-sandbox.test.ts:361-379`) honors it alongside `quest review`.
- In `test/live/review-sandbox.test.ts:237-260` (`home("codex", trust)`):
  - Resolve the host route via `codexRoute(hostEnv, clone)` before writing the disposable `config.toml`, passing `process.env` with `HOME` resolved via `userInfo().homedir` when `process.env.HOME` is a fresh home without `.codex` (so `~` expansion in `auth.cwd` and default `~/.codex/config.toml` lookup work under fresh-`HOME` test invocations while honoring `process.env.CODEX_HOME` when set).
  - Prepend `codexRouteToml(route)` at the **top** of disposable `CODEX_HOME/config.toml`, strictly **before** `[projects.<clone>]` and `[hooks.state.*]` (so root-table keys are not nested inside a `[projects.*]` table and `dir.trusted()` at line `255` stays intact).
  - Skip `borrow(join(source, "auth.json"), join(path, "auth.json"))` (returning a no-op `release`) when `route?.provider && !route.provider.login`, matching `prepare()` at `packages/cli/src/review/runner.ts:86-174` (specifically line `147`) so custom proxy hosts without a fresh `auth.json` pass all Codex tests (`test/live/review-sandbox.test.ts:412-435, 702-719`) instead of failing with `reason: "login rejected"` at `packages/cli/src/review/runner.ts:291-292`.
- Document the unsandboxed `control()` run client-key trade-off for carried Codex routes in `docs/review/sandbox.md:36-45` alongside the existing `claude-gateway` note from [#2353](https://github.com/kixel-ai/quest/pull/2353).

### 3. Verification

- Add unit tests in `packages/cli/test/review-gateways.test.ts` (alongside lines `83-290`):
  - Round-trip `codexRouteToml()` serialization back through `codexRoute()` for custom providers (including pinned `auth.cwd`, `env_key`, `env_http_headers`, `query_params`, and `requires_openai_auth`), flattened `[profiles.<name>]` selections, and `OPENAI_BASE_URL` / `openai_base_url` gateways.
  - Confirm fail-closed rejection of unsupported or credential-bearing inputs (`http_headers`, `experimental_bearer_token`, URL userinfo in both `config.toml` `openai_base_url` and `env.OPENAI_BASE_URL` as well as in `codexRouteToml()`, checkout-internal `auth`, invalid TOML) and confirm prepending serialized lines before `[projects.<clone>]` parses cleanly at the TOML root table without breaking `[projects.*]` trust entries.
- Add the Darwin-enabled `codexPermissions()` test in `packages/cli/test/claude-sandbox.test.ts`.
- Run `just gate`.
- Live cross-platform verification (not run by `just gate`): run `QUEST_SANDBOX_CLIS=codex just review-sandbox` on both macOS (inside `nix develop`, where `TMPDIR` is under `/tmp`, exercising the non-`/private/var` path) and Linux, covering both custom proxy providers (verifying `auth.json` is not required) and direct-OpenAI fallback.

## Closes

- [#2965](https://github.com/kixel-ai/quest/issues/2965) - restores green live Codex `just review-sandbox` on macOS and Linux

## Related

- [Run reviews in isolated remote-free snapshots and retire embeddedGitCredential](/quest/m1/cli-redesign/review-isolated-snapshot.md) - sibling review-sandbox confinement work that validates against live `just review-sandbox`
- [Fix Codex outer exec yield guidance, spike diagnosis, and review harness config](/quest/m0/fix-codex-outer-exec-yield.md) - companion `m0` Codex review harness fix
- [Model check](/quest/m1/model-check.md) - monthly CLI/model audit that depends on live `just review-sandbox` passing
