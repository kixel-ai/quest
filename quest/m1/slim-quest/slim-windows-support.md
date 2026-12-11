# [M] Slim native Windows support to plain CLI only

## Goal

Delete native Windows daemon, supervisor, and Win32 FFI/Task-Scheduler machinery (`packages/cli/src/service-windows.ts` inline C# XML, `packages/cli/src/job.ts` Bun-FFI `kernel32.dll` job objects, and Windows-only daemon/batch-shim plumbing in `packages/cli/src/program.ts` and `service.ts`), keeping native Windows strictly for plain foreground CLI commands (`check`, `unblocked`, `waiting`, `start`, `status`, `review`, `test --no-nix`).

Non-goals: dropping native Windows support for plain CLI commands or removing Windows CI tests for downstream repositories.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` feature audit): ✅ keep native Windows for plain CLI only (`check`, `unblocked`, `start`, `status`, `review`, `test --no-nix`) and delete Windows daemon / Task-Scheduler C# / Bun-FFI job objects (rejected: dropping native Windows completely for WSL-only; keeping full native Windows daemon/FFI support).

- Delete `packages/cli/src/service-windows.ts` (193 LOC) and `packages/cli/src/job.ts` (120 LOC); make `quest records install`/`uninstall` return a clear unsupported-platform error on native Windows (plain foreground CLI flushing stays available).
- Trim `packages/cli/src/program.ts` (346 LOC) and `packages/cli/src/supervise.ts` to drop unused Windows Job Object / `taskkill` / batch-shim supervision complexity no longer needed once `quest worktree`, `quest agent`, and Windows daemon services are gone (keeping only safe `which` / executable launch needed by `quest review` and `quest test --no-nix`).
- Update `docs/windows.md`, `test/service.test.ts`, and Windows nightly test scripts to match the plain-CLI Windows contract.
- Downstream Windows setup cleanup tracked in [kixel-ai/dotfiles#878](https://github.com/kixel-ai/dotfiles/issues/878).
- Verification: `just check`, `just test`, and Windows nightly suite pass.

## Required

- [Delete quest worktree registry/hooks and quest agent launcher](/quest/m1/slim-quest/delete-worktree-and-agent.md) - removes Windows worktree and agent supervision callers of `job.ts` and `program.ts`
- [Delete CLI host-metrics/cache scraping and shrink quest records sender](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - shrinks `records sender` so native Windows needs no Task Scheduler daemon
