# [S] Add default-off host metrics and transcript opt-in to quest setup

## Goal

Persist per-origin host-metrics consent (`hostMetrics`, defaulting to `false`) in `$XDG_CONFIG_HOME/quest/config.json` (mode `0600`), keep per-origin transcript consent in `$XDG_CONFIG_HOME/quest/login.json` (no duplicate store or migration), prompt for both in `quest setup` (naming the target Kixel Quest origin) on first interactive TTY run or `--reconfigure` with `[y/N]` default no and explicit `--host-metrics`/`--no-host-metrics` and `--transcripts`/`--no-transcripts` flags, leave unanswered preferences unset on non-TTY runs so the first TTY run still prompts, and unify `quest login` (including explicit `--transcripts`/`--no-transcripts` overrides) and `sendTranscripts` with that single per-origin store.

## Plan

Decided 2026-11-29 in the [host metrics epic](/quest/m0/host-metrics/README.md): ✅ two default-off, per-origin opt-ins in `quest setup` (`hostMetrics` + `transcripts`), prompted on first TTY run with explicit flags and unified with `quest login` (rejected: three opt-ins gating session records separately; always prompting on every `quest setup` rerun).

Implementation guidance (agent's choices, revisit if needed):

- **Single source of truth per preference (scoped by origin URL `kixelUrl(env)`):**
  - `config.json` (`$XDG_CONFIG_HOME/quest/config.json`, mode `0600`, dir `0700`, atomic stage + rename) stores per-origin host telemetry settings: `{ "<origin>": { "hostMetrics": boolean, "cacheMetrics"?: { "mbx"?: string, "nix"?: string }, "cgroupGroups"?: Record<string, string[]> } }`. Absence of the file, origin, or `hostMetrics` key means undecided (treated as `false` at runtime); malformed JSON or wrong types fail loud.
  - `login.json` (`src/cli/tokens.ts`) remains the **sole** local store for per-origin transcript consent, updated directly in pre-production to allow `{ "token": string | null, "transcripts": boolean }` (a `null` token represents a transcript preference recorded by `quest setup` before `quest login`, and `tokenFor` treats `null` as not signed in). No duplicate `transcripts` field in `config.json` and no migration or seed shim.
  - Provide a single `telemetryConfig(url, env)` helper returning `{ hostMetrics: boolean, transcripts: boolean }` (both `false` when unset) for every collector, `quest run`, `quest gate`, `quest records sender`, and `sendTranscripts` to check for the target origin.
- **`quest setup` UX (`src/cli/main.ts`, `src/cli/hooks.ts`):**
  - Resolve `url = kixelUrl(env)`. Add `--host-metrics` / `--no-host-metrics`, `--transcripts` / `--no-transcripts`, and `--reconfigure`.
  - When a preference for `url` is unset (or `--reconfigure` is passed) and no matching flag was given:
    - On a TTY (`process.stdin.isTTY`), prompt `[y/N]` naming `url` explicitly:
      - Host metrics: upload this host's hardware specs, periodic CPU/RAM/PSI/disk/network-byte rollups, per-command CPU/RAM/IO and unwrapped program/task/recipe names, and cache hit/miss savings to `<url>`? (No file contents, secrets, or command arguments.) `[y/N]`
      - Transcripts: reuse `TRANSCRIPTS_QUESTION` from `src/cli/login.ts`, naming `<url>` as the destination.
    - Off a TTY (scripts, CI, agent runs), **leave unset preferences unset** (do not write `false`, so the first interactive TTY `quest setup` still prompts) and print a one-line notice that host metrics and transcript uploads stay off until opted in via interactive `quest setup` or flags.
  - Rerunning `quest setup` after an upgrade leaves already-recorded choices for `url` untouched, matching `--worktrees`.
  - Applying `--transcripts` / `--no-transcripts` on an already logged-in origin (`login.json[url].token !== null`):
    - `--no-transcripts` sets `login.json[url].transcripts = false` immediately (stopping `sendTranscripts` at once).
    - `--transcripts` when the active token currently has `transcripts: false`: do not flip `login.json[url].transcripts` to `true` locally without server confirmation; print a clear notice to run `quest login --transcripts` so the replacement token enables transcript storage on the server (until `server-views` adds an authenticated preference-sync endpoint).
  - Keep `README.md` and `SETUP.md` consistent with `--help` output.
- **Unify with `quest login` (`src/cli/login.ts`, `src/cli/main.ts`):**
  - Add explicit `--transcripts` and `--no-transcripts` flags to `quest login` so a user can explicitly override any saved choice for `url` when re-logging in (sending the flag's value to `/login/device` and saving it to `login.json[url]`).
  - Without either flag, when `login.json[url]` already holds a boolean `transcripts` choice for that exact origin, `quest login` reuses it for `/login/device` (printing the origin and saved choice) instead of asking a second time. For any other origin (such as a local Worker via `QUEST_KIXEL_URL`), `login.json[otherUrl]` has no entry, so `quest login` still prompts naming that origin.
  - `quest logout` removes the token entry for `url` as today.

Tests: first TTY `quest setup` prompts naming the origin with default `No` and writes `config.json` / `login.json` with mode `0600`; second `quest setup` does not re-prompt and preserves choices; non-TTY first run without flags writes neither preference so a subsequent TTY `quest setup` still prompts; explicit `--host-metrics`/`--no-host-metrics`, `--transcripts`/`--no-transcripts`, and `--reconfigure` work on and off TTY; opting in for `https://kixel.quest` never silently opts in for another `QUEST_KIXEL_URL` origin; `quest login` reuses a saved choice for the same origin, still prompts for a different origin, and honors `--transcripts`/`--no-transcripts` to override a saved choice; `--no-transcripts` stops `sendTranscripts` immediately, and `--transcripts` on an existing `transcripts: false` token tells the user to run `quest login --transcripts` without desyncing local state.
