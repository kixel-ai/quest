# [S] Dev shells put mbx's Cargo shim first through one Quest flake helper

## Goal

A repository's Nix dev shell puts mbx's Cargo shim ahead of the flake's toolchain through one snippet exported from Quest's flake, so a bare `cargo` in `nix develop` compiles through mbx (`mbx doctor` no longer reports "shim not active") without the repository's own `shellHook` parsing `mbx setup --status`. Hosts without mbx keep the toolchain's Cargo.

- `quest.lib.mkFlake`'s default dev shell applies it, and a flake that builds its own `mkShell` without `mkFlake`, as kixel-ai/swole's and moq-dev/moq's do, can include it in one line.
- kixel-ai/swole's and moq-dev/moq's copies are replaced by the helper once a Quest pin carrying it lands there.

Non-goals: a `repo-settings` or `quest check` rule flagging a Rust repository whose dev shell lacks the shim; mbx's "could not find the real Cargo" error outside the dev shell; moq's PATH deduplication, which is not about the shim.

## Plan

Settled 2026-11-29 (maintainer, `/quest-plan` from kixel-ai/swole's `/quest-run`): ✅ plan one shared helper, as a helper in Quest's flake or an mbx command, in kixel-ai/quest (rejected: also a dotfiles `repo-settings` check flagging a Rust repository whose dev-shell `cargo` is not mbx's shim, which is extra machinery once one helper exists; dropping both).

Decided 2026-11-29 (maintainer, `/quest-plan`): ✅ the helper is a snippet exported from Quest's flake that `lib.mkFlake`'s dev shell applies by default and other flakes add in one line (rejected: a new mbx command printing the shell environment, which needs an upstream mbx release on every host and still a hook line per flake).

Agent: sized S and placed in m0 because m0 is adoption on moq-dev's and kixel-ai's own repositories, two of which already carry a copy, and the [CI epic](/quest/m0/ci/README.md) owns `quest.lib.mkFlake`.

Problem: `nix develop` puts the flake's Cargo ahead of `~/.local/share/mbx/bin`, so builds bypass mbx. Each repository fixed it with its own copy of the same snippet: [kixel-ai/swole#79](https://github.com/kixel-ai/swole/pull/79) added one to swole's `flake.nix`, and moq-dev/moq's `flake.nix` has another. Both read the shim's path from the first line of `mbx setup --status` and ignore its exit code, which also fails over unrelated setup such as a rust-analyzer config `mbx setup` never wrote, so only the shim existing decides. `quest run` already puts `$MBX_CARGO_SHIM_DIR` back in front of the shell's `PATH` (`SHIM_FIRST` in `src/cli/run.ts`), which covers tasks it runs but not an interactive shell.

Approach:

- Export the snippet from Quest's flake (such as `lib.mbxShellHook`, a shell string) and append it in `nix/mk-flake.nix`'s default `shellHook` after the repository's own `shell.shellHook`, so it runs after anything that prepends a toolchain.
- Parse the shim's path from the first line of `mbx setup --status` as the two copies do, and fail loud only on an unexpected format, not on mbx's absence.
- Extend the existing `checks` fixture in `flake.nix` that builds a shell with `lib.mkFlake`: with a stand-in `mbx` on `PATH` whose `--status` names an executable shim, the shell's `cargo` resolves to it; without `mbx`, it resolves to the toolchain's.
- Reconcile with `quest run`'s `SHIM_FIRST`: if the hook makes it redundant for shells built with the helper, keep it only for flakes that lack the helper, or delete it if every consumer adopts it.
- After a Quest release carrying the helper, open follow-up PRs on kixel-ai/swole and moq-dev/moq that bump the Quest pin and replace their copies. kixel-ai/rind's adoption belongs to its own quests.

## Related

- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) - the other half of sharing build work across checkouts
- [kixel-ai/rind: rind's dev shell builds through the shared compile cache](https://github.com/kixel-ai/rind/blob/main/quest/m2/mbx-dev-shell.md) - rind's gap, which adopts this helper there
- [kixel-ai/rind: queue-warm-target](https://github.com/kixel-ai/rind/blob/main/quest/m0/queue-warm-target.md) - lands rind's shellHook putting the shim first in the merge queue's shells
