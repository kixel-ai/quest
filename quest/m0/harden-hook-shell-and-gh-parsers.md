# [M] Close PreToolUse hook bypasses by unifying the shell scanner and subcommand-typed gh parser

## Goal

Close every verified shell-grammar, wrapper-unwrapping, and `gh` flag-parsing bypass in `@kixel-ai/quest-core/command`, `@kixel-ai/quest-core/wrappers`, `packages/cli/src/quest/github-writes.ts`, and `packages/cli/src/quest/rules.ts` by replacing the split scanner and six hand-rolled `gh` scanners with one recursive-descent shell scanner and one declarative per-subcommand `gh` flag table, proven by adversarial differential fuzzing against real Bash and PowerShell.

Non-goals: policing arbitrary HTTP clients (`curl`, scripts) inside `quest hook` (hard org/PR write boundaries move to host-scoped tokens), or changing public CLI flags.

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ close all verified PreToolUse hook bypasses by unifying the shell scanner and subcommand-typed `gh` parser alongside expanded differential fuzzing (rejected: stacking one-off regex patches on top of the six existing `gh` scanners and dual `readCommands`/`closing` loops).

- **Unify `readCommands` and `closing` in `packages/core/src/command.ts`:**
  - Replace greedy redirection scanning (`/[<>&|-]/` at `command.ts:474`, which consumes `2>&-`, `>&-`, `<&-` as 3-char operators and then eats the command name via `target()`, bypassing every hook rule on `2>&- git push --force` / `>&- gh pr merge 1` / `<&- pkill bun`, and breaking `<-file`) with an explicit POSIX redirection operator grammar (`<<-`, `<<<`, `<<`, `>&`, `<&`, `>>`, `>|`, `<>`, `&>`, `>`, `<`) that handles close-FD (`-`) without consuming the next word as a filename.
  - Eliminate the duplicated scanner in `closing()` (`command.ts:500-564`) by sharing one recursive-descent scanner across `readCommands`, `$(...)`, `` `...` ``, `$((...))`, double quotes, and heredocs—fixing backticks inside double quotes inside `$(...)` (`echo $(echo "\`echo " ) # "\`"; gh pr merge 1)`) and adding `time`/`coproc` to `COMMAND` (`command.ts:496`).
- **Fix wrapper and shell-flag unwrapping in `packages/core/src/wrappers.ts`:**
  - Handle POSIX `+e`/`+x` options (`bash +e -c '...'`), boolean `-c` taking the first operand after all options (`bash -c -e '...'`, `sh -c -- '...'`), `env -S` / `env --split-string=...`, leading `bun` flags before `run` (`bun --silent run quest ...`), PowerShell unique flag prefixes and colon attachment (`pwsh -com '...'`, `pwsh -c:'...'`), and `cmd /c"..."`.
- **Replace the 6 ad-hoc `gh` scanners with one declarative subcommand flag table (`packages/cli/src/quest/github-writes.ts` and `packages/cli/src/quest/rules.ts`):**
  - Derive each subcommand's boolean vs value-taking flag table directly from `gh <command> --help` (`api`, `pr merge`, `pr edit`, `pr comment`, `run view`, etc.)—fixing `parseGhArguments` (`github-writes.ts:136`) treating boolean `gh pr merge` flags (`-m` / `-r` / `-a`) as value-taking while preserving value-taking `gh api -p` (`--preview`; `--paginate` has no short form).
  - Collapse `ghJobLogs`, `mergeDisableAuto`, `ghLandPick`, `postsDecision`, `ghIgnoresStdin`, and `ghPrEdit` onto that single subcommand-dispatched parser (also fixing `-l`/`-p`/`-r` false positives in `ghPrEdit` at `rules.ts:973-997` and PowerShell `runsNothing` `+10` false skip at `rules.ts:552-555`).
  - Fix `help()` (`rules.ts:521,529,1058`) so `-h`/`--help` passed as an option value (`gh pr merge 1 --body -h`, `git push --push-option -h --force origin main`) never skips rule checks.
  - Fail closed when `apiGraphqlText` (`rules.ts:721-738`) or `postsDecision` (`rules.ts:881-902`) references a file (`@file`, `-F`) that does not exist yet (closing same-command `printf ... > q.gql && gh api graphql -F query=@q.gql` bypasses), and cover `gh api graphql` mutations in `externalGhWrite` (`github-writes.ts:191-199`).
- **Proof & verification:**
  - Extend `packages/cli/test/shell-grammar.ts` and `packages/cli/test/shell-differential.test.ts` to fuzz close-FD redirections, nested backticks-in-quotes-in-`$(...)`, `time case`, wrapper flags (`bash +e -c`, `bash -c --`, `env -S`, `bun --silent run`, `pwsh -com`, `cmd /c"..."`), and `-h` option values against real Bash and PowerShell.
  - Add a `fast-check` property test over random `gh` subcommand short/long flag permutations verifying `parseGhArguments` and every `gh` rule against an independent subcommand flag-table oracle.
  - Run `just gate`.
