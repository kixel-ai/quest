#!/usr/bin/env bash
# Measures what gate-tier fail-fast phases save on a run whose format check fails: `quest test --tier gate --all
# --no-cache` on a throwaway worktree of HEAD with one misformatted file, with and without `--no-phases`, each with and
# without `--fail-fast`, printing wall and CPU seconds (user + sys of every task the run waited on; Nix daemon builds,
# such as the package test's, are not this process tree's, so they are left out). Marks quest's own sub-5s checks
# `phase = "fast"` in the copy when quest.toml does not already. Run from the repository root inside its dev shell:
#
#   nix develop --command bash scripts/phase-bench.sh   # TRIALS=5 by default
set -euo pipefail

root=$(git rev-parse --show-toplevel)
work="$root/.tmp/phase-bench"
fast=(format tsc tsc-server tsc-core tsc-github tsc-cache quest-check quest-check-mise actionlint shellcheck)

cleanup() { git -C "$root" worktree remove --force "$work" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
git -C "$root" worktree add --quiet --detach "$work" HEAD
cd "$work"
bun install --frozen-lockfile >/dev/null

for name in "${fast[@]}"; do
    # The line after the table's header, unless the table already sets a phase.
    if ! awk -v t="[tests.$name]" '$0 == t { found = 1; next } /^\[/ { found = 0 } found && /^phase *=/ { hit = 1 } END { exit !hit }' quest.toml; then
        awk -v t="[tests.$name]" '{ print } $0 == t { print "phase = \"fast\"" }' quest.toml >quest.toml.new
        mv quest.toml.new quest.toml
    fi
done
# The broken format check: two spaces Prettier would collapse.
printf 'export const  misformatted = 1;\n' >packages/core/src/core/misformatted.ts

# Tasks that run `quest` get this worktree's, as the justfile's recipes arrange.
mkdir -p .tmp/shim
printf '#!/bin/sh\nexec bun --no-env-file "%s/packages/cli/src/bin.ts" "$@"\n' "$work" >.tmp/shim/quest
chmod +x .tmp/shim/quest
export PATH="$work/.tmp/shim:$PATH"

# Alternating trials, each mode once per round, so a drift in the host's load reaches every mode alike.
trials=${TRIALS:-5}
modes=("phases" "--no-phases" "phases --fail-fast" "--no-phases --fail-fast")
# Kept past the worktree, so each run's per-task times explain its numbers.
logs="$root/.tmp/phase-bench-logs"
rm -rf "$logs"
mkdir -p "$logs"
results="$logs/results.tsv"
TIMEFORMAT='%R %U %S'
for ((trial = 1; trial <= trials; trial++)); do
    for mode in "${modes[@]}"; do
        flags=()
        [[ $mode == --no-phases* ]] && flags+=(--no-phases)
        [[ $mode == *--fail-fast ]] && flags+=(--fail-fast)
        status=0
        { time quest test --tier gate --all --no-cache ${flags[@]+"${flags[@]}"} >/dev/null 2>"$logs/$trial $mode.log" || status=$?; } 2>"$work/.tmp/time"
        read -r wall user sys <"$work/.tmp/time"
        # The misformatted file's format check must fail every run, and no other task: anything else measured another run.
        failed=$(grep -E '^quest: [^ ]+ failed' "$logs/$trial $mode.log" | cut -d' ' -f2 | sort -u | tr '\n' ' ')
        if ((status == 0)) || [[ $failed != "format " ]]; then
            echo "expected only format to fail in mode $mode, not: ${failed:-nothing}; see $logs/$trial $mode.log" >&2
            exit 1
        fi
        printf '%s\t%s\t%s\n' "$mode" "$wall" "$(awk -v u="$user" -v s="$sys" 'BEGIN { print u + s }')" | tee -a "$results" >&2
    done
done
printf '%-26s %18s %18s\n' mode "wall s med [min-max]" "cpu s med [min-max]"
for mode in "${modes[@]}"; do
    stats() { awk -F'\t' -v m="$mode" -v c="$1" '$1 == m { print $c }' "$results" | sort -n | awk '{ v[NR] = $1 } END { printf "%.1f [%.1f-%.1f]", v[int((NR + 1) / 2)], v[1], v[NR] }'; }
    printf '%-26s %18s %18s\n' "$mode" "$(stats 2)" "$(stats 3)"
done
