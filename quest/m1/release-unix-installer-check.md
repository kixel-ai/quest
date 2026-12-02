# [XS] Verify staged Unix releases through quest-installer.sh before publishing

## Goal

The Unix `check` job in `.github/workflows/release.yml` installs the staged release into a fresh directory using `release/quest-installer.sh` and `release/SHA256SUMS` via `QUEST_DOWNLOAD_URL="file://..."` before publishing, so a broken rendered installer or missing checksum entry blocks publication on Linux and macOS.

Non-goals: removing the post-publish `install-check.yml` URL discovery or `mise` smoke checks.

## Plan

`.github/workflows/release.yml`'s Unix `check` job currently unpacks `release/quest-$TARGET.tar.gz` directly with `tar -xzf`, bypassing both `release/quest-installer.sh` and `release/SHA256SUMS` (which are already staged in the same artifact), whereas Windows (`scripts/install-check.ps1`) already verifies `SHA256SUMS` before publish. Meanwhile `scripts/installer.sh` already supports `QUEST_DOWNLOAD_URL="file://..."` (exercised by `scripts/installer.test.sh`).

- Replace the raw `tar -xzf` extraction in `.github/workflows/release.yml`'s Unix `check` job with `QUEST_DOWNLOAD_URL="file://$PWD/release" QUEST_INSTALL_DIR="$RUNNER_TEMP/install" sh release/quest-installer.sh`.
- Run the existing architecture, embedded-commit, lifecycle, and `gate-check.sh` assertions against `"$RUNNER_TEMP/install/quest"` (or the installed path `quest-installer.sh` produces).
- Keep the existing post-publish `install-check.yml` job intact to verify live GitHub release URLs and `mise`.

Tests: exercise the staged local `file://` install flow in `scripts/installer.test.sh` (or an added check) verifying that an intact staged `release/` directory installs cleanly and that removing the target's `SHA256SUMS` entry causes `quest-installer.sh` to exit nonzero before publish.

## Closes

- [#1203](https://github.com/kixel-ai/quest/issues/1203)
