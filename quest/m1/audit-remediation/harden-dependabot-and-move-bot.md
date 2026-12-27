# [S] Harden quest-land Dependabot auto-landing defaults and move bot.ts into packages/land

## Goal

Close supply-chain and merge-queue race gaps in `quest-land --dependabot` ([`#2647`](https://github.com/kixel-ai/quest/pull/2647)) by default-denying major bumps, `CODEOWNERS`, `flake.lock`, and install-script lockfiles unless explicitly allowlisted, disabling auto-landing on unpinned native GitHub merge queues, and moving the stranded `packages/cli/src/pr/bot.ts` module into `packages/land`.

Non-goals: deleting `--dependabot` support from `quest-land` or reintroducing `.github/workflows/dependabot-land.yml`.

## Plan

Decided 2026-12-27 (maintainer, `/quest-plan` of December 27 audit): ✅ harden `--dependabot` defaults (default-deny major bumps, `CODEOWNERS`, `flake.lock`, and lockfile install scripts unless explicitly allowlisted; disable on unpinned native GitHub merge queues; move `bot.ts` into `packages/land`) (rejected: deleting `--dependabot` completely; keeping permissive defaults).

Implementation:
- **Move `bot.ts` out of `packages/cli` (`packages/cli/src/pr/bot.ts`, `packages/cli/test/bot.test.ts`, `packages/land/src/bot.ts`, `packages/land/test/bot.test.ts`, `packages/land/src/land-dependabot.ts`):**
  - Move `bot.ts` and `bot.test.ts` into `packages/land` (removing the `@kixel-ai/quest-cli` export with zero CLI callers left after `#2647` retired `quest pr classify-bot`).
- **Harden `classifyBot` defaults (`packages/land/src/bot.ts`):**
  - Block `changesCodeowners(paths)` alongside `.github/workflows/`, `.github/actions/`, and `instructionReason(paths)`.
  - Default-deny major version bumps (parsed from Dependabot PR title/metadata or manifest diff, failing closed when bump type cannot be classified), `flake.lock` / `*.nix`, and lockfile ecosystems capable of executing install/build hooks (`bun.lock`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `Cargo.lock`) unless explicitly opted in via operator allowlist flag.
- **Close native GitHub merge queue unpinned race (`packages/land/src/land-dependabot.ts:161-164,253-339`):**
  - Because GitHub's native auto-merge does not pin `expectedHeadOid` across new pushes (leaving up to a 60s window before `quest-land` disarms a modified head), only auto-land Dependabot PRs through `quest-land`'s own head-pinned queue (refusing to arm unpinned native GitHub auto-merge for Dependabot).
- **Verification:**
  - Unit tests in `packages/land/test/bot.test.ts` and `packages/land/test/land-dependabot.test.ts` covering `CODEOWNERS` refusal, default-denied major bumps / `flake.lock` / lockfiles + explicit allowlist opt-in, refusal on native GitHub merge queues, and `boundaries.test.ts` passing after moving `bot.ts`.
  - Run `just check` and `just test`.
