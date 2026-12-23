#!/usr/bin/env bash
# Measure per-scope CPU fair sharing for `quest gate` scopes (see `measuredRun` in packages/cli/src/sys/supervise.ts).
# Run inside `nix develop` on Linux with a systemd user manager:
#
#   scripts/bench/gate-cpu-fair-bench.sh [cpu] [threads] [seconds]
#
# Pins a many-threaded build stand-in (<threads> busy shells, default 8) and a few-threaded latency-sensitive
# stand-in (one thread working 2 ms of every 10 ms) to one core (<cpu>, default the last), each in its own scope
# in a fresh child slice of background.slice, as gate scopes inside a CI stage run, for <seconds> (default 10):
#
#   before  scopes without CPUWeight, as gate scopes launched before; the slice's subtree has no `cpu` controller,
#           so the kernel shares the core per thread.
#   after   scopes with CPUWeight=100, as gate scopes launch now; systemd enables `cpu` in the slice.
#
# Prints, per mode, the slice's subtree controllers and each scope's cpu.weight, each scope's share of the core
# (from cpu.stat usage_usec), their total (the core's throughput), and the latency-sensitive loop's p50/p99/max
# period overrun. Only the one core is loaded; other work on it counts too, so pick an idle one.
set -euo pipefail

cpu=${1:-$(($(nproc) - 1))}
threads=${2:-8}
seconds=${3:-10}
manager=/sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service
work=$(mktemp -d "${TMPDIR:-/tmp}/quest-cpu-fair.XXXXXX")
units=()
cleanup() {
    for unit in ${units[@]+"${units[@]}"}; do systemctl --user stop "$unit" 2>/dev/null || true; done
    rm -rf "$work"
}
trap cleanup EXIT

grep -qw cpu "$manager/cgroup.controllers" || {
    echo "the user manager does not hold the cpu controller; gate scopes fall back to per-thread sharing" >&2
    exit 1
}
echo "background.slice CPUWeight=$(systemctl --user show background.slice -p CPUWeight --value) (unchanged by the gate)"

cat >"$work/latency.js" <<'EOF'
// Work 2 ms of every 10 ms period, then print each period's overrun in ms.
const end = Date.now() + Number(process.argv[2]) * 1000;
const overruns = [];
let next = performance.now();
while (Date.now() < end) {
	const start = performance.now();
	while (performance.now() - start < 2);
	next += 10;
	const late = performance.now() - next;
	overruns.push(Math.max(0, late));
	const wait = next - performance.now();
	if (wait > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
	else next = performance.now();
}
overruns.sort((a, b) => a - b);
const at = (q) => overruns[Math.min(overruns.length - 1, Math.floor(q * overruns.length))].toFixed(1);
console.log(`periods=${overruns.length} overrun_ms p50=${at(0.5)} p99=${at(0.99)} max=${at(1)}`);
EOF

usage() { awk '/^usage_usec/ {print $2}' "$1/cpu.stat"; }

measure() {
    local mode=$1 id slice build latency weight=()
    id=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')
    slice=background-questfair$id.slice
    [[ $mode == after ]] && weight=(--property=CPUWeight=100)
    build=quest-fair-build-$id.scope
    latency=quest-fair-latency-$id.scope
    units+=("$build" "$latency" "$slice")
    systemd-run --user --scope --quiet --collect --slice="$slice" --unit="$build" "${weight[@]}" -- \
        taskset -c "$cpu" sh -c "for i in \$(seq $threads); do (while :; do :; done) & done; wait" &
    local builder=$!
    sleep 1
    local group=$manager/background.slice/$slice
    local b0 l0
    systemd-run --user --scope --quiet --collect --slice="$slice" --unit="$latency" "${weight[@]}" -- \
        taskset -c "$cpu" bun "$work/latency.js" "$seconds" >"$work/$mode.latency" &
    local runner=$!
    until [[ -e $group/$latency/cpu.stat ]]; do sleep 0.05; done
    b0=$(usage "$group/$build")
    l0=$(usage "$group/$latency")
    local start=$EPOCHREALTIME
    echo "$mode: $slice subtree_control=[$(cat "$group/cgroup.subtree_control")]" \
        "cpu.weight build=$(cat "$group/$build/cpu.weight" 2>/dev/null || echo none)" \
        "latency=$(cat "$group/$latency/cpu.weight" 2>/dev/null || echo none)"
    sleep $((seconds - 1))
    local b1 l1 elapsed
    b1=$(usage "$group/$build")
    l1=$(usage "$group/$latency")
    elapsed=$(awk -v a="$start" -v b="$EPOCHREALTIME" 'BEGIN {print (b - a) * 1000000}')
    wait "$runner"
    systemctl --user stop "$build"
    wait "$builder" || true
    awk -v m="$mode" -v b=$((b1 - b0)) -v l=$((l1 - l0)) -v e="$elapsed" \
        'BEGIN {printf "%s: core share build=%.3f latency=%.3f (wants 0.200) total=%.3f\n", m, b / e, l / e, (b + l) / e}'
    echo "$mode: $(cat "$work/$mode.latency")"
}

measure before
measure after
