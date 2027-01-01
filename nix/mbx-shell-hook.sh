# shellcheck shell=bash
# `quest.lib.mbxShellHook`: puts mbx's Cargo shim ahead of the dev shell's toolchain, so a bare `cargo` compiles
# through mbx. Run it last in a `shellHook`, after anything that prepends a toolchain. A host without mbx, or whose
# `mbx setup` installed no shim, keeps the toolchain's Cargo.
if command -v mbx >/dev/null; then
    # The first line names the shim's path even when it is missing. The exit code is no guide: it also fails over
    # unrelated setup, such as a rust-analyzer config `mbx setup` never wrote.
    quest_mbx_shim=$(mbx setup --status 2>/dev/null | sed -n 1p || true)
    case $quest_mbx_shim in
        *": /"*) quest_mbx_shim=/${quest_mbx_shim#*: /} ;;
        *)
            echo "quest: expected mbx setup --status's first line to end in the Cargo shim's path, not: $quest_mbx_shim" >&2
            quest_mbx_shim=
            ;;
    esac
    if [ -x "$quest_mbx_shim" ]; then
        quest_mbx_shim=${quest_mbx_shim%/*}
        quest_mbx_shim=${quest_mbx_shim:-/}
        # Moved to the front, not repeated, when a shell nests in another.
        quest_mbx_path=:$PATH:
        while [[ $quest_mbx_path == *":$quest_mbx_shim:"* ]]; do
            quest_mbx_path=${quest_mbx_path%%":$quest_mbx_shim:"*}:${quest_mbx_path#*":$quest_mbx_shim:"}
        done
        quest_mbx_path=${quest_mbx_path#:}
        quest_mbx_path=${quest_mbx_path%:}
        PATH=$quest_mbx_shim${quest_mbx_path:+:$quest_mbx_path}
        unset quest_mbx_path
    fi
    unset quest_mbx_shim
fi
