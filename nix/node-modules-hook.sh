# shellcheck shell=bash
# Quest's own dev shell: installs bun.lock's node_modules when they are missing or locked differently, so a fresh
# worktree runs `bun run quest` without `just install`. A stamp inside node_modules records the lock it installed;
# when it matches, entry runs no install. Concurrent entries take turns under a lock and recheck the stamp, so one
# installs. A failed install, such as offline, warns and leaves the stamp alone, so the next entry tries again.
# Bun's output goes to stderr, keeping stdout for `nix develop --command`. Runs after `QUEST_DEV_SHELL` is set.
quest_nm_root=${QUEST_DEV_SHELL:-}
# Only quest's checkout: `nix develop` on this flake from another repository's checkout leaves that one alone.
if [ -n "$quest_nm_root" ] && [ -f "$quest_nm_root/bun.lock" ] && [ -f "$quest_nm_root/packages/cli/src/bin.ts" ]; then
    quest_nm_stamp=$quest_nm_root/node_modules/.quest-bun-lock-sha256
    quest_nm_want=$(sha256sum <"$quest_nm_root/bun.lock")
    quest_nm_want=${quest_nm_want%% *}
    quest_nm_current() {
        [ -d "$quest_nm_root/node_modules/commander" ] && [ -f "$quest_nm_stamp" ] &&
            [ "$(cat "$quest_nm_stamp")" = "$quest_nm_want" ]
    }
    if ! quest_nm_current; then
        mkdir -p "$quest_nm_root/.tmp"
        (
            flock 9
            if ! quest_nm_current; then
                echo "quest: installing node_modules for bun.lock" >&2
                if (cd "$quest_nm_root" && bun install --frozen-lockfile >&2); then
                    printf '%s\n' "$quest_nm_want" >"$quest_nm_stamp.$$"
                    mv -f "$quest_nm_stamp.$$" "$quest_nm_stamp"
                else
                    echo "quest: bun install --frozen-lockfile failed; run \`just install\` once it can" >&2
                fi
            fi
        ) 9>"$quest_nm_root/.tmp/node-modules.lock"
    fi
    unset -f quest_nm_current
    unset quest_nm_stamp quest_nm_want
fi
unset quest_nm_root
