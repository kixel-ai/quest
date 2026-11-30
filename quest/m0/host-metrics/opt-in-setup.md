# [S] Add default-off host metrics and transcript opt-in to quest setup

## Goal

Persist host-wide `hostMetrics` consent (defaulting to `false`) in `$XDG_CONFIG_HOME/quest/config.json` (mode `0600`), keep per-origin transcript consent in `$XDG_CONFIG_HOME/quest/login.json` (no duplicate store or migration), prompt for both in `quest setup` on first interactive TTY run or `--reconfigure` with `[y/N]` default no and explicit `--host-metrics`/`--no-host-metrics` and `--transcripts`/`--no-transcripts` flags, leave unanswered preferences unset on non-TTY runs so the first TTY run still prompts, clear pending host-metric logs and queues immediately on opt-out, and unify `quest login` (including explicit `--transcripts`/`--no-transcripts` overrides) and `sendTranscripts` with `login.json`.

## Plan

Decided 2026-11-29 in the [host metrics epic](/quest/m0/host-metrics/README.md): ✅ two default-off opt-ins in `quest setup`, with host-wide `hostMetrics` in `config.json` (local-Worker tests isolate via `XDG_CONFIG_HOME`/`XDG_STATE_HOME`), per-origin `transcripts` in `login.json` + the server token alone, prompted on first TTY run with explicit flags and unified with `quest login` (rejected: three opt-ins gating session records separately; always prompting on every `quest setup` rerun; per-origin `hostMetrics` scoping).

Implementation guidance (agent's choices, revisit if needed):

- **Single source of truth per preference:**
  - `config.json` (`$XDG_CONFIG_HOME/quest/config.json`, mode `0600`, dir `0700`, atomic stage + rename) stores host-wide telemetry settings: `{ "telemetry": { "hostMetrics"?: boolean, "cacheMetrics"?: { "mbx"?: string, "nix"?: string }, "cgroupGroups"?: Record<string, string[]> } }`. Absence of the file or `hostMetrics` key means undecided (treated as `false` at runtime); malformed JSON or wrong types fail loud.
  - `login.json` (`src/cli/tokens.ts`) remains the **sole** local store for per-origin transcript consent, updated directly in pre-production to allow `{ "<origin>": { "token": string | null, "transcripts": boolean } }` (a `null` token represents a transcript preference recorded by `quest setup` before `quest login`, and `tokenFor` treats `null` as not signed in). No duplicate `transcripts` field in `config.json` and no migration or seed shim.
  - Provide `telemetryConfig(url, env)` returning `{ hostMetrics: boolean, transcripts: boolean }` (host-wide `hostMetrics` from `config.json`, per-origin `transcripts` from `login.json[url]`, both `false` when unset) and `hostMetricsEnabled(env)` for collectors that only check `hostMetrics`.
- **`quest setup` UX (`src/cli/main.ts`, `src/cli/hooks.ts`):**
  - Resolve `url = kixelUrl(env)` for the transcript entry. Add `--host-metrics` / `--no-host-metrics`, `--transcripts` / `--no-transcripts`, and `--reconfigure`.
  - When a preference is unset (or `--reconfigure` is passed) and no matching flag was given:
    - On a TTY (`process.stdin.isTTY`), prompt `[y/N]`:
      - Host metrics: upload this host's hardware specs, periodic CPU/RAM/PSI/disk/network-byte rollups, per-command CPU/RAM/IO and unwrapped program/task/recipe names, and cache hit/miss savings to Kixel Quest? (No file contents, secrets, or command arguments.) `[y/N]`
      - Transcripts: reuse `TRANSCRIPTS_QUESTION` from `src/cli/login.ts`, explicitly naming `<url>` as the destination.
    - Off a TTY (scripts, CI, agent runs), **leave unset preferences unset** (do not write `false`, so the first interactive TTY `quest setup` still prompts) and print a one-line notice that host metrics and transcript uploads stay off until opted in via interactive `quest setup` or flags.
  - Rerunning `quest setup` after an upgrade leaves already-recorded choices untouched, matching `--worktrees`.
  - **Immediate opt-out cleanup:** whenever `quest setup` sets `hostMetrics` to `false` (via `--no-host-metrics` or answering `N` on `--reconfigure`), immediately delete `$XDG_STATE_HOME/quest/records/host-metrics`, `$XDG_STATE_HOME/quest/host-runs`, and `$XDG_STATE_HOME/quest/cache-savings` (using `rmSync(..., { recursive: true, force: true })`), even when the sender service is stopped, so re-enabling before expiry never uploads previously queued data.
  - Applying `--transcripts` / `--no-transcripts` on an already logged-in origin (`login.json[url].token !== null`):
    - `--no-transcripts` sets `login.json[url].transcripts = false` immediately (stopping `sendTranscripts` at once).
    - `--transcripts` when the active token currently has `transcripts: false`: do not flip `login.json[url].transcripts` to `true` locally without server confirmation; print a clear notice to run `quest login --transcripts` so the replacement token enables transcript storage on the server (until `server-views` adds an authenticated preference-sync endpoint).
  - Keep `README.md` and `SETUP.md` consistent with `--help` output.
- **Unify with `quest login` (`src/cli/login.ts`, `src/cli/main.ts`):**
  - Add explicit `--transcripts` and `--no-transcripts` flags to `quest login` so a user can explicitly override any saved choice for `url` when re-logging in (sending the flag's value to `/login/device` and saving it to `login.json[url]`).
  - Without either flag, when `login.json[url]` already holds a boolean `transcripts` choice for that exact origin, `quest login` reuses it for `/login/device` (printing the origin and saved choice) instead of asking a second time. For any other origin (such as a local Worker via `QUEST_KIXEL_URL`), `login.json[otherUrl]` has no entry, so `quest login` still prompts naming that origin.
  - `quest logout` removes the token entry for `url` as today.

Tests: first TTY `quest setup` prompts with default `No` (naming the origin for transcripts) and writes `config.json` / `login.json` with mode `0600`; second `quest setup` does not re-prompt and preserves choices; non-TTY first run without flags writes neither preference so a subsequent TTY `quest setup` still prompts; explicit `--host-metrics`/`--no-host-metrics`, `--transcripts`/`--no-transcripts`, and `--reconfigure` work on and off TTY; disabling `hostMetrics` immediately removes pending `records/host-metrics`, `host-runs`, and `cache-savings` directories even with no sender running; opting into transcripts for `https://kixel.quest` never silently opts in for another `QUEST_KIXEL_URL` origin; `quest login` reuses a saved choice for the same origin, still prompts for a different origin, and honors `--transcripts`/`--no-transcripts`; `--no-transcripts` stops `sendTranscripts` immediately, and `--transcripts` on an existing `transcripts: false` token tells the user to run `quest login --transcripts` without desyncing local state.
