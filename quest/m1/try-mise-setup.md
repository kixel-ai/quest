# [XS] Try and announce the locked mise contributor setup on Windows

## Goal

The maintainer has verified `CONTRIBUTING.md`'s locked `mise` contributor setup from a fresh Windows x64 checkout with no Nix fallback, documented or filed any Windows-only prerequisite, and decided whether to announce `quest mise`.

## Plan

[kixel-ai/quest#1485](https://github.com/kixel-ai/quest/pull/1485) landed `quest mise`, `mise.toml`, `mise.lock`, and `CONTRIBUTING.md`'s non-Nix contributor instructions, verifying a clean Linux x64 install and generating Windows x64 locks, while `test/mise.test.ts` skips Windows and stubs `mise`. Before announcing `quest mise`, run the real Windows x64 onboarding path once on a clean checkout with an empty `mise` cache.

## Waiting

- Maintainer (action): on a clean Windows x64 checkout with an empty `mise` cache and no Nix or preinstalled tool fallback, run `mise install --locked`, `mise exec -- bun install --frozen-lockfile`, `mise exec -- bun run check`, and `mise exec -- bun run test`. Confirm the locked tool versions run and `mise.toml`/`mise.lock` stay unchanged; document or file any Windows-only prerequisite, and decide whether to link `CONTRIBUTING.md` when announcing `quest mise`.

## Closes

- [#1488](https://github.com/kixel-ai/quest/issues/1488)
