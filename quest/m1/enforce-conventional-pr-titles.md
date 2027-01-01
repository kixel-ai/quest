# [S] Enforce conventional PR titles when release-plz or quest.toml requires them

## Goal

Enforce conventional-commit PR titles mechanically in `quest pr ready`, `quest pr land`, `enqueue`, and `quest next` triage whenever a repository's base enables `release-plz` (`release-plz.toml` / `.release-plz.toml`) or opts in via `[repo] conventional_titles` in base `quest.toml`, while exempting bot/release/sync PRs and updating `quest-land`'s own auto-filed PR titles so it never blocks itself.

Non-goals: duplicating title checks in per-repository CI workflows, rejecting plain-English `# [S] Short title` quest headings in `quest start`, or auto-prefixing `feat:` onto PR titles.

## Plan

Decided 2026-12-31 (orchestrator, `/quest-import` `#3031`): ✅ create a standalone `[S]` quest enforcing conventional PR titles mechanically at `ready`/`land`/`enqueue`/`triage` via base `release-plz` auto-detection plus optional base `quest.toml` `[repo] conventional_titles = true | false`, with bot/release/sync exemptions and `quest-land` title updates (rejected: per-repo CI duplication; rejecting plain-English headings in `quest start`; auto-prefixing `feat:`).

- **Base-only policy detection (`packages/core/src/manifest.ts`):**
  - Read title policy strictly from the base commit (never the PR head): active when base `quest.toml` sets `[repo] conventional_titles = true`, or when unset and the base root contains `release-plz.toml` or `.release-plz.toml`.
  - Setting `[repo] conventional_titles = false` explicitly opts out; fail closed on any malformed `[repo] conventional_titles` value.
- **Keep `quest start` non-blocking:**
  - Do not reject plain-English `# [S] Short title` headings in `quest start`; optionally print a 1-line hint when conventional titles are active for the base.
- **Validate Conventional Commits 1.0.0 (`packages/core/src/pr-policy.ts`):**
  - Validate PR titles against `^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\([a-z0-9._/@-]+\))?!?: \S.*$`, preserving existing `BREAKING` (`!`) detection (`packages/core/src/pr-policy.ts:294`).
- **Enforce across `PICK_GATES`, ready/land/enqueue, and `quest next` triage:**
  - Add the title gate to `LAND_GATES` and `PICK_GATES` (`packages/core/src/pr-policy.ts:470-548`) alongside `caused_by`.
  - Enforce in `packages/cli/src/pr/hold.ts` (`finish()` at `:336` / `land()` at `:506`), `packages/cli/src/pr/enqueue.ts`, and `quest next` triage (routing failing titles to `dispatch_iterate` like `LAND_GATES.caused_by` at `packages/core/src/pr-policy.ts:888-889`).
  - Emit an actionable error naming the detected policy source (`release-plz.toml` / `.release-plz.toml` / `quest.toml`) and printing `quest pr edit <pr> --title "<type>(<scope>): <summary>"`.
- **Exemptions:**
  - Exempt `PROMOTION` (`quest-sync/main-to-stable`), `BACK_SYNC` (`quest-sync/stable-to-main`), `release-plz-*` / `release-plz/*` release branches, and `securityPassExempt` bots (such as Dependabot).
- **Update `quest-land` and bisect auto-filed PR titles:**
  - Update `packages/land/src/land-recovery.ts:710,731`, `packages/land/src/land-watch-red.ts:664`, and `.github/workflows/bisect.yml:259` from `quest land: ...` to conventional subjects (`chore(land): ...` / `revert: ...`) so automated red-suite, landing-regression, and bisect revert PRs never block themselves.
- **Verification:**
  - Add unit tests in `packages/core/test/pr-policy.test.ts` and `packages/cli/test/` covering valid/invalid titles, `!` breaking markers, scopes, empty subjects, repos with/without `release-plz.toml`/`.release-plz.toml`, `[repo] conventional_titles` opt-in/opt-out/malformed fail-closed, base config changes between `start` and `land`, `quest-land` and `.github/workflows/bisect.yml` auto-filed PR titles, and bot/sync/release exemptions.
  - Run `just gate`.

## Closes

- [#3031](https://github.com/kixel-ai/quest/issues/3031)

## Related

- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - standardizes stock `release-plz` across managed Rust repositories
- [Spike main/stable promotion, stock release-plz on stable, backports, and back-sync on rind](/quest/m0/ci/spike-stable-release-plz.md) - validates the stock `release-plz` workflow on `rind`
