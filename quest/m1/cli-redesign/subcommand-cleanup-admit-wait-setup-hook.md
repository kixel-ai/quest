# [M] Extract quest admit and split wait, setup, and hook into clean subcommands

## Goal

Promote host admission to a top-level `quest admit` command (eliminating the `admit` positional sentinel and manual `GATE_VALUES` mirror while leaving `quest gate <cmd>` untouched), split `quest wait` and `quest setup` into real subcommands, unify `quest hook --harness claude|codex|agy` with safe upgrade migration for existing host hooks, and share one duration parser across all `--timeout` flags.

Non-goals: changing `quest gate <cmd>` invocation syntax or admission heuristics (replaced by [collapse-gate.md](/quest/m0/collapse-gate.md)).

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan`): ✅ extract top-level `quest admit [--try|--probe|--rank]`, split `quest wait` (`pr`, `land`, `decisions`) and `quest setup` (`install`, `status`, `remove`), unify `quest hook --harness claude|codex|agy`, and share `gateTimeout` duration parsing across every `--timeout` option while keeping `quest gate <cmd>` unchanged (rejected: keeping `quest gate admit` as a subcommand of `gate`; keeping flat flag-exclusion matrices on `setup` and `wait`).

Implementation:

- **Top-level `quest admit` & zero-drift `quest gate` (`packages/cli/src/commands/ci.ts`, `packages/cli/src/commands/arguments.ts`, `packages/core/src/wrappers.ts`)**:
  - Register `quest admit [--try | --probe | --rank <file|->]` (with real `quest admit --help` and hosting cached reviewer readiness from [coordinator-fleet-scheduling.md](/quest/m0/coordinator-fleet-scheduling.md) once landed).
  - Remove `--try`, `--probe`, and the `admit` sentinel from `quest gate` (`packages/cli/src/commands/ci.ts:33-105`), and derive `GATE_VALUES` (`packages/core/src/wrappers.ts:135`) directly from one shared option spec so adding a `quest gate` flag can never silently break `argumentBoundary()` or `runningTasks()`.
- **Clean subcommands for `quest wait` & unified `--timeout` (`packages/cli/src/commands/pr.ts`, `packages/cli/src/commands/arguments.ts`)**:
  - Replace mutually exclusive flags (`packages/cli/src/commands/pr.ts:58-80`) with `quest wait pr <pr> [--since <point>] [--timeout <duration>]`, `quest wait land <pr...> [--timeout <duration>]`, and `quest wait decisions [--timeout <duration>]`.
  - Replace `positiveSeconds` (`packages/cli/src/commands/arguments.ts:37-43`) with `gateTimeout` (supporting `ms`/`s`/`m`/`h`/`d` and bare seconds) so `quest wait --timeout 10m` works identically to `quest gate --timeout 10m`.
- **Clean subcommands for `quest setup` & unified `quest hook --harness` (`packages/cli/src/commands/install.ts`, `packages/cli/src/commands/agent.ts`, `packages/cli/src/quest/hooks.ts`)**:
  - Split `quest setup` into `quest setup [install]` (default, keeping `--host-metrics`/`--no-host-metrics`/`--reconfigure` and omitting flags already removed by [drop-transcript-forensics.md](/quest/m0/drop-transcript-forensics.md)), `quest setup status` (omitting `--probe` once [drop-quota-telemetry-and-codex-prober.md](/quest/m1/slim-quest/drop-quota-telemetry-and-codex-prober.md) lands), and `quest setup remove`, eliminating the manual option-exclusion check at `packages/cli/src/commands/install.ts:105-110`.
  - Replace `--codex`/`--agy` booleans in `quest setup`-written hook configs with `--harness <claude|codex|agy>` (default `claude`). To prevent breaking live hosts tracking `main` before `quest setup` reruns:
    - Keep `--codex` and `--agy` parsed as hidden legacy options in `quest hook` (forwarding to `--harness codex|agy`) until host automation migrates and reruns `quest setup`.
    - Update both `isOurs()` (for Claude/Codex) **and** `withNamedHook()` (`packages/cli/src/quest/hooks.ts:334-337`, which currently throws on any command other than `AGY_HOOK_COMMAND`) so `quest setup` seamlessly migrates legacy `quest hook --agy` entries instead of failing.
  - Keep `resumeHolds()` scoped to harnesses whose session process is trackable (`claude`, `codex`): Antigravity sessions have `pid: null` (`callingSession()`), so `resumeHolds()` intentionally skips `process: null` holds.
- **Skills, docs & downstream follow-up**:
  - Update `packages/cli/assets/CONTEXT.md`, `packages/cli/assets/AGENTS.md`, `packages/cli/assets/skills/{run,yolo,afk,back,import,finish}.md` (skipping `advice.md`, deleted by [drop-review-courtroom-and-advise.md](/quest/m0/drop-review-courtroom-and-advise.md)), `docs/gate.md`, `docs/pull-requests.md`, and `docs/agents.md`.
  - Once landed, file a follow-up issue in `kixel-ai/dotfiles` to update downstream host-automation scripts and tests calling `quest setup`, `quest hook`, or `quest gate admit` (and once rolled out, drop the hidden `--codex`/`--agy` aliases in a follow-up cleanup).
- **Tests**: update and add tests in `packages/cli/test/` covering `quest admit`, `quest gate` option-boundary derivation, `quest wait {pr,land,decisions}` with duration `--timeout`, `quest setup {status,remove}`, `withNamedHook()` migrating legacy `quest hook --agy` without throwing, and hidden `--codex`/`--agy` compatibility forwarding to `--harness`.

## Related

- [Add fleet host probing, reviewer readiness, and routeCommand to quest next](/quest/m0/coordinator-fleet-scheduling.md) - reviewer readiness moves onto `quest admit --probe`
- [Split quest review subcommands, fix exit codes, and decouple engine from recorder](/quest/m1/cli-redesign/review-subcommands-and-engine-split.md) - drops `quest review --reviewers` in favor of `quest admit --probe`
- [Unify session identity across harnesses and simplify routing](/quest/m1/cli-redesign/session-identity-and-routing.md) - shared session resolver for `resumeHolds`
