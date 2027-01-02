set shell := ["bash", "-euo", "pipefail", "-c"]

# List the available development commands.
default:
    @just --list

# Install the locked dependencies.
install:
    bun install --frozen-lockfile


# Run affected tests and their prerequisites, optionally filtered by tag.
# Run just check, just test, and just gate directly. They delegate to quest test,
# which checks the diff and cache before gating each task itself.
# Pass --all to ignore the diff or --base <ref> to change its base.
# Without Nix, the contributor's own tools run each test uncached.
[private]
[positional-arguments]
_test tier tag *args:
    #!/usr/bin/env bash
    set -euo pipefail
    tier=$1
    tag=$2
    shift 2
    args=("$@")
    if [[ ${1:-} && $1 != -* ]]; then
        args=(--base "$@")
    fi
    quest() { bun --no-env-file packages/cli/src/bin.ts "$@"; }
    # Anything a test or setup step runs as `quest`, such as a nested `quest gate`, must use this checkout.
    mkdir -p .tmp/shim
    # Written aside and renamed, so a run beside this one never executes a half-written shim.
    printf '#!/bin/sh\nexec bun --no-env-file "%s/packages/cli/src/bin.ts" "$@"\n' "$PWD" >.tmp/shim/quest.$$
    chmod +x .tmp/shim/quest.$$
    mv -f .tmp/shim/quest.$$ .tmp/shim/quest
    export PATH=$PWD/.tmp/shim:$PATH
    # Nix runs no gate test on Windows, so the native suite's nightly tests stand in for them.
    if [[ $tier == gate && ${OS:-} == Windows_NT ]]; then tier=nightly; fi
    args=(--tier "$tier" ${args[@]+"${args[@]}"})
    if [[ -n $tag ]]; then args+=(--tag "$tag"); fi
    if ! command -v nix >/dev/null && [[ -z "${QUEST_DEV_SHELL:-}" ]]; then
        export QUEST_DEV_SHELL=$PWD
        # Only the package-* tasks need the Nix evaluator. Leave setup steps to their dependents.
        picked=$(quest test --json "${args[@]}")
        names=$(jq -r '.include[] | select(.tier != null and (.task | startswith("package-") | not)) | .task' <<<"$picked")
        if [[ -z $names ]]; then echo "quest: no affected tests without Nix"; exit 0; fi
        while IFS= read -r task; do
            # On Windows, jq ends its lines with CRLF, and jq 1.6 has no --binary to stop it. Stripped on its own line,
            # since Bash takes the quotes of $'\r' literally in "${task%$'\r'}" within args+=(...).
            task=${task%$'\r'}
            args+=(--only "$task")
        done <<<"$names"
        # Host tools stand in for Nix's here, so no pass counts. On Windows, mise pins them.
        if [[ ${OS:-} != Windows_NT ]]; then args+=(--no-cache); fi
    fi
    quest test "${args[@]}"

# Check and test everything the change affects, as the merge queue does: `just gate --base <sha>`.
[positional-arguments]
gate *args:
    @just _test gate '' "$@"

# Stable candidates run the full release suite.
[positional-arguments]
release-gate *args:
    @just _test release-gate '' "$@"

# Alias for the merge gate.
alias ci := gate

# Check code, repository tooling, and the quest tree.
[positional-arguments]
check *args:
    @just _test gate check "$@"

# Run tests, including the install scripts and the lifecycle of both builds.
[positional-arguments]
test *args:
    @just _test gate test "$@"

# Check the files named, or those changed since HEAD, in about a second: Biome, `tsc -b`, and the test named after each.
# For the inner loop only; run `just check` and `just test` before handing off.
[positional-arguments]
fast *paths:
    @bun --no-env-file scripts/fast.ts "$@"

# Check that `quest review` runs nothing a reviewed head plants, with the real
# Codex, Claude Code, and Antigravity CLIs, and that Antigravity obeys Quest's hook. Uses each CLI's login and spends its
# usage; run it after upgrading any of them. Arguments go to `bun test`, such as
# `-t codex`. Installs first, since it runs `bun test` directly, without the
# setup steps `just test` runs.
[positional-arguments]
review-sandbox *args: install
    QUEST_LIVE=1 bun run test "$@"

# Apply formatters and Biome's safe lint fixes.
fix:
    biome check --write .
    shfmt -w scripts/*/*.sh .github/actions/*/*.sh examples/*/*.sh
    nixfmt flake.nix nix/*.nix

# Build the bundled CLI into dist/quest.js.
build:
    bun run build

# Compile a standalone binary for this machine into dist/quest.
compile:
    bun run compile

# Run the local CLI, for example `just run ready`.
run *args:
    bun --no-env-file packages/cli/src/bin.ts {{args}}

# Refresh the served price catalog from models.dev, one model per line so a refresh diffs by model. A model the fetch
# drops keeps its last known rates, marked deprecated, and a fetch that looks broken fails unless
# packages/server/assets/prices/accepted.json names the change. The new files replace the old only once token-max accepts
# the catalog.
prices:
    #!/usr/bin/env bash
    set -euo pipefail
    mkdir -p .tmp
    stage="$(mktemp -d "$PWD/.tmp/prices.XXXXXX")"
    trap 'rm -rf "$stage"' EXIT
    curl --fail --silent --show-error --proto =https --max-redirs 0 -o "$stage/api.json" https://models.dev/api.json
    date -u +%Y-%m-%dT%H:%M:%S.000Z >"$stage/fetched"
    just prices-merge packages/server/assets/prices "$stage/api.json" "$stage"
    # Pricing an empty profile still loads and validates the whole catalog.
    mkdir "$stage/home"
    HOME="$stage/home" token-max sessions --claude-dir "$stage/home" --prices-file "$stage/models.json" >/dev/null
    for file in models.json retired.json fetched; do mv "$stage/$file" "packages/server/assets/prices/$file"; done

# Merge a models.dev fetch into the catalog in dir, writing the new models.json and retired.json to out.
[private]
prices-merge dir api out:
    #!/usr/bin/env bash
    set -euo pipefail
    for file in models retired; do
        jq -n -r --slurpfile api "{{api}}" --slurpfile snapshot "{{dir}}/models.json" \
            --slurpfile retired "{{dir}}/retired.json" --slurpfile accepted "{{dir}}/accepted.json" \
            --rawfile fetched "{{dir}}/fetched" --arg out "$file" -f packages/server/assets/prices/refresh.jq >"{{out}}/$file.json"
    done
