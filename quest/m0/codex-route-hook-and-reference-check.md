# [S] Intercept Codex routing calls outside referenced checkouts and warn on missing Quests lines

## Goal

Ensure `quest hook --harness codex` intercepts `quest records route` even when `questRoot(cwd) === null` (matching Claude's parity) and parses routing invocations via structured command parsing (`simpleCommands`, `unwrap`, `programName`, `questCommand`) rather than a narrow leading regex so `--root <dir>`, `--root=<dir>`, and explicit binary paths are intercepted too. Make `quest check` warn when a repository with `quest/README.md` or `quest.toml` is missing a `Quests:` / `quest context` reference line in `AGENTS.md`/`CLAUDE.md`, surface that missing-reference skip in the hook's own confirmation when a Codex worker routes inside such a checkout, and verify live in a T3 Codex worker that `PreToolUse` fires on both referenced and unreferenced checkouts.

Non-goals: expanding `questRoot()` to treat any `quest/` directory as opt-in; adding hook-event telemetry capture, an unverified route fallback, or a live hook-firing probe in `quest setup status` (deleted in `bcc5360f3` / `#2503`); changing `quest records route --harness codex`'s fail-closed `/hooks` error (which only fires when the hook did not intercept the call); editing downstream repositories such as `moq-dev/demos`.

## Plan

Decided 2027-01-01 (orchestrator, `/quest-import` triage of [kixel-ai/quest#3068](https://github.com/kixel-ai/quest/issues/3068)): ✅ move `codexRoute()` outside `if (inside)` and parse routing calls structurally, warn in `quest check` on `quest/README.md` or `quest.toml` repos missing a `Quests:` reference line (and note the skip in `codexRoute()`'s confirmation inside such a checkout), and require a live T3 Codex worker check (rejected: expanding `questRoot()` to treat any `quest/` dir as opt-in, which would surprise uninitialized or uninstalled repos; adding hook-event telemetry capture, unverified route fallback, or a live hook probe in `quest setup status`, which was deliberately removed in `bcc5360f3`; blaming a missing `Quests:` line in `packages/cli/src/commands/records/route.ts`, which would misdiagnose untrusted `/hooks` once `codexRoute()` runs outside `if (inside)`).

- **Intercept Codex routing calls outside `if (inside)` (`packages/cli/src/quest/hooks/dispatch.ts:138-159`):**
  - Today, `claudeRoute(value)` runs at `dispatch.ts:158` regardless of `inside = questRoot(value.cwd) !== null`, whereas `codexRoute(...)` runs only inside `if (inside)` (`dispatch.ts:138-155`), returning `respond(undefined)` whenever `questRoot(value.cwd) === null` (such as a Quest checkout whose `AGENTS.md` is missing the `Quests:` reference line, or a `quest --root <dir> records route` call from outside any checkout).
  - Run `codexRoute(...)` on `PreToolUse` shell tool calls (`Bash` or `PowerShell` with `typeof value.tool_input.command === "string"`) even when `!inside`, matching `claudeRoute(value)` parity.
  - Keep the existing `inside` `pinPush` handling intact: when `inside` and `pinned` is non-null, keep denying commands that combine `git push` with a routing call (`routeCalls(pinned.command, syntax).length`).
  - When `!inside` and `checkoutRoot(value.cwd)` holds `quest/README.md` or `quest.toml`, have `codexRoute()`'s rewritten confirmation command explicitly note that routing was recorded but session records and hooks skip this repository until `quest init` adds the `Quests:` reference line (because `queue()` in `packages/cli/src/telemetry/queue.ts:131` still skips sessions when `questRoot(cwd) === null`). Keep plain `echo 'Quest recorded session routing.'` when `inside` or outside a Quest checkout.
- **Parse `quest records route` structurally in `codexRoute()` (`packages/cli/src/quest/hooks/codex.ts:58-89`):**
  - Replace the narrow leading regex (`/^[ \t]*(?:bun[ \t]+run[ \t]+--silent[ \t]+)?quest[ \t]+records[ \t]+route\b/`) with structured parsing using `simpleCommands(command, syntax)` (`@kixel-ai/quest-core/command`) and `unwrap`, `programName`, `questCommand`, `shellScript`, `shellScriptSyntax` (`@kixel-ai/quest-core/wrappers`), mirroring `routeCalls()` in `packages/cli/src/quest/hooks/claude.ts:87-101`.
  - Support `quest --root <dir> records route ...`, `quest --root=<dir> records route ...`, `bun run --silent quest ... records route ...`, and explicit binary paths (such as `/home/user/.nix-profile/bin/quest`, `~/.nix-profile/bin/quest`, or `quest.exe`), passing only the arguments after `records route` to `routeCommand()`.
  - Preserve `codexRoute()`'s fail-closed single-literal-command security invariant:
    - Do not intercept unrelated commands (e.g. `echo quest records route`).
    - Deny any command that contains a `quest records route` invocation combined with extra commands, pipelines, lists, redirections, `sh -c` scripts, command substitutions, variable expansions, double-quoted expansions, or unquoted/concatenated shell metacharacters, so shell syntax and checkout code never run under `permissionDecision: "allow"`.
    - Keep `quest records route --help` denied (via `routeCommand().helpOption(false).exitOverride()`) and preserve all existing invalid-argument denials in `packages/cli/test/hooks-routing.test.ts:199-256`.
- **Warn in `quest check` when a Quest repo lacks a `Quests:` reference line (`packages/cli/src/quest/setup.ts:227-243`, `packages/cli/src/commands/check.ts:71-82`):**
  - Keep `questRoot()` (`packages/cli/src/quest/rules.ts:96-101`) opt-in semantics unchanged and keep `referenceFindings()` failing `quest check` when installed skill stubs exist without `referenced(repo)`.
  - Also detect checkouts with `quest/README.md` or `quest.toml` (even without `.agents/skills` or `.claude/skills` stubs) where `referenced(repo)` is `false`, and emit a clear warning in `quest check` (beside `manifestWarnings` in `packages/cli/src/commands/check.ts:81`, so `quest uninstall`, which preserves `quest/README.md`, and bare quest-tree fixtures warn without breaking exit 0).
- **Update docs for the widened behavior:**
  - Update `docs/routing.md:185` so it no longer tells Codex briefs to stick to a bare `quest records route` prefix now that `--root` and explicit binary paths are supported (while still noting single-call literal arguments).
  - Update `docs/quest-log.md:427-429` so it documents the new `quest check` warning when `quest/README.md` or `quest.toml` is present without skill stubs or a `Quests:` reference line.
- **Live T3 Codex worker verification (required before marking PR ready):**
  - Run a live check in a T3 Codex worker against both a `referencesQuest === true` checkout and a `referencesQuest === false` checkout (checking for any `CODEX_HOME`, `hooks.json` path, or `/bin/bash -lc` / Nix bash wrapper quirk) and record the observed result in `## Validation`.
  - If the live probe reveals an additional Codex/T3 runtime cause beyond `dispatch.ts` / `codex.ts`, fix it within this PR or file a verified follow-up issue if outside this repo.
- **Maintainer approval & out-of-scope follow-up:**
  - Editing `packages/cli/src/quest/hooks/` (and `packages/cli/src/quest/rules.ts`, if touched) matches `INSTRUCTIONS` in `packages/core/src/paths.ts:141-142`, triggering `agent_rules`; the implementing PR will require a maintainer `--pick`.
  - Note out-of-scope follow-up in `moq-dev/demos`: its `AGENTS.md` is missing the `Quests:` reference line (do not edit downstream repos from this PR; file an issue there if still missing).
- **Proof & verification:**
  - Extend `packages/cli/test/hooks-routing.test.ts` covering `codexRoute()` when `questRoot(cwd) === null` (both an unreferenced Quest checkout — asserting the missing-reference skip notice in `updatedInput.command` — and outside any Quest checkout), `--root <dir>` / `--root=<dir>`, explicit binary paths, `bun run --silent quest`, PowerShell syntax on Windows, and fail-closed denials for chained commands, pipes, `sh -c`, substitutions, and double-quoted args.
  - Extend `packages/cli/test/landed.test.ts` / `packages/cli/test/init.test.ts` for `quest check` warning when `quest/README.md` or `quest.toml` exists without stubs or a `Quests:` line, while preserving hard failure when stubs exist and exit 0 after `quest uninstall`.
  - Record live T3 Codex worker verification results in `## Validation` and run `just gate`.

## Closes

- [#3068](https://github.com/kixel-ai/quest/issues/3068) - Codex PreToolUse hook misses `quest records route` outside referenced checkouts and `quest check` misses unreferenced Quest repos

## Related

- [Harden hook shell and gh parsers](/quest/m0/harden-hook-shell-and-gh-parsers.md) - touches `packages/core/src/command.ts`, `packages/core/src/wrappers.ts`, and `packages/cli/src/quest/hooks/claude.ts`
- [Replace shell prose rules with mechanical hooks and rewrite chained git push](/quest/m0/chained-pin-push-and-sleep-poll-hook.md) - overlaps `packages/cli/src/quest/hooks/dispatch.ts:146-160` (`pinPush` and routing block)
- [Guard quest branch deletion and worktree removal before they lose work](/quest/m0/guard-branch-and-worktree-cleanup.md) - also edits `packages/cli/src/quest/hooks/dispatch.ts`
