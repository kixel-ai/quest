# [M] Add confined Grok Build headless reviewer harness and sandbox tests

## Goal

Implement `packages/cli/src/review/harnesses/grok.ts` so `quest review` can seat Grok Build (`grok`) as a confined headless reviewer on trusted and untrusted contributor PRs, and prove its confinement mechanically in `just review-sandbox` on Linux and macOS.

## Plan

- **Prior art to start from (`575cd83586^:packages/cli/src/review.ts`, lines 2148–2317)**:
  - Quest's earlier Grok reviewer (removed in `#1335`) recorded concrete CLI flags and confinement gaps that this implementation must address rather than re-discovering: `grok` used `--output-format json`, `--reasoning-effort`, `--sandbox strict`, `--permission-mode dontAsk`, `--tools read_file`, `--disable-web-search`, `--no-subagents`, `--no-memory`, `--no-plan`, `--rules`, `--deny`, `--json-schema`, `--prompt-file`, and `GROK_{CLAUDE,CURSOR}_{AGENTS,HOOKS,MCPS,RULES,SKILLS}_ENABLED=0`. Re-verify each flag against the current `grok` release before coding.
- **Reviewer implementation (`packages/cli/src/review/harnesses/grok.ts`, `index.ts`, `harness.ts`, `host.ts`, `limit.ts`)**:
  - Implement `Reviewer` (`status`, `supported`, `login`, `profile: "GROK_HOME"`, `credentials: ["XAI_API_KEY"]`, `connection`, `unauthorized`, `ask`, `resume`, `reader`). For direct Grok access, `prepare()` in `runner.ts` forwards the key only when there is no stored login, preserving X Ultra logins while supporting API-key-only hosts.
  - Verify how current `grok` passes large prompts (`--prompt-file` vs stdin), enforces `--json-schema`, resumes turns (`--resume <session>`), and reports `session`, `text`, `usage` (input, cache read/creation, output), API HTTP statuses, and rate/quota limits (`limit.ts`).
  - Add `"GROK_HOME"` and `"XAI_API_KEY"` readiness inputs (presence/hash, never the secret) to `READINESS_ENV` in `packages/cli/src/review/host.ts`, and pin a minimum verified `grok --version` in `supported()` (matching `agy.ts`).
  - Reunify `REVIEW_HARNESSES` with `HARNESSES` (`["claude", "codex", "agy", "grok"]`) and register `grok` in `REVIEWERS` (`packages/cli/src/review/harnesses/index.ts`).
- **Fail-closed confinement (trust boundary)**:
  - **Do not rely on `--sandbox strict` alone.** As recorded in `575cd83586^:packages/cli/src/review.ts:2151-2258`, Grok's `strict` sandbox still allowed reads of `~/.grok` (its own login and sessions) and other CLIs' logins, and Grok only warned (`sandbox could not be applied`) and continued unconfined when the sandbox failed to apply:
    - Check Landlock (`/sys/kernel/security/lsm` on Linux) / Seatbelt (macOS) in `supported()` and fail closed on other platforms (`ReviewerUnavailableError("grok", "not supported", ...)`).
    - Fail any turn in `reader()` whose stderr/output reports `sandbox could not be applied` (even on exit code 0), returning `unsupported` so an unconfined turn can never pass a review.
    - Pass explicit `--deny` rules blocking `Bash`, `Edit`, `Write`, `WebFetch`, `WebSearch`, `MCPTool`, `Read(..)` / parent traversals, `GROK_HOME`, `LOGIN_PATHS`, and every path beside the turn's workspace (including `~`/`~/...` spellings, refusing the host when a sibling path contains rule delimiter characters, matching `grokDeny()` in `575cd83586^`).
  - **Block both checkout AND user-level MCP servers, hooks, rules, and unlisted tools.** Pass `GROK_{CLAUDE,CURSOR}_{AGENTS,HOOKS,MCPS,RULES,SKILLS}_ENABLED=0`, never pass `--trust` on reviewed checkouts, run with an explicit read-only tool allowlist (`--tools read_file`, `--permission-mode dontAsk`, `--disable-web-search`, `--no-subagents`, `--no-memory`, `--no-plan`), and prevent user `GROK_HOME` MCP servers, hooks, and rules from loading in a review turn (using `grok`'s native disable flags/settings if available—like `agy.ts`'s `inheritMcp: false` and `inheritCustomizations: false`—or an isolated per-turn `GROK_HOME` carrying only credentials; fail closed in `supported()` if user MCP servers/hooks cannot be disabled or isolated).
- **Live sandbox verification (`packages/cli/test/sandbox.ts`, `sandbox.test.ts`, `review-grok.test.ts`)**:
  - Add `"grok"` to `SANDBOX_CLIS` and add live confinement tests proving a `grok` review turn cannot write to the checkout, cannot read `GROK_HOME` or other `LOGIN_PATHS`/sibling worktrees/parent `.git`, cannot execute checkout hooks/MCP servers, cannot load or invoke a planted user-level `GROK_HOME` MCP server, hook, or rule, and cannot make outbound network requests.
  - Add deterministic unit tests for `grok.ts` turn construction, `--deny` rule generation, `sandbox could not be applied` failure detection, output parsing, error/rate-limit classification, and readiness checks.
  - Run `just fast`, `just gate`, and `just review-sandbox` (with `QUEST_SANDBOX_CLIS=grok`) on Linux and macOS.

## Hosts

- linux - verifies Landlock sandbox confinement in `just review-sandbox`
- macos - verifies Seatbelt sandbox confinement in `just review-sandbox`

## Required

- [Grok harness and hooks](/quest/m1/grok/harness-and-hooks.md)

## Waiting

- kixel-ai/dotfiles: install and authenticate `grok` on Linux and macOS hosts ([host configuration](https://github.com/kixel-ai/dotfiles/issues/2251)) so `just review-sandbox` passes live; check with `grok --version` and `grok` auth status.

## Related

- [Enable Grok 5 in built-in ladders](/quest/m1/grok/enable-built-in-ladders.md) - promotes `grok` into built-in `REVIEWS` once this lands
