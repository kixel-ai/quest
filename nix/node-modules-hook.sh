# shellcheck shell=bash
# Quest's own dev shell: installs bun.lock's node_modules when they are missing or locked differently, so a fresh
# worktree runs `bun run quest` without `just install`. A copy of the lock inside node_modules records what it
# installed; when it matches, entry runs no install. Concurrent entries take turns under a lock and recheck, so one
# installs. Bun's cache is tried before the network. A failed install warns and records nothing, so the next entry
# tries again. Bun's output goes to stderr, keeping stdout for `nix develop --command`. Runs after `QUEST_DEV_SHELL`
# is set, and exports nothing, so the task cache's captured environment never depends on it.
quest_nm_root=${QUEST_DEV_SHELL:-}
# Only quest's checkout: `nix develop` on this flake from another repository's checkout leaves that one alone.
if [ -n "$quest_nm_root" ] && [ -f "$quest_nm_root/bun.lock" ] && [ -f "$quest_nm_root/packages/cli/src/bin.ts" ]; then
    quest_nm_current() {
        [ -d "$quest_nm_root/node_modules/commander" ] &&
            cmp -s "$quest_nm_root/bun.lock" "$quest_nm_root/node_modules/.quest-bun.lock"
    }
    if ! quest_nm_current; then
        mkdir -p "$quest_nm_root/.tmp"
        (
            flock 9
            if quest_nm_current; then exit 0; fi
            cd "$quest_nm_root" || exit 0
            echo "quest: installing node_modules for bun.lock" >&2
            if ! { bun install --frozen-lockfile --offline || bun install --frozen-lockfile; } >&2; then
                echo "quest: bun install --frozen-lockfile failed; run \`just install\` once it can" >&2
            elif [ ! -d node_modules/commander ]; then
                echo "quest: bun install left no node_modules/commander, so the next shell entry installs again" >&2
            else
                cp bun.lock "node_modules/.quest-bun.lock.$$"
                mv -f "node_modules/.quest-bun.lock.$$" node_modules/.quest-bun.lock
            fi
        ) 9>"$quest_nm_root/.tmp/node-modules.lock"
    fi
    unset -f quest_nm_current
fi
unset quest_nm_root
