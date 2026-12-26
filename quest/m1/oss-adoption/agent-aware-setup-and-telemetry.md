# [S] Make quest setup agent-aware, quiet about Kixel telemetry when unconfigured, and hook-PATH safe

## Goal

Make `quest setup` and `quest setup status` work cleanly for external maintainers who use a single agent CLI (such as Codex-only or Claude-only), have no Kixel ingest server configured, or installed `quest` into `~/.local/bin` via `quest-installer.sh` — without changing configured Kixel or Antigravity host setups:

- Stop unconditionally creating `~/.claude/settings.json` for users who do not have Claude Code installed or configured.
- Handle a leftover `~/.codex` directory cleanly when `codex` is not on `PATH` (without breaking editor/app-only Codex users silently), and support explicit `--agent <claude|codex|agy>` targeting.
- Stop prompting outsiders interactively to upload host metrics to "Kixel Quest" (or printing host-metrics opt-in noise) when no ingest server is configured, without letting a malformed `ingest.json` prevent hook installation.
- Warn during `quest setup` / `quest setup status` if `quest` is not on `PATH`, and tailor stale-release notices to the actual install method.

Non-goals: changing hook contents or event contracts, changing `~/.gemini/config` or T3 Antigravity config discovery, removing `host-metrics` support on configured hosts, or modifying shell rc files automatically.

## Plan

1. **Agent-aware hook discovery and `--agent` filtering (`packages/cli/src/quest/hooks/settings.ts`, `packages/cli/src/commands/install.ts`, `packages/cli/src/quest/codex-hooks.ts`):**
   - In `targets(env)` (`packages/cli/src/quest/hooks/settings.ts`), include Claude Code when `which("claude", env) !== undefined || existsSync(dirname(settingsPath(env))) || Boolean(env.CLAUDE_CONFIG_DIR)` instead of unconditionally creating `~/.claude/settings.json` on Codex-only hosts.
   - Keep Antigravity discovery (`~/.gemini/config` and `t3AntigravityConfigs(env)`) unchanged so existing Antigravity and T3 profiles keep working identically.
   - For Codex, include it when `which("codex", env) !== undefined || existsSync(join(codexHome, "hooks.json"))`. When `existsSync(codexHome)` is true but neither condition holds (for example, an editor/app-only Codex user without `codex` on shell `PATH`, or a leftover `~/.codex`), print an explicit notice during `quest setup` (`skipped <codexHome>: codex is not on PATH; pass --agent codex to install hooks anyway`) rather than silently skipping it or causing `quest setup status` to fail with `lacks Quest's Codex hooks` / `codex is not on PATH`.
   - Add repeatable `--agent <claude|codex|agy>` on `quest setup install`, `status`, and `remove` so users can explicitly target one or more harnesses (including bootstrapping `~/.claude/settings.json` or editor-only `~/.codex/hooks.json`).
   - When zero targets are detected and no `--agent` was passed, print an actionable message naming the supported CLIs (`claude`, `codex`, `agy`) and `--agent`.

2. **Quiet host-metrics setup when unconfigured (`packages/cli/src/telemetry/telemetry-config.ts`, `packages/cli/src/commands/install.ts`):**
   - In `setupTelemetry()`, check whether ingest is unconfigured (`ingestTarget(env) === null` and `QUEST_INGEST_URL` unset) before prompting interactively (`Upload this host's gated command runs ... to Kixel Quest? [y/N]`) or printing `"host metrics stay off until opted in via interactive quest setup or its flags."`.
   - Catch any error thrown by `ingestTarget(env)` (such as malformed or mode-644 `ingest.json`), warn on stderr, and carry on as a configured host so a broken ingest file never stops `quest setup` from installing hooks.
   - When unconfigured and the caller passed none of `--host-metrics`, `--no-host-metrics`, or `--reconfigure`, return quietly without prompting or writing `config.json`.
   - If the caller explicitly passes `--host-metrics` while unconfigured, honor the flag and print a note that no ingest server is configured yet.
   - Keep existing prompt, `--reconfigure`, and purge behavior unchanged whenever ingest is configured.

3. **Hook `PATH` check and install-method-aware upgrade notice (`packages/cli/src/commands/install.ts`, `packages/cli/src/telemetry/release.ts`):**
   - During `quest setup install` and `quest setup status`, check `which("quest", process.env)` and warn when `quest` is not on `PATH` because Claude Code and Codex hooks invoke `quest hook` using the agent's non-login `PATH`.
   - In `packages/cli/src/telemetry/release.ts`, tailor the stale-release notice using `installation()` from `packages/cli/src/sys/upgrade.ts` so standalone, mise, and Nix installs each get the right upgrade instruction.

4. **Verification:**
   - Add unit tests in `packages/cli/test/` covering: Codex-only host running `quest setup` (no `~/.claude/settings.json` created), `~/.codex` without `codex` on `PATH` printing the `--agent codex` notice and not failing `quest setup status`, unchanged Antigravity discovery, `--agent` filtering, `setupTelemetry` quiet when unconfigured vs prompting when configured vs warning and still installing hooks on mode-644/malformed `ingest.json`, hook `PATH` warning, and install-method-specific stale-release notices.
   - Update `docs/agents.md` and `SETUP.md` (`scripts/docs.test.ts`).
   - Run `just check` and `just test`.
