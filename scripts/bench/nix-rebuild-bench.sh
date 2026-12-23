#!/usr/bin/env bash
# Measure what a commit costs the flake's Nix builds, alternating two refs. Run it inside `nix develop`, through
# `quest gate`:
#
#   scripts/bench/nix-rebuild-bench.sh <before-ref> <after-ref> [runs]
#
# In a throwaway clone of each ref under .tmp/, builds the CLI and the server (and, on Linux, the server's ClickHouse
# check), then for each of `runs` trials (default 5) and each ref in turn commits one edit per scenario and rebuilds:
#
#   docs   README.md, which no package reads but which changes the commit the CLI reports
#   asset  a skill's prose, packages/cli/assets/skills/start.md, which the CLI bundles and the server never loads
#   cli    packages/cli/src/main.ts, which the server never imports
#
# Each trial prints the derivations the rebuild ran, their build's wall time (without the flake's evaluation), and the
# builder CPU (user + system) they spent; a summary gives each scenario's median and range per ref. The daemon runs
# builders, so no client can read their CPU: each derivation is instead replayed from its own environment into a
# scratch output, outside the daemon, which is how a build without a sandbox (macOS's default) runs. On Linux that replay runs the server check
# against the host's loopback ports 18123 and 18080.
set -euo pipefail
# A `.` decimal point in $EPOCHREALTIME and printf, whatever the caller's locale.
export LC_ALL=C

root=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
refs=("$(git -C "$root" rev-parse "$1")" "$(git -C "$root" rev-parse "$2")")
runs=${3:-5}
work=$root/.tmp/nix-rebuild-bench
# Builds copy read-only files from the store, so removal makes them writable first.
remove() { if [[ -e $1 ]]; then chmod -R u+w "$1" && rm -rf "$1"; fi; }
remove "$work"
mkdir -p "$work"
trap 'remove "$work"' EXIT

nix=(nix --extra-experimental-features 'nix-command flakes' --accept-flake-config)
system=$("${nix[@]}" eval --raw --impure --expr builtins.currentSystem)
scenarios=(docs asset cli)

# Builds the installables, printing the log's tail if the build fails.
build() {
    if ! "${nix[@]}" build --no-link "$@" >"$work/build.log" 2>&1; then
        tail -n 40 "$work/build.log" >&2
        echo "building $* failed" >&2
        return 1
    fi
}

# Prints the sum of two decimals.
add() { awk -v a="$1" -v b="$2" 'BEGIN { printf "%.3f", a + b }'; }

# Runs a derivation's builder with its own environment and its outputs redirected to a scratch directory, and prints
# the builder's user + system CPU seconds.
replay() {
    local drv=$1 dir builder
    dir=$(mktemp -d "$work/replay.XXXXXX")
    mkdir "$dir/build"
    "${nix[@]}" derivation show "$drv^*" >"$dir/drv.json"
    local -a vars args
    mapfile -d '' vars < <(jq -j 'to_entries[0].value | .outputs as $outputs
        | .env | to_entries[] | select(.key | in($outputs) | not) | "\(.key)=\(.value)\u0000"' "$dir/drv.json")
    mapfile -d '' args < <(jq -j 'to_entries[0].value.args[] | "\(.)\u0000"' "$dir/drv.json")
    while read -r output; do
        vars+=("$output=$dir/out-$output")
    done < <(jq -r 'to_entries[0].value.outputs | keys[]' "$dir/drv.json")
    builder=$(jq -r 'to_entries[0].value.builder' "$dir/drv.json")
    if ! (
        cd "$dir/build"
        TIMEFORMAT='%U %S'
        time env -i "${vars[@]}" NIX_BUILD_TOP="$dir/build" TMPDIR="$dir/build" TEMPDIR="$dir/build" \
            TMP="$dir/build" TEMP="$dir/build" HOME=/homeless-shelter NIX_STORE=/nix/store NIX_BUILD_CORES=1 \
            PWD="$dir/build" "$builder" "${args[@]}" >"$dir/log" 2>&1
    ) 2>"$dir/time"; then
        tail -n 40 "$dir/log" >&2
        echo "replaying $drv failed" >&2
        return 1
    fi
    awk '{ printf "%.2f", $1 + $2 }' "$dir/time"
    remove "$dir"
}

targets() {
    local repo=$1
    echo "$repo#packages.$system.quest"
    echo "$repo#packages.$system.server"
    if [[ $system == *-linux ]]; then echo "$repo#checks.$system.server"; fi
}

# Commits scenario $2's edit in clone $1, rebuilds, and appends "<wall> <cpu>" to its results file.
trial() {
    local side=$1 scenario=$2 repo=$work/$1 file
    case $scenario in
        docs) file=README.md ;;
        asset) file=packages/cli/assets/skills/start.md ;;
        cli) file=packages/cli/src/main.ts ;;
    esac
    echo "// bench $EPOCHREALTIME" >>"$repo/$file"
    git -C "$repo" -c user.name=bench -c user.email=bench@localhost commit -q -am "bench: $scenario"
    local -a targets drvs
    mapfile -t targets < <(targets "$repo")
    mapfile -t drvs < <("${nix[@]}" build --dry-run --no-link "${targets[@]}" 2>&1 |
        awk '/will be built:/ { on = 1; next } /will be fetched/ { on = 0 } on && $1 ~ /\.drv$/ { print $1 }')
    local start wall=0 total=0 cpu lines=""
    # Only the derivations, so the flake's evaluation, which copies the clone to the store, stays out of the time.
    if ((${#drvs[@]})); then
        start=$EPOCHREALTIME
        build "${drvs[@]/%/^*}"
        wall=$(add "$EPOCHREALTIME" "-$start")
    fi
    for drv in "${drvs[@]}"; do
        cpu=$(replay "$drv")
        total=$(add "$total" "$cpu")
        lines+=$(printf '\n    %6.2fs CPU  %s' "$cpu" "${drv#/nix/store/*-}")
    done
    printf '  %-6s %-5s %d derivations, wall %.2fs, CPU %.2fs%s\n' "$side" "$scenario" "${#drvs[@]}" "$wall" "$total" "$lines"
    echo "$wall $total" >>"$work/$side-$scenario"
}

# Prints the median and range of column $2 of file $1.
spread() {
    sort -n -k "$2" "$1" | awk -v k="$2" '{ v[NR] = $k } END {
        m = NR % 2 ? v[(NR + 1) / 2] : (v[NR / 2] + v[NR / 2 + 1]) / 2
        printf "%.2fs (%.2f-%.2f)", m, v[1], v[NR] }'
}

sides=(before after)
for i in 0 1; do
    git clone -q --shared --no-checkout "$root" "$work/${sides[i]}"
    git -C "$work/${sides[i]}" checkout -q --detach "${refs[i]}"
    mapfile -t warm < <(targets "$work/${sides[i]}")
    build "${warm[@]}"
    echo "${sides[i]}: ${refs[i]}"
done
echo "system: $system, runs: $runs"

for ((run = 1; run <= runs; run++)); do
    echo "trial $run"
    for scenario in "${scenarios[@]}"; do
        # Alternating which side goes first, so drift on the host weighs on both alike.
        if ((run % 2)); then order=(before after); else order=(after before); fi
        for side in "${order[@]}"; do trial "$side" "$scenario"; done
    done
done

echo "summary: median (range) over $runs trials"
for scenario in "${scenarios[@]}"; do
    for side in "${sides[@]}"; do
        printf '  %-5s %-6s wall %s, CPU %s\n' "$scenario" "$side" \
            "$(spread "$work/$side-$scenario" 1)" "$(spread "$work/$side-$scenario" 2)"
    done
done
