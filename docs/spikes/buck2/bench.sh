#!/usr/bin/env bash
# Spike benchmark: runs the scenarios for one build system inside the caller's gate.
# Usage: quest gate bench.sh cargo|cargo-ws|buck2|buck2t <checkout from setup.sh> <results.tsv>
#   cargo     quest run: one cached `cargo nextest run -p <crate>` per crate (quest.toml), mbx
#   cargo-ws  one `cargo nextest run --workspace` (features unified like buck2's targets), mbx, no task cache
#   buck2     buck2 build //rs/... then buck2 test //rs/..., its daemon alive for the series
#   buck2t    buck2 test //rs/... plus the examples only, skipping the check and diag subtargets
# Each system starts from an empty mbx cache with no remote, an empty quest task cache, and no buck-out.
# Wall time from the clock, CPU from this gate's cgroup (it holds the buck2 daemon and every rustc).
# Needs Linux with cgroup v2 and a quest gate in a systemd scope.
set -euo pipefail
# The dev shell sets variables such as $out, so it loads before the script names its own.
# shellcheck disable=SC1090
source "$(realpath "$2").env.sh"
sys=$1 repo=$(realpath "$2") results=$(realpath -m "$3")
quest_cli=("${QUEST:-quest}")
cg=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
cpu() { awk '/^usage_usec/{print $2}' "$cg/cpu.stat"; }
now() { date +%s.%N; }
j=$(($(nproc) - 6)) # mbx's scheduler.reserve_cpus = 6; give buck2 the same budget

state=$repo.state-$sys
chmod -R u+w "$state" 2>/dev/null || true
rm -rf "$state"
mkdir -p "$state/xdg/quest"
ln -s "$HOME/.cache/nix" "$state/xdg/nix"
export MBX_CACHE_DIR=$state/mbx MBX_REMOTE_URL=
phase=""
run() {
    local name=$1
    case $sys in
        cargo) XDG_CACHE_HOME=$state/xdg "${quest_cli[@]}" --root "$repo" run --all --tier gate ;;
        cargo-ws) (cd "$repo" && cargo nextest run --locked --workspace --no-tests=pass -E 'not (package(kio-macros) and binary(ui))') ;;
        buck2t)
            # Lean: only what the tests and examples need, no check/diag subtargets.
            local examples
            mapfile -t examples < <(cd "$repo" && "$B2" targets //rs/... 2>/dev/null | grep -- '-example-')
            (cd "$repo" && "$B2" test -j "$j" //rs/... && "$B2" build -j "$j" "${examples[@]}" && "$B2" log what-ran --format tabulated >"$state/$name.whatran")
            ;;
        buck2)
            local t0 c0
            t0=$(now)
            c0=$(cpu)
            (cd "$repo" && "$B2" build -j "$j" //rs/... && "$B2" log what-ran --format tabulated >"$state/$name.whatran")
            phase="build=$(printf '%.1fs/%.1fcpu' "$(echo "$(now) - $t0" | bc)" "$(echo "($(cpu) - $c0)/1000000" | bc -l)")"
            (cd "$repo" && "$B2" test -j "$j" //rs/...)
            ;;
    esac
}
step() {
    local name=$1 log=$state/$1.log t0 c0 t1 c1 rc=0 extra=""
    phase=""
    t0=$(now)
    c0=$(cpu)
    run "$name" >"$log" 2>&1 || rc=$?
    t1=$(now)
    c1=$(cpu)
    case $sys in
        buck2t) extra="actions=$({ grep -h 'Commands: ' "$log" || echo 'Commands: 0'; } | sed 's/.*Commands: //; s/ (.*//' | paste -sd+ | bc)" ;;
        buck2) extra="$phase actions=$({ grep -h 'Commands: ' "$log" || echo 'Commands: 0'; } | sed 's/.*Commands: //; s/ (.*//' | paste -sd+ | bc)" ;;
        cargo) extra="ran=$(grep -c '^quest: ran ' "$log" || true) cached=$(grep -c '^quest: cached' "$log" || true)" ;;
        cargo-ws) extra="$(grep -h 'Summary' "$log" | head -1 | sed 's/.*Summary //')" ;;
    esac
    printf '%s\t%s\t%.1f\t%.1f\t%s\t%s\n' "$sys" "$name" "$(echo "$t1 - $t0" | bc)" "$(echo "($c1 - $c0)/1000000" | bc -l)" "$rc" "$extra" | tee -a "$results"
}
edit() {
    local f=$1 from=$2 to=$3
    grep -qF -- "$from" "$repo/$f" || {
        echo "edit anchor missing in $f"
        exit 1
    }
    python3 -c 'import sys; p,a,b=sys.argv[1:]; s=open(p).read(); open(p,"w").write(s.replace(a,b,1))' "$repo/$f" "$from" "$to"
}
# A: body of the Drop impl nested in generic `Polling::run<R>`; B: body of private non-generic `Polling::hold`.
private_a() { edit rs/kio/src/task.rs $'\t\t\t\tlet mut mine = Vec::new();' $'\t\t\t\tlet mut mine = Vec::with_capacity(4);'; }
private_b() { edit rs/kio/src/task.rs 'if !polling.open.borrow().contains(&identity) {' 'if !polling.open.borrow().iter().any(|open| *open == identity) {'; }
public_edit() { echo 'pub fn spike_public_api() -> u32 { 1 }' >>"$repo/rs/kio/src/lib.rs"; }
revert() { git -C "$repo" checkout -q -- rs/kio/src; }

trap 'if [[ $sys == buck2* ]]; then (cd "$repo" && "$B2" kill >/dev/null 2>&1); fi; revert' EXIT
revert
if [[ $sys == buck2* ]]; then (
    cd "$repo" && "$B2" kill >/dev/null 2>&1
    rm -rf buck-out
); fi

step 1-cold
step 2-noop
if [[ $sys == buck2* ]]; then
    (cd "$repo" && "$B2" kill >/dev/null 2>&1)
    step 2b-noop-after-daemon-restart
fi
private_a
step 3a-private-edit-nested
revert
step 3a-revert
private_b
step 3b-private-edit-plain
revert
step 3b-revert
public_edit
step 4-public-edit
revert
step 4-revert
