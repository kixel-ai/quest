# [M] Fuzz quest hook shell parser differentially against bash and pwsh

## Goal

Build a deterministic, seeded `fast-check` differential grammar fuzzer that exercises `packages/core/src/command.ts` (`simpleCommands`, `unwrap`, `shellScript`) and `packages/cli/src/quest/rules.ts` (`broken`, `pinPush`, `reachedRoot`) against real `bash` (and `pwsh` when available / on Windows) to catch shell-parsing divergences that could bypass `PreToolUse` safety rules or false-positive on harmless commands.

Non-goals: executing real `git`, `gh`, `pkill`, or package managers (all guarded executables are shadowed by harmless recording stubs inside an isolated `.tmp/` sandbox `PATH` with zero network access), or fuzzing arbitrary non-shell tools.

## Plan

Decided 2026-12-29 (maintainer, `/quest-plan` after `VISION.md`/`AGENTS.md` audit):

- ✅ Pair `quest hook`'s 927-LOC `PreToolUse` enforcer (`packages/cli/src/quest/rules.ts`) and custom shell lexer (`packages/core/src/command.ts`) with a differential grammar fuzzer against real `bash`/`pwsh` so parsing quirks (quoting, ANSI-C `$'...'`, heredocs, wrappers, `cd`/`git -C`, command substitutions, PowerShell assignments) cannot silently create security bypasses.

### 1. Sandboxed stub-oracle harness (`packages/cli/test/rules-fuzz.test.ts`)

- Ensure `fast-check` is present in root `package.json` `devDependencies` (shared with [Model-check Quest's core state machines and add fast-check property suites](/quest/m1/verify-state-machines.md)).
- Create a hermetic `.tmp/` stub bin directory containing tiny executable shims for `git`, `gh`, `quest`, `pkill`, `killall`, `stress`, `stress-ng`, `npm`, `apt`, `brew`, `nix`, `pip`, etc. Each shim only appends `{ argv, cwd, QUEST_USER_ASKED }` as JSONL to a per-case trace file and exits `0`—never mutating any repo or touching the network.
- Execute generated command strings in a clean subshell (`bash --noprofile --norc -c`, plus `pwsh -NoProfile -NonInteractive -Command` on Windows or when `pwsh` is on `PATH`) with `PATH=<stubDir>:<minimalSystemBin>` and an isolated temp `cwd`.

### 2. Adversarial grammar generators & differential invariants

- Generate structured POSIX and PowerShell command lines combining:
  - Single/double quotes, backslash escapes, ANSI-C `$'...'`, PowerShell `@'...'@` here-strings, heredocs (`<<'EOF'`), comments (`#`, `<# ... #>`), line continuations, and CRLF endings.
  - Pipelines (`|`), lists (`&&`, `||`, `;`, newlines), subshells `(...)`, command substitutions `$(...)` / `` `...` ``, nested `sh -c` / `bash -c` / `pwsh -Command`, and wrappers (`env`, `sudo`, `direnv exec`, `xargs`, `quest gate`).
  - Directory shifts (`cd`, `Set-Location`, `git -C`, `quest --root`) into and out of a fixture Quest checkout.
  - Guarded payloads (`git push --force`, `git push origin main`, `git push --no-verify`, `git rebase`, `gh pr merge`, `gh pr edit --body`, `pkill`, `stress-ng`, `npm install -g`, `git clone ... /tmp/x`, `QUEST_USER_ASKED=1` / `$env:QUEST_USER_ASKED = '1';` placement) mixed with inert data strings (e.g., `echo 'git rebase'`, commit messages, `--help`).
- **Core differential oracle invariants:**
  1. **Zero false-negative bypasses:** If the real shell invokes any stub with an `(argv, cwd, QUEST_USER_ASKED)` tuple that violates a `RULES` guard (evaluated directly on the real executed argv without re-parsing), then `broken()` on the original command string MUST report that violation (excluding deliberate shell syntax errors where nothing ran).
  2. **Zero `pinPush` target drift:** Whenever `pinPush()` rewrites a command, executing the rewritten command in the real shell invokes `git push` with the exact expected explicit `refs/heads/<branch>:refs/heads/<branch>` refspec and never alters downstream chained commands.
  3. **Inert-data safety:** Commands where the real shell only runs `echo`/`printf` with guarded words as literal arguments produce zero `broken()` findings.
- Fix any genuine parser/rule bypasses uncovered by the fuzzer directly in `packages/core/src/command.ts` and `packages/cli/src/quest/rules.ts` with minimized regression cases.

### 3. CI tiering

- Run a fast, deterministic seeded batch (e.g., 200–300 shrunk cases, completing in a few seconds) inside `just gate` (`test-packages`) and optionally add a deeper `weekly` tier fuzz target in `quest.toml` (`cache = false`) for larger seed sweeps.

### Verification

- Run `just gate` on Linux and verify the PowerShell differential path on native Windows CI (`windows-test`).

## Related

- [Model-check Quest's core state machines and add fast-check property suites](/quest/m1/verify-state-machines.md) - shared `fast-check` setup and core state-machine verification
- [Enforce worktree isolation and external-org GitHub comment guards in quest hook](/quest/m1/hook-guard-shared-isolation-and-external-orgs.md) - adds `externalOrg` rule that the differential fuzzer covers
