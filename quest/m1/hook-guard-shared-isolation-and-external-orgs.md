# [S] Enforce worktree isolation and external-org GitHub comment guards in quest hook

## Goal

Turn two high-blast-radius prose rules into mechanical `PreToolUse` hook guards: (1) deny local T3 `delegate_task` calls that omit `isolation: "worktree"` (including `isolation: "shared"`) inside Quest checkouts (`packages/cli/src/quest/hooks/shared.ts`), and (2) deny unasked GitHub issue/PR comments and writes (via both `gh` and `quest pr`) targeting any repository owner outside the current checkout's `origin` owner and optional `authorizedOrgs` in `$XDG_CONFIG_HOME/quest/config.json`, unless prefixed with `QUEST_USER_ASKED=1` (`packages/cli/src/quest/rules.ts`).

Non-goals: hardcoding organization names (such as `kixelated`, `moq-dev`, `kixel-ai`) into the public `quest` CLI, blocking read-only `gh` or `quest pr status`/`view` commands, or changing remote `delegate_task` calls (`target.environmentId` set, which omit `isolation` per `/quest-yolo`).

## Plan

Decided 2026-12-29 (maintainer, `/quest-plan` after `VISION.md`/`AGENTS.md` audit):

- ✅ Guard external-org GitHub writes by defaulting to the current checkout's `origin` owner plus optional `authorizedOrgs` in `$XDG_CONFIG_HOME/quest/config.json`, denying comments/issues/PR writes on any other owner without `QUEST_USER_ASKED=1` (rejected: scraping owners from `AGENTS.md` prose; leaving external-org comment restrictions in prose only).
- ✅ Enforce separate-worktree delegation mechanically on local `delegate_task` calls in `delegationDenied()`.

### 1. Local `delegate_task` worktree isolation guard (`packages/cli/src/quest/hooks/shared.ts`)

- In `delegationDenied()` (`packages/cli/src/quest/hooks/shared.ts:44-55`), when inside a Quest checkout (`tree || questRoot(cwd) !== null`) and `target.environmentId` is absent (local delegation), require `input.isolation === "worktree"`.
- Deny omitted or `"shared"` `isolation` with a clear reason naming `isolation: "worktree"` (remote delegations with `target.environmentId` keep omitting `isolation` as documented in `packages/cli/assets/skills/yolo.md:10`).

### 2. External-org GitHub write guard (`packages/cli/src/quest/rules.ts`, `packages/cli/src/telemetry/telemetry-config.ts`)

- Extend `$XDG_CONFIG_HOME/quest/config.json` validation (shared via `packages/cli/src/sys/user-config.ts` / `telemetry-config.ts`) to accept optional `authorizedOrgs?: string[]` (array of non-empty GitHub owner strings, compared case-insensitively; fail loud on invalid config types).
- Add a new `RULES.externalOrg` entry (and include it in `ASKABLE` so `QUEST_USER_ASKED=1` / `$env:QUEST_USER_ASKED = '1';` overrides when the user explicitly asked) in `packages/cli/src/quest/rules.ts:46-70`, synced to `docs/context.md` and `docs/agents.md`.
- **Allowed owners:** the checkout's `origin` owner (`remoteRepository(readRemote(repo, "origin"))`, case-insensitive) union `authorizedOrgs` from `config.json`. Fork parents (`upstream` / `gh-resolved`) are **not** implicitly authorized: in a fork of `external/foo`, posting to `external/foo` requires `QUEST_USER_ASKED=1` unless `external` is in `authorizedOrgs`.
- **Target resolution for mutating `gh` commands** (`gh issue comment`, `gh issue create`, `gh pr comment`, `gh pr create`, `gh pr review`, and non-GET `gh api` calls targeting `repos/<owner>/<repo>/(issues|pulls)...`):
  1. Explicit `-R`/`--repo <owner>/<repo>`, API path `repos/<owner>/<repo>/...`, or positional `https://github.com/<owner>/<repo>/...` URL;
  2. Otherwise `GH_REPO` (from the command's env assignments or process `env`);
  3. Otherwise match `gh`'s own default-remote resolution in the command's checkout (`git config` remote carrying `gh-resolved = base`, then `upstream`, then `origin`) so an unasked `gh issue create` or `gh pr create` inside a `gh repo fork --clone` checkout of `external/foo` resolves `external` and is denied rather than mistakenly assumed to target `origin`.
- **Target resolution for mutating `quest pr` commands** (checked in `packages/cli/src/quest/rules.ts` alongside `questLandPick`, which already parses `quest` commands through wrappers):
  - For `quest pr comment`, `edit`, `decide`, `caused-by`, `ready`, `hold`, `release`, `land`, `park`, and `handoff`: extract any explicit GitHub PR URL (`https://github.com/<owner>/<repo>/pull/<n>`) from arguments and enforce the exact same allowed-owner check unless `QUEST_USER_ASKED=1` is present (allowing bare PR numbers in the current checkout so external `/quest-run` contributors working in a fork can still advance their own PR per `packages/cli/assets/skills/run.md:11`).
- Note for rollout: once a release containing this hook rolls out and Kixel hosts set `"authorizedOrgs": ["kixelated", "moq-dev", "kixel-ai"]` in `config.json` (via `kixel-ai/dotfiles`), remove the redundant prose line in root `AGENTS.md`.

### Verification

- Unit tests in `packages/cli/test/hooks-routing.test.ts` (local `delegate_task` with omitted/`"shared"`/`"worktree"` isolation vs remote `environmentId` + `tool_call` wrapper) and `packages/cli/test/rules.test.ts`:
  - Same-owner pass, `authorizedOrgs` pass, and malformed `authorizedOrgs` fail-loud.
  - Foreign-owner `gh issue/pr comment`, `gh issue/pr create`, `gh pr review`, `gh api` comment/issue mutations, and `quest pr comment`/`edit`/`decide`/`hold`/`land` with a foreign PR URL denied in Bash and PowerShell unless `QUEST_USER_ASKED=1`.
  - Fork checkout with `upstream` or `gh-resolved = base` pointing to `external/foo` (and `GH_REPO=external/foo`) denies bare `gh issue create` / `gh pr create` / `gh pr comment` without `QUEST_USER_ASKED=1`, while allowing when `external` is in `authorizedOrgs`.
  - Read-only `gh issue view`, `gh api` GET, and `quest pr status`/`view` pass.
- Verify `packages/cli/test/skills.test.ts` (`docs/context.md` sync) and run `just gate`.

## Related

- [Fuzz quest hook shell parser differentially against bash and pwsh](/quest/m1/fuzz-hook-shell-parser.md) - fuzzes `PreToolUse` rule enforcement including this guard
