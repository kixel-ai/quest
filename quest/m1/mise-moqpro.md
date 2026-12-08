# [M] Classify moq.pro's dev shell packages for quest mise

## Goal

`quest mise` classifies every package in moq-dev/moq.pro's dev shell through Quest's central table (`NIX_TO_MISE` / `IGNORED_PNAMES` in `packages/cli/src/mise.ts`), so it no longer refuses that shell with `unclassified dev shell packages`, except for any native prerequisite the implementing PR escalates as a `Maintainer:` decision (see Plan). Each mapping is verified against the Nix-pinned version, the backend and its release tag prefix, the executable, and the platforms its release assets cover; each ignore carries a one-line reason.

Non-goals: repo-local exceptions or a looser classification mode, and moq.pro's own adoption of `quest mise` (its `mise.toml`, `mise.lock`, and CI), which stays in moq.pro.

## Plan

Decided 2026-12-08 (maintainer, /quest-import of https://github.com/kixel-ai/quest/issues/1619): ✅ plan in m1 at [M], folding in the issue's audit comment (rejected: close; repo-local exceptions).

- Keep strict classification and the central table that https://github.com/kixel-ai/quest/issues/1467 chose; add entries only, in the existing groups.
- Verify each mapping with a clean locked install (`mise install` against a generated `mise.lock`) at the exact version moq.pro's flake pins: the backend resolves that version's release tag (with `version_prefix` where the project tags several tools), the executable lands under the expected name (`bin` when it differs), and the release ships assets for each default platform. `partial` empties the required-platform list, so it proves nothing about which binaries install: mark a mapping `partial` only after confirming which default platforms lack assets, and say which in a comment.
- `moq-cli`: map it to `github:moq-dev/moq` (with its `moq-cli` tag prefix) only if moq.pro's pinned version is a published release whose tag matches; a version-shaped tag is no proof the shell's build is that release. A flake-input or commit-pinned build is ignored with the bootstrap/commit-pin group instead.
- Native build/test prerequisites (`nasm`, `ffmpeg-full`, `gstreamer`, `gst-*`, `libnice`, `rust-bindgen-hook`): check which of moq.pro's native build or test jobs invoke each. Map one where a mise backend ships the pinned version on the required platforms; otherwise ignore it only with a reason naming how those jobs get it outside the dev shell. If a prerequisite a native job invokes has neither, leave it unclassified and record that as a `Maintainer:` decision in the PR rather than ignoring it.
- Nix/NixOS-only tooling (`crate2nix`, `nixos-anywhere`, `nixos-rebuild-ng`), host utilities (`flock`, `lsof`, `zsh`), and lockfile-managed tools (`playwright-test`) join the matching ignore groups after confirming nothing outside Nix needs them from the shell.
- Add a `mappedTools` test over a fixture of moq.pro's package list (pnames and versions only) asserting every package classifies and each mapping's request and options.

## Closes

- [#1619](https://github.com/kixel-ai/quest/issues/1619)
