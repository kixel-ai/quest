# [S] Add offline runnable sandbox demo and README terminal walkthrough

## Goal

Give external maintainers a zero-credential local script in `examples/export/` that exercises the full quest workflow in under a minute, plus a lightweight terminal SVG walkthrough in `README.md` showing the real `start` → `review` → `merge` → unblock loop.

Non-goals: adding a `quest demo` CLI subcommand, calling live model APIs in CI, or exceeding the 500 KiB binary-fixture ceiling.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan`): ✅ add an offline, CI-tested `examples/export/demo.sh` plus a reproducible scripted terminal SVG (`design/demo.svg`, under 500 KiB) embedded in `README.md` (rejected: text-only README walkthrough; adding a built-in `quest demo` CLI subcommand).

Implementation:

- **Offline runnable sandbox (`examples/export/demo.sh`)**:
  - POSIX/Bash script (`set -euo pipefail`, passing `shellcheck` and `shfmt`) taking optional `QUEST` (default `quest` on `PATH`) so it works both from a checkout (`QUEST="bun run --silent quest"`) and with an installed binary.
  - Creates a disposable bare local `origin` and working clone (cleaned up via `trap`, under the checkout's `.tmp/` when invoked inside a git checkout, else `mktemp -d`), copies `examples/export/quest/`, runs `quest init`, commits `main` to the local `origin`, and walks step by step with concise annotations:
    1. `quest check` and `quest unblocked` (`export.md` ready, `download.md` blocked).
    2. `quest unblocked quest/m0/download.md` (shows blocker and advice).
    3. `quest start quest/m0/export.md` (off-GitHub claim pushing branch and printing the isolated `.worktrees/` directory).
    4. Inside the worktree: adds an example file, runs `quest rm quest/m0/export.md` (auto-dropping the `## Required` link in `download.md`), validates with `quest check --base origin/main`, and merges into `main`.
    5. Demonstrates `quest resolve` cleanly auto-merging concurrent `## Required` edits on two branches.
    6. Runs `quest unblocked` on `main`, showing `quest/m0/download.md` newly unblocked.
  - Wire `examples/export/demo.sh` into `quest.toml` (`shellcheck` and a test in `scripts/` covered by `test-scripts` with `examples/export/` in `paths`) so it stays verified in CI.
- **README visual walkthrough (`design/demo.svg`, `scripts/`, `README.md`)**:
  - Add a reproducible script under `scripts/` to render `design/demo.svg` (< 500 KiB) illustrating the 45-second GitHub loop (`quest unblocked --unclaimed` → `quest start` → `quest review` round 1 finding + round 2 pass → `quest merge --land` → downstream quest unblocking).
  - Embed `design/demo.svg` in `README.md` (keeping `README.md` concise per `AGENTS.md`) alongside a one-line command to run `examples/export/demo.sh`.
