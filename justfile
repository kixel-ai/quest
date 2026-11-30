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
    # `quest run` gates each task through the `quest` on PATH, which must be this checkout's, not the dev shell's pinned one.
    mkdir -p .tmp/shim
    # Written aside and renamed, so a run beside this one never executes a half-written shim.
    printf '#!/bin/sh\nexec bun "%s/src/cli/bin.ts" "$@"\n' "$PWD" >.tmp/shim/quest.$$
    chmod +x .tmp/shim/quest.$$
    mv -f .tmp/shim/quest.$$ .tmp/shim/quest
    export PATH=$PWD/.tmp/shim:$PATH
    extra=()
    if ! command -v nix >/dev/null && [[ -z "${QUEST_DEV_SHELL:-}" ]]; then
        export QUEST_DEV_SHELL=$PWD
        extra=(--no-cache)
    fi
    # Not piped, so a failed query fails the recipe instead of reading as no affected task.
    picked=$(quest run --tier gate --query {{args}})
    # Assigned first too, since a failed jq inside a process substitution would read as no task.
    names=$(jq -r '.include[].task | select(test("{{pattern}}"))' <<<"$picked")
    only=()
    while read -r task; do [[ -z $task ]] || only+=(--only "$task"); done <<<"$names"
    if ((${#only[@]} == 0)); then echo "quest: no {{pattern}} task is affected"; exit 0; fi
    quest run --tier gate "${only[@]}" ${extra[@]+"${extra[@]}"} {{args}}

# Check and test everything the change affects, as the merge queue does: `just gate --base <sha>`.
gate *args:
    @just _run '.' {{args}}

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
