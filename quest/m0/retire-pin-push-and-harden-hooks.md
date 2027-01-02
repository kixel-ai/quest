# [M] Retire pinPush command rewriting and fix hook parser, sleepPoll, and SessionEnd bugs

## Goal

Shrink and harden the agent hook surface (now >10k LOC prod + tests) by retiring `pinPush` shell command rewriting (introduced for leading pushes in `#2500` and extended to chained pushes in `#3044`) back to uniform deny-only explicit-refspec checks across every harness (newly refusing leading bare pushes on Antigravity as well as Claude/Codex, and eliminating live command-corruption and `--` flag-stripping bugs), while keeping `packages/cli/src/quest/directory.ts` intact for hook directory tracking and fixing every verified hook regression and bypass:

- Delete `pinPush()`, `pins()`, `pinCandidate()`, `safePrefix()`, and the `updatedInput` push-rewrite path from `rules.ts`, `dispatch.ts`, `claude.ts`, and `codex.ts` (keeping `directory.ts` and its `INSTRUCTIONS` entry, which `reachedRoot`, `tempClone`, `git -C`, `command-input.ts`, and `github-writes.ts` depend on, and keeping `codexRoute()`'s constant `echo` interception from `#3150`), eliminating duplicate `git` spawns on every `PreToolUse` in `dispatch.ts:144,159`.
- Update `docs/agents.md:130-136` and `docs/context.md:30` (and its source in `packages/cli/assets/` if referenced) so docs accurately describe deny-only explicit-refspec enforcement rather than claiming the hook rewrites `git push`.
- Fix `unwrap()` (`packages/core/src/wrappers.ts:28,31,148-174`) so `env -C/--chdir`, `sudo -D/--chdir`, and `bun -C/--cwd` do not bypass `tempClone` or drop `reachedRoot` to `null` (which currently bypasses all PreToolUse guards when run from `/tmp` targeting a Quest repo).
- Fix `sleepPoll` bypasses (`packages/cli/src/quest/rules.ts:1044-1089`): GNU `sleep -- 10`, `+10`, `1e2`, `10.`, and PowerShell `Start-Sleep` unconditional `args[++i]` consumption (`Start-Sleep -Verbose 10`, `Start-Sleep -Seconds 0 -Milliseconds 10000`).
- Close `#3144`: catch `nix-env -i` / `-iA` / `--install` in `RULES.globalInstall` (`packages/cli/src/quest/rules.ts:624-626`) so the prose rule in `packages/cli/assets/context/nix.md` has a mechanical counterpart.
- Fix `#3150`: let `quest records route --help` / `-h` pass in `codexRoute()` (`packages/cli/src/quest/hooks/codex.ts:95`, matching `claudeRoute()`).
- Fix `#3133`'s non-Quest regression (`packages/cli/src/quest/hooks/dispatch.ts:54-62,220-227`): move `saveSessionStart()` *after* `questRoot(value.cwd) !== null` and move the missing-transcript check inside `queue()` (only after `questRoot`, `origin`, and `ingestTarget` pass) so non-Quest and telemetry-disabled Claude sessions neither write `$XDG_STATE_HOME/quest/session-start/` markers nor crash with `TranscriptNotFoundError` (exit 1) on `SessionEnd`.

Non-goals: deleting `packages/cli/src/quest/directory.ts`, adding new `PreToolUse` guards (any future guard requires a recorded failure baseline and transcript refusal dry-run before planning), or changing `codexRoute()`'s routing interception.

## Plan

Decided 2027-01-02 (maintainer, `/quest-plan` PR audit): ✅ retire `pinPush` command rewriting (both `#2500`'s leading-push and `#3044`'s chained-push rewrites) back to uniform deny-only explicit-refspec checks across every harness while fixing `wrappers.ts`, `sleepPoll`, `#3144` (`nix-env`), `#3150` (`--help`), and `#3133`'s non-Quest `SessionEnd` regression (rejected: keeping shell command rewriting and patching `pushed` token-span slicing + `--` preservation). Explicitly weighing `#3029`/`#3044`'s 145 explicit-refspec denials in 14 days (on chained/non-leading pushes) and the new refusal of leading bare pushes across all harnesses (including Antigravity, where `pins()` previously permitted a single leading push) against live command-corruption (`QUEST_FOO="a push b" git push origin feat` dropping `git push` with an unclosed quote), `--` flag-stripping (`git push -- -foo feat`), duplicate per-hook `git` spawns, and the >10k-LOC bash-emulator maintenance tax, the maintainer chose uniform deny-only enforcement (with actionable refusal text telling the agent the exact `refs/heads/<branch>:refs/heads/<branch>` form to run) over mutating shell commands in-flight.

- **Retire `pinPush` rewriting while keeping `directory.ts`:**
  - Remove `pinPush()`, `pins()`, `pinCandidate()`, `safePrefix()`, `pushed` regex rewriting, and the `updatedInput` push-rewrite path from `rules.ts`, `dispatch.ts`, `claude.ts`, and `codex.ts` (keep `packages/cli/src/quest/directory.ts` and its `INSTRUCTIONS` entry untouched, and keep `codexRoute()`'s constant `echo` interception from `#3150`).
  - Keep explicit-refspec enforcement deny-only for both leading and chained `git push` (refusing bare `git push` / `git push origin feat` with clear refusal guidance naming the explicit `refs/heads/...` refspec).
  - Update `docs/agents.md:130-136` and `docs/context.md:30` (and its source if applicable) to reflect deny-only explicit-refspec checks instead of automatic push rewriting.
- **Fix wrapper directory & root resolution (`packages/core/src/wrappers.ts` + `directory.ts` + `rules.ts`):**
  - Preserve target working directories from `env -C/--chdir`, `sudo -D/--chdir`, `bun -C/--cwd`, and `git -C` in `wrappers.ts` / `directory.ts` so `env -C <quest-repo> git push --force ...` run from `/tmp` evaluates inside `<quest-repo>`, and `env -C /tmp git clone ... .` is still caught by `tempClone`.
- **Harden `sleepPoll`, `globalInstall`, and `codexRoute`:**
  - Handle `--` end-of-options, leading `+`, scientific notation (`1e2`), and trailing decimal (`10.`) in GNU `sleep` parsing (`rules.ts:1049-1055`).
  - Fix PowerShell `Start-Sleep` flag parsing (`rules.ts:1066-1079`) to only consume the next argument for value-taking flags (`-Seconds`, `-Milliseconds`, `-Duration`) and inspect all flags rather than returning on the first `0`.
  - Add `nix-env` install flags (`-i`, `-iA`, `--install`, `nix profile install`) to `RULES.globalInstall` (`#3144`).
  - Skip `--help`/`-h` in `codexRoute()` (`packages/cli/src/quest/hooks/codex.ts:95`) to match `claudeRoute()`.
- **Fix `#3133`'s `SessionStart`/`SessionEnd` scope (`packages/cli/src/quest/hooks/dispatch.ts`):**
  - Guard `saveSessionStart()` behind `root !== null` (keeping `lifecycleNotice` visible when inside a Quest repo).
  - Run `transcriptStart()` only inside `queue()` once `questRoot`, `origin`, and `ingestTarget` confirm telemetry applies, updating `packages/cli/test/hooks-claude-mcp.test.ts:51-59` to assert non-Quest / telemetry-disabled `SessionEnd` with a missing transcript exits cleanly with `""`.
- **Governance & verification:**
  - Editing `wrappers.ts`, `rules.ts`, `hooks/`, and `docs/context.md` trips `agent_rules` and requires a maintainer `--pick`.
  - Add regression tests for every bug above (`env -C` guard bypass, `sleep -- 10` / `Start-Sleep -Verbose 10`, `nix-env -iA`, `codexRoute --help`, non-Quest `SessionStart`/`SessionEnd`).
  - Run `just gate`.

## Closes

- [kixel-ai/quest#3144](https://github.com/kixel-ai/quest/issues/3144) - hooks: global-install guard misses `nix-env` profile installs
