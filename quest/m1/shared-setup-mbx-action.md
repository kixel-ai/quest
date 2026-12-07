# [S] Extract shared .github/actions/setup-mbx composite action

## Goal

Extract `.github/actions/setup-mbx/action.yml` from `.github/actions/setup-nix/action.yml` so one shared public composite action owns the pinned `mbx` version, shared env defaults (`MBX_SHARED_INCREMENTAL=false`, `MBX_GC_MAX_SIZE`, Backblaze B2 conditional-writes off), `mbx doctor`, Cargo shim setup, and both OIDC (`kixel.quest/mbx/credentials`) and static-key auth modes, exposing `mbx-version` as an output and resolved from the same pinned Quest revision by `platform.yml` / `setup-nix`.

Non-goals: migrating sibling repositories (`rust2`, `kodecs`, `moq`, `moq.pro`) in this repository's PR (file cross-repo follow-up issues after `setup-mbx` lands and is verified), adding a `quest lint` ban before the action is piloted in consumers, or changing reusable `queue-build` workflow runner-group allowlists.

## Plan

Decided 2026-12-07 (maintainer, `/quest-import` of [kixel-ai/quest#1548](https://github.com/kixel-ai/quest/issues/1548)): ✅ support both OIDC (`https://kixel.quest/mbx/credentials`, matching `packages/cache/src/mbx.ts`) and static B2 key inputs in `.github/actions/setup-mbx/action.yml` so all five Rust-building repos can adopt one action without keeping separate OIDC fetch steps (rejected: static keys only).

Verified on `main`:

- `.github/actions/setup-nix/action.yml:46-144` already implements the self-hosted guard, B2/mbx env setup (`MBX_SHARED_INCREMENTAL=false`, `MBX_GC_MAX_SIZE=20GiB`, `MBX_REMOTE_S3_CONDITIONAL_WRITES=off`), pinned `jdx/mr-boxington-action` (`version: 2.0.0`), `mbx doctor --json`, and `mbx setup --yes`, but couples them to Nix installation and static-key inputs.

Implementation notes:

- Create `.github/actions/setup-mbx/action.yml` owning:
  - The single pinned `jdx/mr-boxington-action` SHA and `mbx` version (defaulting to the current pinned version and exposed as an `mbx-version` step/action output for cache keys and workflow tests).
  - Explicit auth mode: either OIDC token exchange against `https://kixel.quest/mbx/credentials` (failing loud if `id-token: write` or the exchange fails) or explicit static `mbx-remote` / `mbx-endpoint` / `mbx-region` / `mbx-access-key-id` / `mbx-secret-access-key` inputs (preserving explicit hosted vs self-hosted boundaries and never widening runner permissions).
  - Shared `MBX_*` env defaults, `mbx doctor --json` verification, and `mbx setup --yes` Cargo shim export (`GITHUB_PATH` + `MBX_CARGO_SHIM_DIR`).
- Refactor `.github/actions/setup-nix/action.yml` and `.github/workflows/platform.yml` so reusable-workflow callers resolve `setup-mbx` from the same pinned Quest revision as `setup-nix` (never `./.github/actions/setup-mbx` from inside `setup-nix`, because GitHub resolves `./` against the caller's job workspace when `platform.yml` checks out the caller under `repo/` and Quest under `quest/`): either call `$/.github/actions/setup-mbx` as a sibling step in `platform.yml` (dropping the duplicate mbx inputs from `setup-nix` or sharing a helper script under `${{ github.action_path }}`).
- Validate with `actionlint`, `zizmor` (if available in dev shell), and workflow tests covering both OIDC and static-key paths. After this lands, file follow-up issues in `rust2`, `kodecs`, `moq`, and `moq.pro` to pilot migrating off inline `jdx/mr-boxington-action`.

## Closes

- [#1548](https://github.com/kixel-ai/quest/issues/1548)
