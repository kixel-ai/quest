#!/usr/bin/env bash
# Walk one quest from ready to landed in a throwaway repository, offline and without credentials.
# QUEST names the command to try, `quest` on PATH by default; from this checkout, use QUEST="bun run --silent quest".
set -euo pipefail

example=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
start=$PWD

if checkout=$(git rev-parse --show-toplevel 2>/dev/null) && [[ -n $checkout ]]; then
    mkdir -p "$checkout/.tmp"
    work=$(mktemp -d "$checkout/.tmp/quest-demo.XXXXXX")
else
    work=$(mktemp -d "${TMPDIR:-/tmp}/quest-demo.XXXXXX")
fi
trap 'cd "$start" && rm -rf "$work"' EXIT

# The sandbox uses its own Git settings, never the caller's hooks, signing, or, under a Git hook, repository.
while read -r name; do unset "$name"; done < <(git rev-parse --local-env-vars)
printf '[user]\n\tname = Quest demo\n\temail = demo@example.com\n[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n' >"$work/gitconfig"
export GIT_CONFIG_GLOBAL=$work/gitconfig GIT_CONFIG_NOSYSTEM=1

# `bun run` finds its script from the directory it starts in, so run QUEST where the caller did and pass the sandbox as
# --root. Git's merge driver calls `quest` too, with paths relative to the sandbox.
if [[ -n ${QUEST:-} ]]; then
    mkdir "$work/bin"
    cat >"$work/bin/quest" <<'SHIM'
#!/usr/bin/env bash
set -euo pipefail
root=$PWD
if [[ ${1:-} == resolve && $# -ge 4 ]]; then
    set -- resolve "$root/$2" "$root/$3" "$root/$4" "${@:5}"
fi
cd "$QUEST_DEMO_START"
# Split on purpose: QUEST may hold a command and its arguments.
# shellcheck disable=SC2086
exec $QUEST --root "$root" "$@"
SHIM
    chmod +x "$work/bin/quest"
    export QUEST QUEST_DEMO_START=$start PATH=$work/bin:$PATH
elif ! command -v quest >/dev/null; then
    echo 'demo: no quest on PATH; install it, or set QUEST to the command that runs it' >&2
    exit 1
fi

step() { printf '\n== %s\n' "$*"; }
run() {
    printf '\n$ %s\n' "$*"
    "$@" 2>&1
}

git init -q --bare "$work/origin.git"
git clone -q "$work/origin.git" "$work/app" 2>/dev/null
cd "$work/app"
cp -R "$example/quest" quest
quest init >/dev/null
git add -A
git commit -qm 'Plan the CSV export'
git push -q origin HEAD:main
git remote set-head origin main

step '1. Two quests: the endpoint is ready, and the button that needs it is not'
run quest check
run quest unblocked

step '2. Ask what blocks the button'
run quest unblocked quest/m0/download.md

step '3. Claim the endpoint: this pushes a branch, and on GitHub also opens a draft PR'
claim=$(run quest start quest/m0/export.md) || {
    printf '%s\n' "$claim" >&2
    exit 1
}
printf '%s\n' "$claim"
worktree=$(tail -n 1 <<<"$claim")

step '4. Build it in its own worktree, and delete the quest in the same change'
cd "$worktree"
mkdir src
echo 'export const header = "id,name,created";' >src/export.ts
git add src
run quest rm quest/m0/export.md
git commit -qm 'Add the CSV export endpoint'
run quest check --base origin/main
git push -q origin HEAD
cd "$work/app"
run git merge --quiet --squash quest/m0/export
git commit -qm 'Add the CSV export endpoint'

step '5. The plan grows: the button now needs two small quests, finished on two branches at once'
cat >quest/m0/progress.md <<'QUEST'
# [XS] Report export progress

## Goal

The endpoint reports how much of the CSV is ready.
QUEST
cat >quest/m0/retry.md <<'QUEST'
# [XS] Resume a failed export

## Goal

A failed download resumes where it stopped.
QUEST
cat >>quest/m0/download.md <<'QUEST'

## Required

- [Progress](/quest/m0/progress.md) - the button shows it
- [Retry](/quest/m0/retry.md) - the button offers it
QUEST
git add quest
git commit -qm 'Plan progress and retry'
run quest unblocked
for name in progress retry; do
    git switch -qc "$name" main
    quest rm "quest/m0/$name.md" >/dev/null
    git commit -qm "Finish $name"
done
git switch -q main
echo
echo 'Each branch drops its own line from one Required list. Git alone calls that a conflict;'
echo 'quest init made quest resolve the merge driver, so both merges are clean:'
run git merge --no-edit --no-stat progress
run git merge --no-edit --no-stat retry

step '6. Nothing blocks the button any more'
run quest check
run quest unblocked
git push -q origin main

printf '\nDone. The sandbox is deleted; run quest init in your own repository to start.\n'
