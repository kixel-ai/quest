# [S] Fix Windows PowerShell hooks, in-place CRLF parsing, and Codex shim discovery

## Goal

Fix the native Windows hook gaps where Quest's `PreToolUse` safety rules, `--claude-session` routing, and Codex hook diagnostics currently fail or silently skip commands:

- **Claude Code `PowerShell` tool & Codex native Windows PowerShell:** `packages/cli/src/quest/skills.ts` already pre-approves `PowerShell(quest skill ...)` and [`docs/windows.md`](/docs/windows.md) supports native Windows PowerShell for both Claude Code and Codex (whose shell hook matches as `Bash`). Today `CLAUDE_HOOKS`, `shellCall()`, `pinPush()`, and `claudeRoute()` match only `Bash` (and `run_command`), skipping Claude Code `PowerShell` tool calls completely and mangling Windows backslashes and override hints on Codex.
- **CRLF and Windows path parsing:** `simpleCommands()` (`packages/core/src/command.ts`) splits lines only on `\n` (attaching `\r` to the last token of CRLF lines and breaking rules such as `--no-verify` and `rebase`) and eats unquoted `\` path separators in PowerShell commands (`cd C:\Users\...`, `git -C D:\...`); `programName()` (`packages/core/src/wrappers.ts`) does not lowercase stripped `.exe`/`.cmd` names (`GIT.EXE`), and `within()` (`packages/cli/src/quest/rules.ts`) does not normalize `\`.
- **Windows Codex `.cmd` shims & `\\?\` paths:** `listHooks()` (`packages/cli/src/quest/codex-hooks.ts`) spawns bare `"codex"` (failing with `ENOENT` on npm/pnpm `.cmd` shims), and `samePath()` compares `realpathSync()` case-sensitively without stripping Windows `\\?\` extended-length prefixes emitted by Rust's `std::fs::canonicalize()`.

Non-goals: editing `packages/cli/assets/` rules or skills, recursive `cmd /c` / `pwsh -Command` sub-shell unwrapping, or implementing a full PowerShell AST parser.

## Hosts

- windows - verify Claude Code `PowerShell` and Codex native Windows hooks, CRLF scripts, `.cmd` Codex shims, and `\\?\` path canonicalization

## Plan

1. **Enforce `PreToolUse` rules and routing on native Windows PowerShell (`packages/cli/src/quest/hooks/claude.ts`, `packages/cli/src/quest/hooks/dispatch.ts`, `packages/cli/src/quest/rules.ts`):**
   - Extend `CLAUDE_HOOKS`'s `PreToolUse` matcher to `Bash|PowerShell|AskUserQuestion|${CLAUDE_DELEGATE}` so every `PreToolUse` rule applies on `PowerShell` with full parity with `Bash` (settled with maintainer).
   - Derive `syntax: "posix" | "powershell"` from `(tool, harness, platform)`: `"powershell"` for `tool === "PowerShell"` and for `harness === "codex" && platform === "win32"`, `"posix"` otherwise; thread `syntax` through `shellCall()`, `reachedRoot()`, `broken()`, `shell()`, and `pinPush()`.
   - Run `pinPush()` for both `Bash` and `PowerShell` (matching `git(?:\.exe)?` case-insensitively in `LEADING_PUSH`).
   - In `claudeRoute()`, handle both `"PowerShell"` and `"Bash"`, escaping `--claude-session` with PowerShell single-quote doubling (`''`) for `"PowerShell"` and POSIX `'\''` for `"Bash"`.
   - Accept PowerShell `$env:QUEST_USER_ASKED = '1'` / `"1"` / `1` on the single immediately preceding statement before an askable command (clearing it right after that command so a second askable command on the same line is still denied), and render both `ASKED` and `RULES.ghJobLogs` (`packages/cli/src/quest/rules.ts`) from one shell-aware override-hint helper.

2. **Fix in-place CRLF handling, PowerShell tokenization, and path/name normalization (`packages/core/src/command.ts`, `packages/core/src/wrappers.ts`, `packages/cli/src/quest/rules.ts`):**
   - In `packages/core/src/command.ts`, handle `\r\n` strictly **in place** without mutating the input string before indexing so `SimpleCommand.end` stays exact in original string coordinates for `claudeRoute()` and `pinPush()` rewrites (skip `\r` before `\n`, handle `\\\r\n` continuations, and strip trailing `\r` when matching heredoc delimiters in `skipBodies()` and `closing()`).
   - Add an optional `syntax: "posix" | "powershell"` parameter to `simpleCommands()` (default `"posix"`): in `"powershell"` mode, treat backtick `` ` `` as escape, `''` inside single quotes as literal `'`, and `\` as a literal path separator so `cd C:\Users\dev\repo` and `git -C D:\work\repo push` stay intact.
   - Lowercase the stripped executable name in `programName()` (`packages/core/src/wrappers.ts`), and normalize `\` to `/` in `within()` (`packages/cli/src/quest/rules.ts`).

3. **Fix Windows Codex `.cmd` shim execution and `\\?\` path matching (`packages/cli/src/quest/codex-hooks.ts`):**
   - In `listHooks()`, resolve `"codex"` via `which("codex", env)` (failing with `"codex is not on PATH"` when absent), unwrap npm/pnpm `.cmd` shims via `directProgram()` (falling back to `programCommand()`), and pass `programEnvironment(env)` and `windowsHide: true` to `spawn()`.
   - In `samePath()`, use `realpathSync.native` (falling back to `realpathSync`), strip leading Windows `\\?\` (and `\\?\UNC\` -> `\\`) prefixes, and compare case-insensitively on `win32`.

4. **Verification:**
   - Add unit tests in `packages/core/test/command.test.ts` (in-place CRLF `end` offsets, CRLF heredocs/continuations, PowerShell backslash/backtick/single-quote parsing), `packages/cli/test/rules.test.ts` & `packages/cli/test/hooks.test.ts` (Claude `PowerShell` denials/routing/pinPush, Codex `Bash` on `win32`, multiline CRLF `claudeRoute`/`pinPush` offsets, single-command `$env:QUEST_USER_ASKED='1'` scoping, shell-aware `ASKED` and `ghJobLogs` hints, `GIT.EXE`), and `packages/cli/test/codex-hooks.test.ts` (`\\?\` + case-insensitive `samePath`, `.cmd` shim resolution).
   - Run `just check` and `just test`.

## Related

- [`agent-aware-setup-and-telemetry.md`](/quest/m1/oss-adoption/agent-aware-setup-and-telemetry.md) - touches `quest setup` hook installation and settings management
