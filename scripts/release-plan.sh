#!/usr/bin/env bash
# Plan a Release run from git alone, so each of its decisions is testable offline.
#
#   release-plan.sh ships
#       Read one commit's paths on stdin; exit 0 when it changes what a release ships.
#   release-plan.sh next <released> <head>
#       Print `version=X.Y.Z`, the release after every vX.Y.Z tag, and
#       `release=true` or `release=false`: whether the commits in
#       <released>..<head> change what a release ships. An empty <released>
#       means nothing is released yet, so every commit up to <head> counts.
set -euo pipefail

usage() {
    echo 'usage: release-plan.sh ships | release-plan.sh next <released-tag-or-empty> <head>' >&2
    exit 2
}

# What a release ships or is built and checked by: everything the binaries and
# the flake package build from (`assets/` is bundled into the binary), every
# file Release publishes, such as `scripts/installer.sh`, and the workflows that
# build, check, and publish it, and the shared action and workflows other
# repositories call at a release.
ships() {
    awk '
        function finish() {
            if (ship || (lock && !worker)) needed = 1
            ship = lock = worker = 0
        }
        # git log groups these paths by commit. A stand-alone lock refresh can
        # change CLI transitives, so only a Worker manifest update accounts for
        # a shared lockfile without a corresponding CLI release.
        /^commit [0-9a-f]+$/ { finish(); next }
        $0 == "bun.lock" { lock = 1 }
        $0 == "packages/web/package.json" { worker = 1 }
        /^(packages\/(cli|core)\/(src\/|package\.json$)|assets\/|nix\/|scripts\/|package\.json$|bunfig\.toml$|tsconfig\.json$|flake\.(nix|lock)$|\.github\/workflows\/(release|gate-macos|install-check|platform|npm-publish)\.yml$|\.github\/actions\/)/ { ship = 1 }
        END { finish(); exit !needed }
    '
}

next() {
    local released=$1 head=$2 range latest major minor patch
    range=$head
    if [[ -n $released ]]; then range="$released..$head"; fi
    # Greater than every tag, even one whose release never published.
    latest=$(git tag -l 'v*' | { grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' || true; } | sort -V | tail -n 1)
    IFS=. read -r major minor patch <<<"${latest#v}"
    major=${major:-0} minor=${minor:-0} patch=${patch:-0}
    # A conventional commit subject with `!` before its colon breaks compatibility.
    if git log --format=%s "$range" | grep -E '^[A-Za-z]+(\([^)]*\))?!:' >/dev/null; then
        if ((major == 0)); then
            minor=$((minor + 1))
        else
            major=$((major + 1)) minor=0
        fi
        patch=0
    else
        patch=$((patch + 1))
    fi
    echo "version=$major.$minor.$patch"
    if git log --format='commit %H' --name-only --no-renames "$range" | ships; then
        echo release=true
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
        (($# == 3)) || usage
        next "$2" "$3"
        ;;
    *) usage ;;
esac
