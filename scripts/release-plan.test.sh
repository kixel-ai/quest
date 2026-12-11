#!/usr/bin/env bash
# Offline regressions for Release's plan: what ships, and the next version.
set -euo pipefail

plan="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/release-plan.sh"
work=$(mktemp -d "${TMPDIR:-/tmp}/quest-release-plan-test.XXXXXX")
trap 'rm -rf "$work"' EXIT

fail() {
    printf 'release-plan: %s\n' "$*" >&2
    exit 1
}
expect() {
    local want=$1 got
    shift
    got=$(bash "$plan" "$@")
    [[ $got == "$want" ]] || fail "$* printed '${got//$'\n'/ }', not '${want//$'\n'/ }'"
}

for path in packages/cli/src/main.ts packages/core/package.json assets/skills/x/SKILL.md nix/package.nix scripts/installer.sh package.json \
    bun.lock bunfig.toml tsconfig.json flake.nix flake.lock .github/workflows/release.yml \
    .github/workflows/install-check.yml .github/workflows/gate-macos.yml .github/workflows/platform.yml \
    .github/workflows/npm-publish.yml .github/actions/setup-nix/action.yml; do
    bash "$plan" ships <<<"$path" || fail "$path should ship"
done
for path in packages/web/src/index.tsx packages/web/package.json README.md quest/m0/x.md test/cli.test.ts docs/windows.md .github/workflows/check.yml \
    package.json.bak srcs/x.ts; do
    if bash "$plan" ships <<<"$path"; then fail "$path should not ship"; fi
done
printf 'README.md\npackages/cli/src/main.ts\n' | bash "$plan" ships || fail 'a list with one shipping path should ship'

git init --quiet "$work/repo"
cd "$work/repo"
git config user.name test
git config user.email test@example.com
# A signing setup in the user's config would sign each tag, opening an editor for its message.
git config commit.gpgSign false
git config tag.gpgSign false
commit() {
    mkdir -p "$(dirname -- "$1")"
    echo "$RANDOM" >>"$1"
    git add "$1"
    git commit --quiet -m "$2"
}

# Nothing released or tagged yet.
commit README.md 'docs: start'
expect $'version=0.0.1\nrelease=false' next '' HEAD
commit packages/cli/src/a.ts 'feat: ship'
expect $'version=0.0.1\nrelease=true' next '' HEAD
expect $'version=0.0.1\nrelease=true' next '' HEAD patch
expect $'version=0.1.0\nrelease=true' next '' HEAD minor
expect $'version=1.0.0\nrelease=true' next '' HEAD major

git tag v0.1.0
expect $'version=0.1.1\nrelease=false' next v0.1.0 HEAD
# A `!` subject is informational: only an explicit bump leaves patch.
commit README.md 'feat(docs)!: only docs'
expect $'version=0.1.1\nrelease=false' next v0.1.0 HEAD
commit assets/x.md 'fix(skills): ship a skill'
expect $'version=0.1.1\nrelease=true' next v0.1.0 HEAD
expect $'version=0.2.0\nrelease=true' next v0.1.0 HEAD minor
expect $'version=1.0.0\nrelease=true' next v0.1.0 HEAD major

# A tag whose release never published is skipped, as are prerelease and odd tags.
git tag v0.2.0
git tag v0.9.0-rc.1
git tag vnext
expect $'version=0.2.1\nrelease=true' next v0.1.0 HEAD
expect $'version=0.3.0\nrelease=true' next v0.1.0 HEAD minor
expect $'version=1.0.0\nrelease=true' next v0.1.0 HEAD major
commit packages/cli/src/b.ts 'fix: patch'
expect $'version=0.2.1\nrelease=true' next v0.2.0 HEAD
commit packages/cli/src/b.ts 'refactor!: break'
expect $'version=0.2.1\nrelease=true' next v0.1.0 HEAD

# A release at or past the head leaves nothing to release.
git tag v0.3.0
expect $'version=0.3.1\nrelease=false' next v0.3.0 HEAD
expect $'version=0.3.1\nrelease=false' next v0.3.0 HEAD~1

# The CLI bundles the server's shared modules and the protocol, not the rest of the server or the cache Worker.
commit packages/server/src/ui/app.ts 'fix(server): page'
expect $'version=0.3.1\nrelease=false' next v0.3.0 HEAD
commit packages/cache/src/tasks.ts 'fix(cache): admit'
expect $'version=0.3.1\nrelease=false' next v0.3.0 HEAD
commit packages/protocol/src/crypto.ts 'fix(protocol): key'
expect $'version=0.3.1\nrelease=true' next v0.3.0 HEAD

# After 1.0, `!` still stays on patch, and explicit bumps reset the lower parts.
git tag v1.4.2
commit packages/cli/src/c.ts 'fix: handle "a!: b"'
expect $'version=1.4.3\nrelease=true' next v1.4.2 HEAD
commit nix/package.nix 'build(nix)!: change'
expect $'version=1.4.3\nrelease=true' next v1.4.2 HEAD
expect $'version=1.5.0\nrelease=true' next v1.4.2 HEAD minor
expect $'version=2.0.0\nrelease=true' next v1.4.2 HEAD major

# Moving a file out of a shipping path ships, though git would report only the destination.
git tag v2.0.0
mkdir -p docs && git mv packages/cli/src/c.ts docs/c.ts
git commit --quiet -m 'docs: move'
expect $'version=2.0.1\nrelease=true' next v2.0.0 HEAD

# Start at a published workspace lockfile with a scoped package that resolves a nested dependency.
lock() {
    cat >bun.lock <<EOF
{
  "lockfileVersion": 2,
  "workspaces": {
    "": { "name": "quest" },
    "packages/cli": { "name": "@example/cli", "dependencies": { "@example/core": "workspace:*" } },
    "packages/core": { "name": "@example/core", "dependencies": { "@scope/reader": "1.0.0" } },
    "packages/web": { "name": "@example/web", "dependencies": { "worker": "$1" } },
  },
  "packages": {
    "@scope/reader": ["@scope/reader@1.0.0", "", { "dependencies": { "transitive": "^1.0.0" } }],
    "transitive": ["transitive@2.0.0", "", {}],
    "@scope/reader/transitive": ["transitive@$2", "", {}],
    "worker": ["worker@$1", "", {}],
  },
}
EOF
}
lock 1.0.0 1.0.0
git add bun.lock
git commit --quiet -m 'build: lock the workspace'
git tag v2.0.1
mkdir -p packages/web
echo '{}' >packages/web/package.json
lock 1.1.0 1.0.0
git add packages/web/package.json bun.lock
git commit --quiet -m 'build(web): bump a Worker-only dependency'
expect $'version=2.0.2\nrelease=false' next v2.0.1 HEAD
lock 1.2.0 1.0.0
git commit --quiet -am 'build(web): refresh only a Worker resolution'
expect $'version=2.0.2\nrelease=false' next v2.0.1 HEAD
lock 1.3.0 1.1.0
echo '{"private":true}' >packages/web/package.json
git commit --quiet -am 'build: update both the Worker and a CLI transitive dependency'
expect $'version=2.0.2\nrelease=true' next v2.0.1 HEAD
lock 1.3.0 1.2.0
git commit --quiet -am 'build: refresh a CLI resolution'
expect $'version=2.0.2\nrelease=true' next HEAD~1 HEAD

if bash "$plan" next v1.4.2 2>/dev/null; then fail 'a missing head should be a usage error'; fi
for bump in '' Minor breaking 1; do
    if bash "$plan" next v1.4.2 HEAD "$bump" 2>/dev/null; then fail "bump '$bump' should be a usage error"; fi
done
if bash "$plan" next v1.4.2 HEAD patch extra 2>/dev/null; then fail 'an extra argument should be a usage error'; fi

echo 'release plan: shipping paths and next versions passed'
