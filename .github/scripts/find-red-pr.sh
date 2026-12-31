#!/usr/bin/env bash
set -euo pipefail

branch=${1-}
if [[ -z "$branch" ]]; then exit 0; fi
gh pr list --state all --limit 100 --head "$branch" --json number --jq '.[0].number // empty'
