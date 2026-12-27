#!/usr/bin/env bash
# Measure `quest test`'s own overhead on a warm task cache. Run inside `nix develop`.
#
#   scripts/bench/test-bench.sh same|fresh [runs] [quest test arguments]
#
# Runs `quest test --tier gate --all` (or the given arguments) with this checkout's CLI once to warm the task cache,
# then `runs` more times (default 5), printing each run's wall time and the CPU (user + system) of its whole process
# tree, then their medians. Every task the cache holds replays, so what remains is the engine's own work plus the
# tasks that never cache (`cache = false`).
#
#   same   Every run tests this checkout, inside its dev shell, as `quest run test` runs there.
#   fresh  Every run tests a new detached worktree of HEAD, as an agent's worktree or `quest land watch`'s fix
#          checkout is, outside its dev shell, which no run captured before.
#
# Compare two builds by running this script from a checkout of each, alternating. Set BENCH_TARGET to another
# repository's checkout, such as a downstream's, to test it with this checkout's CLI instead; for `same`, run inside that
# checkout's dev shell.
set -euo pipefail

root=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
target=$(git -C "${BENCH_TARGET:-$root}" rev-parse --show-toplevel)
cd "$root"
mode=${1:-}
[[ $mode == same || $mode == fresh ]] || {
    echo "usage: $0 same|fresh [runs] [quest test arguments]" >&2
    exit 2
}
runs=${2:-5}
shift $(($# < 2 ? $# : 2))
args=("$@")
if ((${#args[@]} == 0)); then args=(--tier gate --all); fi

work=$(mktemp -d "${TMPDIR:-/tmp}/quest-test-bench.XXXXXX")
cleanup() {
    for tree in "$work"/tree.*; do
        [[ ! -d $tree ]] || git -C "$target" worktree remove --force "$tree"
    done
    rm -rf "$work"
}
trap cleanup EXIT

# Nested gates and tasks run this checkout's quest from where `quest run test` puts it, so every run's PATH is the same.
mkdir -p "$root/.tmp/shim"
printf '#!/bin/sh\nexec bun --no-env-file "%s/packages/cli/src/bin.ts" "$@"\n' "$root" >"$root/.tmp/shim/quest.$$"
chmod +x "$root/.tmp/shim/quest.$$"
mv -f "$root/.tmp/shim/quest.$$" "$root/.tmp/shim/quest"
export PATH=$root/.tmp/shim:$PATH
log=$work/log

tree=$target
if [[ $mode == same ]]; then export QUEST_DEV_SHELL=$target; else unset QUEST_DEV_SHELL; fi
prepare() {
    [[ $mode == fresh ]] || return 0
    tree=$work/tree.$1
    git -C "$target" worktree add --quiet --detach "$tree" HEAD
    (cd "$tree" && bun install --frozen-lockfile >/dev/null)
}
run() { bun --no-env-file "$root/packages/cli/src/bin.ts" --root "$tree" test "${args[@]}" >/dev/null 2>"$log"; }
failed() {
    grep -E "^quest: .* (failed|cancelled)" "$log" >&2 || tail -40 "$log" >&2
    exit 1
}

prepare 0
run || failed
walls=()
cpus=()
TIMEFORMAT='%R %U %S'
for ((i = 1; i <= runs; i++)); do
    prepare "$i"
    measured=$({ time run; } 2>&1) || failed
    read -r wall user sys <<<"$measured"
    cpu=$(awk -v u="$user" -v s="$sys" 'BEGIN { printf "%.2f", u + s }')
    echo "run $i: wall ${wall}s cpu ${cpu}s"
    walls+=("$wall")
    cpus+=("$cpu")
done
median() { printf '%s\n' "$@" | sort -n | awk '{ a[NR] = $1 } END { print (NR % 2 ? a[(NR + 1) / 2] : (a[NR / 2] + a[NR / 2 + 1]) / 2) }'; }
range() { printf '%s\n' "$@" | sort -n | sed -n '1p;$p' | paste -sd- -; }
echo "median: wall $(median "${walls[@]}")s ($(range "${walls[@]}")) cpu $(median "${cpus[@]}")s ($(range "${cpus[@]}"))"
grep -E '^quest: [0-9]+ passed' "$log" || true
