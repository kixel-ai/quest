#!/usr/bin/env bash
# Report the current base tag, or pause a scheduled cut. Read it again just before publishing.
set -euo pipefail
if [[ $EVENT == schedule ]]; then
    gh api --paginate --slurp "repos/$GH_REPO/releases?per_page=100" >"$RUNNER_TEMP/releases.json"
fi
if ! latest=$(gh api "repos/$GH_REPO/releases/latest" --jq .tag_name 2>"$RUNNER_TEMP/latest"); then
    grep -q 'HTTP 404' "$RUNNER_TEMP/latest" || {
        cat "$RUNNER_TEMP/latest" >&2
        exit 1
    }
    latest=
fi
if [[ $EVENT == schedule ]]; then
    paused=$(bun --no-env-file scripts/release/release-plan.ts pause "$latest" <"$RUNNER_TEMP/releases.json")
    if [[ $paused == true ]]; then
        echo paused
        exit 0
    fi
fi
echo "$latest"
