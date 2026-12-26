# [S] Make quest setup agent-aware, quiet when unconfigured, and improve non-NixOS sandbox diagnostics

## Goal

Fix five concrete setup and reviewer-sandbox DX rough edges without adding new flags or breaking existing Codex/Antigravity installs:

- Stop unconditionally creating `~/.claude/settings.json` when Claude Code is neither installed nor configured.
- Keep installing Codex hooks whenever `~/.codex` (or `CODEX_HOME`) exists (preserving app/editor-only Codex users without `codex` on shell `PATH`), while softening `quest setup status` when `codex` is not on `PATH` so it prints a clear note instead of failing with `codex is not on PATH`. Keep Antigravity discovery (`~/.gemini/config` and T3 profiles) unchanged.
- Stay quiet about Kixel Quest host-metrics opt-in during `quest setup` when no ingest server is configured (`ingestTarget(env) === null` and `QUEST_INGEST_URL` unset), without letting a malformed or wrong-mode `ingest.json` prevent hook installation.
- Warn during `quest setup` / `quest setup status` when `quest` is not on `PATH`, and tailor stale-release upgrade instructions to `installation()` (standalone, mise, or Nix).
- Include existing `/opt/homebrew` in `claude-sandbox.ts` `SYSTEM` read paths (Apple Silicon macOS) and append missing `bubblewrap`/`socat` package hints on Linux sandbox failure.

Non-goals: adding a `--agent` CLI flag, building a parallel unconfigured-host hold/routing/experiment mode, or relaxing Claude sandbox write/network/credential confinement ([2026-12-25 decision](/docs/decisions/2026-12-25-claude-reviewer-sandbox.md)).

## Plan

Decided 2026-12-26 (W8-P7 prune & decide): ✅ collapse the external-OSS adoption epic into one focused `[S]` setup + sandbox DX quest, keeping `~/.codex` hook installation intact for editor/app-only Codex users while softening `quest setup status` when `codex` is off `PATH`, warning and continuing to install hooks if `ingestTarget()` throws on a broken `ingest.json`, dropping `--agent` flag sprawl, and folding in `/opt/homebrew` and Linux `bwrap`/`socat` sandbox hints (rejected: keeping four separate external-OSS quests with parallel unconfigured hold/routing engines, custom `[repo] task_cache_url` credential isolation, and two-step non-`quest-land` parking).

1. **Agent-aware hook discovery (`packages/cli/src/quest/hooks/settings.ts`, `packages/cli/src/commands/install.ts`):**
   - In `targets(env)`, include Claude Code when `which("claude", env) !== undefined || existsSync(dirname(settingsPath(env))) || Boolean(env.CLAUDE_CONFIG_DIR)` instead of always creating `~/.claude/settings.json`.
   - Keep Codex (`existsSync(codexHome)`) and Antigravity (`~/.gemini/config` and `t3AntigravityConfigs(env)`) target discovery unchanged so app/editor-only Codex users with `~/.codex` still get hooks installed cleanly.
   - In `quest setup status`, when `codex` is not on `PATH` (`which("codex", env) === undefined`) and Codex's `hooks.json` is installed and current, print a clear note (`Codex hooks are installed in <path>, but codex is not on PATH to verify trust; run /hooks in Codex`) instead of failing status with `codex is not on PATH`.
   - When zero targets are detected, print an actionable message naming `claude`, `codex`, and `agy`.

2. **Quiet unconfigured host-metrics, hook `PATH` check, and install-aware upgrade hints (`packages/cli/src/telemetry/telemetry-config.ts`, `packages/cli/src/commands/install.ts`, `packages/cli/src/telemetry/release.ts`):**
   - In `setupTelemetry()`, check `ingestTarget(env) === null` and `QUEST_INGEST_URL` unset before prompting or printing host-metrics opt-in noise. If `ingestTarget(env)` throws (for example, malformed or mode-644 `ingest.json`, or `QUEST_INGEST_TOKEN` without `QUEST_INGEST_URL`), print the error to stderr, treat the host as configured, and continue so hook installation is never aborted.
   - When unconfigured and none of `--host-metrics`, `--no-host-metrics`, or `--reconfigure` was passed, return quietly without prompting or writing `config.json`.
   - During `quest setup install` and `quest setup status`, warn if `which("quest", process.env)` is undefined.
   - In `packages/cli/src/telemetry/release.ts`, tailor the stale-release notice using `installation()` from `packages/cli/src/sys/upgrade.ts`.

3. **Non-NixOS Claude sandbox paths & Linux hints (`packages/cli/src/review/claude-sandbox.ts`, `packages/cli/src/review/harnesses/claude.ts`):**
   - Add `"/opt/homebrew"` to `SYSTEM` in `claude-sandbox.ts` and filter `SYSTEM` through `present(...)` before emitting `Read(...)` rules.
   - In `startsSandbox()` (`packages/cli/src/review/harnesses/claude.ts`), when Claude reports sandbox unavailable on Linux, check `which("bwrap", env)` and `which("socat", env)` and append the missing package names to `ReviewerUnavailableError`.

4. **Verification:**
   - Add unit tests covering Codex-only `quest setup` (no `~/.claude/settings.json`), `~/.codex` without `codex` on `PATH` (installs hooks cleanly, `quest setup status` notes trust check skipped instead of failing), unchanged Antigravity discovery, quiet `setupTelemetry()` when unconfigured vs warning-and-continuing hook installation on malformed/mode-644 `ingest.json`, hook `PATH` warning, install-method upgrade notices, `/opt/homebrew` `present(...)` filtering, and Linux `bwrap`/`socat` hints.
   - Update `docs/agents.md` and `SETUP.md` (`scripts/docs.test.ts`), and run `just check` and `just test`.
