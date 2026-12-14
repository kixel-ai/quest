# [M] Cover recurring lockfile and Nix hash conflicts with land.generated

## Goal

Use recent queue drops to identify managed repositories where lockfiles or derived Nix hashes still require manual repair after [the watcher split](https://github.com/kixel-ai/quest/pull/1978#issuecomment-7677219460). Verify which outputs regenerate deterministically from the merged inputs. File or link the corresponding repository changes for missing `[land.generated]` declarations and pinned commands.

## Plan

Replay representative conflicts in the generator sandbox. Verify a second run leaves the tree unchanged, unrelated dependency selections survive and conflicts outside declared outputs still reach the author. Record unsupported cases and the remaining handback volume.
