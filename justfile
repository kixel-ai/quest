set shell := ["bash", "-euo", "pipefail", "-c"]

# List the available development commands.
default:
    @just --list

# Install the locked dependencies.
install:
    bun install --frozen-lockfile

wrangler := "node ../../node_modules/wrangler/bin/wrangler.js"

# Run the gate tests, or on Windows the native suite's nightly ones, whose names match a regex and that the change
# affects, with the setup steps they run after: `--all` runs them whatever changed, and `--base <ref>` diffs against
# another base. Without Nix, the contributor's own tools run each test uncached.
[private]
[positional-arguments]
_test pattern *args:
    #!/usr/bin/env bash
    set -euo pipefail
    shift # The first positional argument is the test filter.
    args=("$@")
    if [[ ${1:-} && $1 != -* ]]; then
        args=(--base "$@")
    elif [[ -n ${GITHUB_BASE_REF:-} ]]; then
        use_ci_base=true
        for arg in "$@"; do
            case "$arg" in --all|--base|--base=*) use_ci_base=false ;; esac
        done
        if "$use_ci_base"; then args=(--base "origin/$GITHUB_BASE_REF" "$@"); fi
    fi
    # Script-mode Bun puts a Bun-backed node on PATH. The Worker requires Node for Wrangler and Vitest.
    quest() { bun --no-env-file packages/cli/src/bin.ts "$@"; }
    # Anything a test or setup step runs as `quest`, such as a nested `quest gate`, must be this checkout's, not the dev shell's pinned one.
    mkdir -p .tmp/shim
    # Written aside and renamed, so a run beside this one never executes a half-written shim.
    printf '#!/bin/sh\nexec bun --no-env-file "%s/packages/cli/src/bin.ts" "$@"\n' "$PWD" >.tmp/shim/quest.$$
    chmod +x .tmp/shim/quest.$$
    mv -f .tmp/shim/quest.$$ .tmp/shim/quest
    export PATH=$PWD/.tmp/shim:$PATH
    tier=gate
    # Nix runs no gate test on Windows, so the native suite's nightly tests stand in for them.
    if [[ ${OS:-} == Windows_NT ]]; then tier=nightly; fi
    extra=()
    if ! command -v nix >/dev/null && [[ -z "${QUEST_DEV_SHELL:-}" ]]; then
        export QUEST_DEV_SHELL=$PWD
        extra=(--no-cache)
    fi
    # Not piped, so a failed query fails the recipe instead of reading as no affected test.
    picked=$(quest test --tier "$tier" --query ${args[@]+"${args[@]}"})
    # Without Nix, skip the flake package build, which the merge queue's `nix flake check` still runs.
    skip='^$'
    if ((${#extra[@]})); then skip='^package$'; fi
    # The whole gate runs the tier as the diff picks it, since --only would take every unit of a workspace task.
    if [[ '{{pattern}}' == . && $skip == '^$' ]]; then
        quest test --tier "$tier" ${args[@]+"${args[@]}"}
        exit
    fi
    # Assigned first too, since a failed jq inside a process substitution would read as no test. Setup steps, which have
    # no tier, are left to the tests that run after them.
    names=$(jq -r --arg skip "$skip" '.include[] | select(.tier != null) | .task | select(test("{{pattern}}")) | select(test($skip) | not)' <<<"$picked")
    only=()
    while read -r task; do [[ -z $task ]] || only+=(--only "$task"); done <<<"$names"
    if ((${#only[@]} == 0)); then echo "quest: no {{pattern}} test is affected"; exit 0; fi
    quest test --tier "$tier" "${only[@]}" ${extra[@]+"${extra[@]}"} ${args[@]+"${args[@]}"}

# Check and test everything the change affects, as the merge queue does: `just gate --base <sha>`.
[positional-arguments]
gate *args:
    @just _test '.' "$@"

# Alias for the merge gate.
alias ci := gate

# Check code, repository tooling, the quest tree, and affected Worker suites.
[positional-arguments]
check *args:
    @just _test '^(format|tsc|quest-check|actionlint|shellcheck|web-|test-web-|windows-check)' "$@"

# Run tests, including the install scripts and the lifecycle of both builds.
[positional-arguments]
test *args:
    @just _test '^(test|shell-tests|lifecycle|windows-test)' "$@"

# Check that `quest review` and `quest advise` run nothing a reviewed head
# plants, with the real Codex and Claude Code CLIs, and Antigravity's for
# `quest advise`. Uses each CLI's login
# and spends its usage; run it after upgrading any of them. Arguments go to
# `bun test`, such as `-t codex`.
review-sandbox *args:
    QUEST_LIVE=1 bun run test {{args}}

# Apply formatters without changing program behavior.
fix:
    bun run fix
    just _web-fix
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
    bun --no-env-file packages/cli/src/bin.ts {{args}}

[working-directory: "packages/web"]
_web-fix:
    bun biome check --write .

# Serve the Worker against local D1.
[working-directory: "packages/web"]
dev *args:
    {{wrangler}} d1 migrations apply DB --local
    {{wrangler}} dev {{args}}

# Serve the Worker with seeded test data and a fake GitHub.
[working-directory: "packages/web"]
preview port="8799":
    bun scripts/preview.ts {{port}}

# Deploy from the repository root, where the script can verify the commit history.
deploy:
    bun packages/web/scripts/deploy.ts

# Replay the raw log into fresh views with an administrator's token in KIXEL_TOKEN.
rebuild origin="https://kixel.quest":
	@case {{quote(origin)}} in *@*) echo "an origin names no user" >&2; exit 1 ;; https://* | http://localhost:* | http://127.0.0.1:*) ;; *) echo "the token goes only over HTTPS, or to a local Worker" >&2; exit 1 ;; esac
	curl --fail-with-body --no-buffer --silent --show-error -X POST -H "Authorization: Bearer $KIXEL_TOKEN" {{quote(origin)}}/rebuild | awk '{ print; last = $1 } END { exit last != "rebuilt" }'
