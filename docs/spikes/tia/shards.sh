#!/usr/bin/env bash
# Run the three mutation shards side by side, each admitted by its own gate, for BUDGET minutes.
set -u
cd "$(dirname "$0")/.."
budget=${1:-45}
pids=()
for k in 0 1 2; do
    repo=../moq-mut; [[ $k != 0 ]] && repo=../moq-mut$k
    quest gate python3 scripts/mutate.py "$repo" index.json mutants.json metadata.json "mutants-out-s$k.jsonl" \
        --budget-min "$budget" --shard 71:3:$k > "shard-$k.log" 2>&1 &
    pids+=($!)
done
rc=0
for p in "${pids[@]}"; do wait "$p" || rc=$?; done
exit $rc
