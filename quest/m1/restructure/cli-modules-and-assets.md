# [L] Organize packages/cli into domain modules, split review.ts and main.ts, and move assets/

## Goal

Reorganize the flat `packages/cli/src/` directory into domain subdirectories (`commands/`, `quest/`, `pr/`, `review/`, `ci/`, `telemetry/`, `sys/`), split the monolithic `review.ts` and `main.ts` files into focused modules, and move root `assets/` into `packages/cli/assets/` so `packages/cli` has zero `../../../` escapes out of its workspace.

Non-goals: changing any CLI command name, flag, exit code, output format, or shipped skill/context/audit prompt wording.

## Plan

Decided 2026-12-11 (maintainer, `/quest-plan`): ✅ reorganize `packages/cli/src/` into domain folders, split `review.ts` and `main.ts`, and move `assets/` into `packages/cli/assets/` (updating `AGENTS.md` references) after `slim-quest`, `split-core-packages`, and `biome` land (rejected: leaving `packages/cli/src/` flat; keeping `assets/` at repo root).

- Move surviving files in `packages/cli/src/` into domain directories:
  - `commands/`: thin Commander registration modules grouped by domain, reducing `src/main.ts` to entry wiring (~100 LOC).
  - `quest/`: `tree`, `move`, `resolve`, `setup`, `skills`, `context`, `audits`, `rules`, `hooks`.
  - `pr/`: `start`, `status`, `wait`, `waits`, `hold`, `claims`, `github`, `github-requests`, `writers`, `writes`, `landed`.
  - `review/`: decompose `review.ts` into focused modules (`types.ts`, `lineup.ts`, `harnesses/{claude,codex,agy}.ts`, `sandbox.ts`, `runner.ts`, `record.ts`, `tiebreak.ts`, `oversized.ts`, `advise.ts`, `models.ts`, `routing.ts`, `posted-reviews.ts`, `codex-route.ts`).
  - `ci/`: `test`, `gate`, `gate-lifetime`, `gate-peaks`, `admission`, `limit`, `task-cache`, `task-cache-remote`, `js-workspace`, `cache-push`, `ci-post`, `fmt`, `nix-log`, `own-build`.
  - `telemetry/`: `send`, `records`, `decisions`, `query`, `transcript`, `transcripts`, `implementer`, `breakage`, `quota`, `tokens`, `telemetry-config`, `models-record`, `reports`, `calls`, `route-command`, `actions-token`.
  - `sys/`: `git`, `program`, `lock`, `shell`, `shell-exits`, `interrupt`, `supervise`, `liveness`, `disk-cache`, `response-cache`, `user-config`, `theme`, `version`, `service`, `service-windows`.
- Move `assets/` into `packages/cli/assets/` so `skills.ts`, `context.ts`, and `audits.ts` import `../../assets/...` within `packages/cli/`. Update `nix/package.nix`, `quest.toml`, `AGENTS.md`, `.claude/rules/prompting.md` (`assets/**` -> `packages/cli/assets/**`), `scripts/release-plan.sh` (or `scripts/release/release-plan.ts`: `assets/` -> `packages/cli/assets/`), `scripts/nix-rebuild-bench.sh` (or `scripts/bench/nix-rebuild-bench.sh`), `RISK.md` `## High` (if still present before `/quest/m1/delete-risk-classification.md`: `assets/` -> `packages/cli/assets/` and `packages/cli/src/rules.ts` -> `packages/cli/src/quest/rules.ts`), `test/rules.test.ts`, and `test/skills.test.ts`.
- Verification: `just check`, `just test`, `nix build --no-link .#quest`, and both lifecycle checks (`dist/quest.js` and `dist/quest`) pass.

## Required

- [Slim Quest to its high-value core and trim docs and CLI help](/quest/m1/slim-quest/README.md) - removes deleted commands (`land-*`, `usage`, `messages`, `worktree`, `agent`, `lint`, `scaffold`, `mise`) and trims `main.ts` descriptions first
- [Split packages/core into core, github, and protocol and slim root package.json](/quest/m1/restructure/split-core-packages.md) - settles the package import graph first
- [Replace Prettier with root Biome formatter and linter](/quest/m1/restructure/biome.md) - avoids double-formatting massive file moves
