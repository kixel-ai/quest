#!/usr/bin/env bash
# Plan a Release run from git alone, so each of its decisions is testable offline.
#
#   release-plan.sh ships
#       Read paths on stdin; exit 0 when they could change what a release ships.
#   release-plan.sh next <released> <head> [patch|minor|major]
#       Print `version=X.Y.Z`, the given bump (patch by default) of the greatest
#       vX.Y.Z tag, and
#       `release=true` or `release=false`: whether the commits in
#       <released>..<head> change what a release ships. An empty <released>
#       means nothing is released yet, so every commit up to <head> counts.
set -euo pipefail

usage() {
    echo 'usage: release-plan.sh ships | release-plan.sh next <released-tag-or-empty> <head> [patch|minor|major]' >&2
    exit 2
}

# What a release ships or is built and checked by: everything the binaries and
# the flake package build from (`assets/` is bundled into the binary), every
# file Release publishes, such as `scripts/installer.sh`, and the workflows that
# build, check, and publish it, and the shared action and workflows other
# repositories call at a release.
ships() {
    local pattern='^(packages/(cli|core|protocol)/(src/|package\.json$)|packages/server/src/shared/|assets/|nix/|scripts/|package\.json$|bunfig\.toml$|tsconfig\.json$|flake\.(nix|lock)$|\.github/workflows/(release|gate-macos|install-check|platform|npm-publish)\.yml$|\.github/actions/)'
    if (($# == 0)); then pattern+='|^bun\.lock$'; fi
    grep -E "$pattern" >/dev/null
}

next() {
    local released=$1 head=$2 bump=$3 range latest major minor patch paths lock
    range=$head
    if [[ -n $released ]]; then range="$released..$head"; fi
    # Greater than every tag, even one whose release never published.
    latest=$(git tag -l 'v*' | { grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' || true; } | sort -V | tail -n 1)
    IFS=. read -r major minor patch <<<"${latest#v}"
    major=${major:-0} minor=${minor:-0} patch=${patch:-0}
    # Commit subjects never pick the bump; a minor or major cut is an explicit choice.
    case $bump in
        patch) patch=$((patch + 1)) ;;
        minor) minor=$((minor + 1)) patch=0 ;;
        major) major=$((major + 1)) minor=0 patch=0 ;;
    esac
    echo "version=$major.$minor.$patch"
    paths=$(git log --format= --name-only --no-renames "$range")
    if ships skip-lock <<<"$paths"; then
        echo release=true
    elif grep -Fx 'bun.lock' >/dev/null <<<"$paths"; then
        lock=true
        if [[ -n $released ]]; then
            lock=$(bun --no-env-file "$(dirname -- "${BASH_SOURCE[0]}")/release-lock.ts" "$released" "$head")
        fi
        echo "release=$lock"
    else
        echo release=false
    fi
}

case "${1:-}" in
    ships)
        (($# == 1)) || usage
        ships
        ;;
    next)
        (($# == 3 || $# == 4)) || usage
        case "${4-patch}" in
            patch | minor | major) ;;
            *) usage ;;
        esac
        next "$2" "$3" "${4-patch}"
        ;;
    *) usage ;;
esac
