# [XS] Publish aarch64-linux dev shell and quest package to nix.kixel.quest

## Goal

Publish both `devShells.default` and `packages.default` (`quest`) for `x86_64-linux` and `aarch64-linux` from `.github/workflows/nix-cache.yml` to `https://nix.kixel.quest` after `main` pushes, and verify fresh-store substitution of both outputs on both architectures so `aarch64-linux` hosts substitute them instead of building from source.

Non-goals: running this warming workflow on self-hosted merge-queue runners (keep it on GitHub-hosted runners so it never contends with the merge queue), or changing OIDC authentication or `packages/cache`.

## Plan

- **Publish the `quest` package alongside the dev shell (`quest.toml`):** update `[repo] cache` from `["devShells.default"]` to `["devShells.default", "packages.default"]` (where `flake.nix` sets `packages.default = quest`) so `quest cache push` builds and publishes both closures on every architecture.
- **Add native ARM64 job (`.github/workflows/nix-cache.yml`):**
  - Parameterize the `push` job with a matrix across `ubuntu-latest` (`x86_64-linux`) and `ubuntu-24.04-arm` (`aarch64-linux`), with `fail-fast: false` so one architecture's transient failure never cancels the other.
  - Keep the existing `main`-only `if: github.ref == 'refs/heads/main'`, `id-token: write` OIDC permission, non-cancelling concurrency group (`cancel-in-progress: false`), zero-upload second-push check, and refresh on non-lockfile pushes.
  - Extend the fresh-store substitution verification step (`nix copy --from https://nix.kixel.quest --to "$RUNNER_TEMP/fresh"`) to verify BOTH the built `devShells.default` profile and the built `packages.default` output substitute into a fresh store trusting only `nix.kixel.quest-2` with no local build fallback.
- **Verification:**
  - `actionlint`, `zizmor --offline .github`, `quest check`, and `just check` / `just test` pass locally.
  - After merge to `main`, confirm both the `ubuntu-latest` and `ubuntu-24.04-arm` matrix legs of `nix-cache.yml` succeed (including the second zero-upload push and fresh-store substitution of both outputs).

## Closes

- [#1943](https://github.com/kixel-ai/quest/issues/1943)

## Related

- [Verify cold Nix cache publishes after the B2 retry repair](/quest/m1/nix-cold-publish.md) - tracks known transient B2 push/refresh failures on ARM legs
- [Measure isolated B2 self-copy latency for huge nix-public-ci NARs](/quest/m1/cache-refresh-524.md) - tracks known `/push/refresh` `524` timeouts on large NARs
