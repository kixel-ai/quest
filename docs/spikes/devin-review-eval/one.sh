#!/usr/bin/env bash
# one.sh <pr> <head> <mergeBase> <size> <model> <effort>: replays one round-1 review in a throwaway clone.
# Needs eval.diff applied to packages/cli/src/review.ts; QUEST_SOURCE is a quest clone holding the historical commits.
set -euo pipefail
pr=$1 head=$2 base=$3 size=$4 model=$5 effort=$6
here=$(cd "$(dirname "$0")" && pwd)
repo=$(git -C "$here" rev-parse --show-toplevel)
slug=${model//\//_}
dir=$repo/.tmp/devin-eval/clones/$pr-$slug
out=$repo/.tmp/devin-eval/out
rm -rf "$dir"
git clone -q --shared --no-checkout "${QUEST_SOURCE:-$repo}" "$dir"
git -C "$dir" checkout -q --detach "$head"
git -C "$dir" update-ref refs/remotes/origin/main "$base"
mkdir -p "$out"
cd "$repo" && bun run "$here/run.ts" "$dir" "$model" "$effort" "$size" "eval-$pr" "$out/$pr-$slug.json" >"$out/$pr-$slug.log" 2>&1 || true
rm -rf "$dir"
