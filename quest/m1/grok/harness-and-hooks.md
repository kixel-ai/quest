# [M] Register Grok Build harness, session detection, and hooks

## Goal

Add `grok` (Grok Build CLI) as a supported interactive/writer/advice harness in Quest CLI: wire `HARNESSES`, environment stripping, session/process detection, `quest setup` hook installation and `quest hook --harness grok` rule enforcement and start/branch tracking, and add `GROK_HOME` to confined reviewers' denied login paths.

Non-goals: queueing Grok stop records for `quest records flush` (owned by `/quest/m1/grok/token-max-pin-and-telemetry.md` so flushes never drop unparsed `grok` records before `token-max` supports `--harness grok`), implementing the confined headless `quest review` harness for `grok` (owned by `/quest/m1/grok/reviewer-harness.md`), or adding `grok` to built-in `models.ts` ladders (owned by `/quest/m1/grok/enable-built-in-ladders.md`).

## Plan

- **Harness registry and environment isolation (`packages/cli/src/review/harness.ts`, `packages/cli/src/review/claude-sandbox.ts`)**:
  - Split `HARNESSES = ["claude", "codex", "agy", "grok"] as const` ahead of `REVIEW_HARNESSES = ["claude", "codex", "agy"] as const` (until `/quest/m1/grok/reviewer-harness.md` reunifies them), so `models.json` accepts `grok` for `writers`, `writerStarts`, and `advice` right away while refusing it in `reviews` until confinement lands.
  - Add `grok` login metadata to `LOGINS` (verified against the installed `grok` CLI's auth command and unauthorized error text) and strip `GROK_*` (except `GROK_HOME`) and `XAI_API_KEY` in `STRIPPED` so spawned agents do not inherit a parent session's credentials or session state.
  - Add `"GROK_HOME"` (and `~/.grok` under home) to `LOGIN_PATHS` / denied read paths in `packages/cli/src/review/claude-sandbox.ts` so existing `claude`/`codex`/`agy` reviewers cannot read Grok keys or transcripts.
- **Session & process resolution (`packages/cli/src/sys/session.ts`)**:
  - Verify against the live `grok` CLI which environment variable names the active session (documented as `GROK_SESSION_ID`) and what process basename `grok` runs as, then add `["grok", "<VAR>"]` to `VARIABLES` and `"grok"` to `agentProcesses()` so `quest pr hold`, `quest records route`, and hooks attribute calls to the calling Grok session.
- **Hooks (`packages/cli/src/quest/hooks/grok.ts`, `settings.ts`, `types.ts`, `packages/cli/src/commands/hook.ts`)**:
  - Verify the live `grok` CLI's hook file discovery (`$GROK_HOME/hooks/quest.json`, default `~/.grok/hooks/quest.json`), exact stdin JSON fields (`hookEventName`, `sessionId`, `cwd`, `toolName`, `toolInput`), stdout allow/deny format + exit code, and whether `grok` also loads `~/.claude/settings.json` (ensure Quest hooks do not double-fire or conflict with Claude Code's settings).
  - Add `quest hook --harness grok` to `packages/cli/src/commands/hook.ts`, enforcing the shared `broken()` / `reachedRoot()` / T3 delegation rules on `PreToolUse` (fail-closed on malformed/missing tool args, matching `agy.ts`) and recording session starts and reached branches (leaving stop record queueing to `/quest/m1/grok/token-max-pin-and-telemetry.md` so `send-group.ts` never drops `grok` sessions before `token-max` supports `--harness grok`).
  - Wire `"grok"` into `targets()`, `setup()`, and `hookState()` in `packages/cli/src/quest/hooks/settings.ts` when `grok` is installed or `$GROK_HOME` / `~/.grok` exists.
- **Docs & tests**:
  - Document `grok` setup and `models.json` usage in `docs/agents.md` and `docs/routing.md`.
  - Add unit tests for `grok` hook install/drift/remove, `PreToolUse` allow/deny/fail-closed behavior, session start/branch tracking, `callingSession()` resolution, `models.json` validation (accepting `grok` in writers/advice, rejecting in reviews until reviewer harness lands), and `STRIPPED` / `LOGIN_PATHS`.
  - Run `just fast` and `just gate`.

## Waiting

- kixel-ai/dotfiles: install `grok` on a Linux/macOS host ([host configuration](https://github.com/kixel-ai/dotfiles/issues/2251)) so exact CLI hook JSON payloads, auth command/errors, and session environment variables are verified against the real binary rather than guessed; check with `grok --version`.

## Related

- [Grok reviewer harness](/quest/m1/grok/reviewer-harness.md) - adds confined headless `quest review` support and reunifies `REVIEW_HARNESSES`
- [Grok token-max pin and telemetry](/quest/m1/grok/token-max-pin-and-telemetry.md) - adds stop record queueing and prices Grok transcripts once `token-max` supports `--harness grok`
