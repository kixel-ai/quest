set shell := ["bash", "-euo", "pipefail", "-c"]

# List the available development commands.
default:
    @just --list

# Install the locked dependencies.
install:
    bun install --frozen-lockfile

# Run the gate tasks whose names match a regex and that the change affects: `--all` runs them whatever changed, and
# `--base <ref>` diffs against another base. Without Nix, the contributor's own tools run each task uncached.
[private]
_run pattern *args:
    #!/usr/bin/env bash
    set -euo pipefail
    quest() { bun run --silent quest "$@"; }
    extra=()
    if ! command -v nix >/dev/null && [[ -z "${QUEST_DEV_SHELL:-}" ]]; then
        export QUEST_DEV_SHELL=$PWD QUEST_NO_NIX=1
        extra=(--no-cache)
    fi
    only=()
    while read -r task; do only+=(--only "$task"); done < <(
        quest run --tier gate --query {{args}} | jq -r '.include[].task | select(test("{{pattern}}"))'
    )
    if ((${#only[@]} == 0)); then echo "quest: no {{pattern}} task is affected"; exit 0; fi
    quest run --tier gate "${only[@]}" "${extra[@]}" {{args}}

# Check code, repository tooling, and the quest tree.
check *args:
    @just _run '^(format|tsc|quest-check|actionlint|shellcheck)' {{args}}

# Run tests, including the install scripts and the lifecycle of both builds.
test *args:
    @just _run '^(test|shell-tests|lifecycle)' {{args}}

# Check that `quest review` and `quest advise` run nothing a reviewed head
# plants, with the real Codex and Claude Code CLIs, Grok Build's for
# `quest review`, and Antigravity's for `quest advise`. Uses each CLI's login
# and spends its usage; run it after upgrading any of them. Arguments go to
# `bun test`, such as `-t codex`.
review-sandbox *args:
    QUEST_LIVE=1 bun run test {{args}}

# Apply formatters without changing program behavior.
fix:
    bun run fix
    shfmt -w scripts/*.sh
    nixfmt flake.nix nix/*.nix

# Build the bundled CLI into dist/quest.js.
build:
    bun run build

# Compile a standalone binary for this machine into dist/quest.
compile:
    bun run compile

# Run the local CLI, for example `just run ready`.
run *args:
    bun run --silent quest {{args}}
