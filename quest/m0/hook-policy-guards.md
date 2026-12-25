# [S] Enforce push --no-verify, max-effort, global-install, and temp-clone guards in quest hook

## Goal

`quest hook` denies `git push --no-verify`, `max`-effort delegation, global package installs, and clones into system temp directories on Claude Code, Codex and Antigravity, with `QUEST_USER_ASKED=1` as the way through for shell commands.

Non-goals: hardcoding personal workspace allowlists (such as `~/work` or `D:\src`) into the public zero-config CLI, or adding an override for `max`-effort delegation.

## Plan

- Maintainer (2026-12-24): ✅ Plan [S] with system-temp clone guard only — quest hook denies git push --no-verify, max-effort delegation, global package installs, and clones into system temp dirs across Claude Code, Codex, and Antigravity with QUEST_USER_ASKED=1 shell override (rejected: hardcoding ~/work and D:\src allowlist into public zero-config CLI; dropping clone guard; closing).

Implementation:

- **Shell guards (`packages/cli/src/quest/rules.ts`)**:
  - Add `RULES` entries for `--no-verify` pushes, global package installs, and system-temp clones, each with `QUEST_USER_ASKED=1` as an agent-settable friction/nudge override matching `rewrite` and `ghJobLogs` (not hard authorization). Shell guards apply only in repositories using Quest (`questRoot(cwd) !== null` at `packages/cli/src/quest/hooks.ts:527,613`).
  - Keep checks inside `shell()`, `git()`, and `push()` (`packages/cli/src/quest/rules.ts:212,304,323`) using the existing parsed `argv` loop (`simpleCommands`, `unwrap`, `shellScript`, `programName` from `@kixel-ai/quest-core`), without depending on `packages/core/src/command.ts` directly or adding new parser APIs to it.
  - **`git push --no-verify`**: in `push()`, deny `--no-verify` unless `asked` (do not deny `-n`, which is `--dry-run` on `git push`).
  - **Global package installs**: in `shell()`, deny `apt`/`apt-get` (`install`, `upgrade`, `dist-upgrade`, `full-upgrade`), `dnf` (`install`, `upgrade`), `brew` (`install`, `reinstall`, `upgrade`), `npm` (`install`/`i`/`add` with `-g`/`--global`/`--location=global`), `pip`/`pip3` (`install` with `--user`), and `nix profile` (`install`/`add`/`upgrade`) unless `asked` or `--help`/`-h` (allowing read-only subcommands and non-global installs). Point denials to the repo's Nix dev shell or `nix shell nixpkgs#<tool>`.
  - **System-temp clones**: in `git()`, handle `clone` unless `asked`, denying target paths in system temp directories (`/tmp`, `/var/tmp`, `/private/tmp`, `$TMPDIR`, `${TMPDIR}`, `$TEMP`, `$TMP`, `%TEMP%`, `%TMP%`, including when passed via `git -C <temp> clone ...` with an implicit destination). Point denials to the checkout's `.tmp/`.
- **Delegation `max`-effort guard (`packages/cli/src/quest/hooks.ts`, no override)**:
  - Refactor `delegationDenied` (`packages/cli/src/quest/hooks.ts:202`, called at `:520` for Claude Code/Codex and `:608` for Antigravity; `delegate_task` matchers already exist at `:77,98,116`) to return `string | null` so missing `providerInstanceId`/`model` and `max`-effort delegation each produce their own denial reason.
  - Check `target.options` for `"max"` on provider effort keys — `effort` (Claude / fx / muse), `reasoningEffort` (Codex), and `thought_level` (Antigravity) — whether `target.options` is an object or an array of `{ id, value }` entries.
  - Apply the `max`-effort guard to all local and remote `delegate_task` calls across Claude Code, Codex, and Antigravity in Quest repositories (`questRoot(cwd) !== null || existsSync(join(checkoutRoot(cwd), "quest", "README.md"))`) with no `QUEST_USER_ASKED=1` override, matching `effortLevel` (`packages/cli/src/commands/arguments.ts:14`) and `routeOptions` (`packages/cli/src/telemetry/route-command.ts:50`), while keeping the existing remote/Antigravity `providerInstanceId`/`model` guard scoped to `quest/README.md`.
- **Docs & tests**:
  - Sync `docs/context.md` with `CHECKED_CONTEXT` (`packages/cli/test/rules.test.ts:114` asserts exact equality with `${CONTEXT}\n${CHECKED_CONTEXT}`).
  - Cover the new shell guards (including `QUEST_USER_ASKED=1`, `--help`/read-only exemptions, `git push -n` allowed, non-temp clones allowed, and Antigravity `run_command`) in `packages/cli/test/rules.test.ts` and the `max`-effort delegation guard across all three harnesses in `packages/cli/test/hooks.test.ts`.
- **Downstream impact**:
  - `kixel-ai/dotfiles`' `quest/m0/prose-diet/drop-final-claude-lines-after-quest-hooks.md` waits on these guards; because the clone guard covers only system temp directories, `dotfiles` must keep its `~/work` / `D:\src` stray-clone line.

## Closes

- [#2463](https://github.com/kixel-ai/quest/issues/2463)

## Related

- [Eliminate quest hook session-injection and git-push self-blocks](/quest/m0/hook-self-blocks.md) - unbuilt half edits `push()` in `packages/cli/src/quest/rules.ts`
- [Retire quest implementer, relax question hooks, and guard CLI/doc and issue drift](/quest/m1/cli-hooks-drift-and-orphan-guards.md) - edits question-dialog rules in the same files
