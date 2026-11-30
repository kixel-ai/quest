# [S] Add default-off host metrics and transcript opt-in to quest setup

## Goal

Persist user telemetry consent (`hostMetrics` and `transcripts`, both defaulting to `false`) in `$XDG_CONFIG_HOME/quest/config.json` (mode `0600`), prompt for both in `quest setup` on first interactive TTY run (or `--reconfigure`) with `[y/N]` default no and explicit `--host-metrics`/`--no-host-metrics` and `--transcripts`/`--no-transcripts` flags, preserve existing answers on upgrade reruns and non-TTY calls, and unify transcript consent with `quest login` and `sendTranscripts`.

## Plan

Decided 2026-11-29 in the [host metrics epic](/quest/m0/host-metrics/README.md): ✅ two default-off opt-ins in `quest setup` (`hostMetrics` + `transcripts`), prompted on first TTY run with explicit flags and unified with `quest login` (rejected: three opt-ins gating session records separately; always prompting on every `quest setup` rerun).

Implementation guidance (agent's choices, revisit if needed):

- **Config file (`src/cli/config.ts` or beside `src/cli/tokens.ts`):**
  - Store `{ "telemetry": { "hostMetrics": boolean, "transcripts": boolean } }` atomically (stage + rename, mode `0600`, dir `0700`) at `$XDG_CONFIG_HOME/quest/config.json` (fallback `~/.config/quest/config.json`).
  - Provide a single `telemetryConfig(env)` reader returning `{ hostMetrics: boolean, transcripts: boolean }` (defaulting missing file or unset keys to `false`, failing loud on malformed JSON or wrong types).
  - Preserve existing opt-ins from `login.json`: if `config.json` has no `transcripts` setting yet while `login.json` already has `transcripts: true` for the active Kixel Quest URL, seed `transcripts: true` (and `hostMetrics: false`) so an already-opted-in host is never silently flipped off.
- **`quest setup` UX (`src/cli/main.ts`, `src/cli/hooks.ts`):**
  - Add `--host-metrics` / `--no-host-metrics`, `--transcripts` / `--no-transcripts`, and `--reconfigure`.
  - When a choice is not yet recorded (or `--reconfigure` is passed) and no matching flag was given:
    - On a TTY (`process.stdin.isTTY`), ask each undecided `[y/N]` question clearly stating what leaves the host:
      - Host metrics: hardware specs, periodic CPU/RAM/PSI/disk/network-byte rollups, per-command CPU/RAM/IO and unwrapped program/task names, and cache hit/miss CPU savings; no file contents, secrets, or command arguments.
      - Transcripts: reuse `TRANSCRIPTS_QUESTION` from `src/cli/login.ts`.
    - Off a TTY (scripts, CI, agent runs), do not block: keep existing choices (or record `false` when unset) and print a one-line notice naming `quest setup --reconfigure` and the flags.
  - Rerunning `quest setup` after an upgrade keeps saved choices untouched, matching `--worktrees`.
  - `quest setup --remove` removes Quest's hooks/env as today without deleting `login.json`; optionally print the `config.json` path if telemetry is enabled.
- **Unify with `quest login` and `sendTranscripts` (`src/cli/login.ts`, `src/cli/transcripts.ts`):**
  - `quest login` reads `telemetryConfig(env).transcripts` when already decided in `config.json` instead of prompting a second time (still asking `[y/N]` and writing `config.json` if the user ran `quest login` before `quest setup`).
  - `sendTranscripts` requires both `login.transcripts` and `telemetryConfig(env).transcripts` to be `true`, so `quest setup --no-transcripts` stops uploads immediately without waiting for re-login.
  - If `quest setup --transcripts` flips local consent from `false` to `true` while an existing login token in `login.json` has `transcripts: false`, print a clear notice to run `quest login` so the server enables transcript storage (until `server-views` adds an authenticated preference-sync endpoint).
  - Keep `README.md` and `SETUP.md` consistent with `--help` output.

Tests: first TTY `quest setup` prompts for both with default `No` and writes `config.json` with mode `0600`; second `quest setup` does not re-prompt and preserves choices; `--host-metrics`, `--no-host-metrics`, `--transcripts`, `--no-transcripts`, and `--reconfigure` work both on and off TTY; non-TTY first run never blocks and defaults to `false`; existing `login.json` `transcripts: true` is preserved; `quest login` skips re-asking when `config.json` already decided `transcripts`; `quest setup --no-transcripts` stops `sendTranscripts` immediately.
