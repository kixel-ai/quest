# Work with your agents

Open a repository that uses Quest in Claude Code or Codex. The binary carries the skills;
a repository installs only a stub per skill, so the installed version decides
what your agents follow. Claude Code's stub inlines `quest skill <name>` when
the skill is invoked; Codex's asks the agent to run it. Either way the skill
arrives with the guide sections and other skills it builds on, in one call:

| Skill | What it does |
| --- | --- |
| `quest-audit` | Audit commits and PRs landed since the last audit (`quest audit`), plan worthwhile long-term changes via `quest-plan`, and advance `refs/notes/quest-audit/<base>` with `quest audit mark` (even when clean). |
| `quest-brainstorm` | Review the current code and quest tree (or a focused topic) for missing product needs, deletions, state-of-the-art ideas, and bold spikes before planning. |
| `quest-plan` | Ask the questions that turn an idea into scoped quests, including recurring ones whose finishing PR creates the next run. Its first question offers to run `quest-brainstorm` on the goal first. |
| `quest-import` | Triage untagged GitHub issues, close low-value reports, fix small issues and plan larger keepers, advance the resulting PRs, then recheck until idle (maintainers only). Ask separately about each external or unconfirmed author’s issue. Add `afk` / `afk soon` to run under `quest-afk`. |
| `quest-start` | Claim a ready quest, complete it, and open a PR. |
| `quest-iterate` | Iterate on an open PR to settle its open decisions, fix CI and review findings, and push, or [checkpoint](pull-requests.md#checkpoint-unfinished-work) what it cannot finish. |
| `quest-review` | Review a PR's branch locally with the models its size seats, then mark it ready for review. |
| `quest-merge` | Queue a PR to land (maintainers only), running `quest-iterate` first when it needs work. |
| `quest-run` | Orchestrate a project from one session: start ready quests, auto-merge clean write-access and review-exempt bot PRs (pausing only for irreversible/high-blast-radius changes, dramatic changes in direction, external human PRs, open/disputed decisions including `AFK (unsure)`, or review locks; repos setting `[repo] decisions = "orchestrator"` let the coordinator settle non-physical decisions directly), and settle what quests and drafts wait on you, in a loop until only your decisions remain. Pass `afk` / `afk soon` to run under `quest-afk` from the start; remaining args such as `m0`, or `prs` to start none, narrow only which quests start; PR work covers every open PR, except those of another loop you say shares the repository and planning PRs another loop opened. |
| `quest-yolo` | Run `quest-run` with `/quest-start`, `/quest-iterate`, and `/quest-review` workers packed onto this machine and reachable T3 linked environments in placement order. Each round runs [`quest next --apply --hosts <host,...> --json`](pull-requests/next.md#apply-a-round) and launches the work it admitted. Loops started by AFK or given a quest filter drop `--apply`, so nothing excluded lands or starts. Other dispatches follow `fleet.ranked`, or the `--hosts` order for ad-hoc work, and move to the next host when one is busy or fails. A failed host, or one SSH cannot reach, gets at most one task, and only when no healthy host remains. Each remote host needs a version of Quest that supports `quest admit --probe` and `quest admit --try`. Questions and merges stay local. Arguments matching a linked environment's label limit which remote hosts join alongside local, `afk` / `afk soon` runs under `/quest-afk` from the start, and remaining arguments act as `quest-run`'s quest filter. |
| `quest-finish` | Wind down a `quest-run`: start no quests, let running agents finish, and still take ready PRs to merge. |
| `quest-afk` | Keep a session such as `quest-run`, `quest-yolo`, or `quest-import` going while you are away: makes decisions automatically and records each in the PR's `## Decisions`, auto-merges confident reversible PRs within the `Merge picks` rules, settles an online reviewer's lock once, and holds ready any PR carrying `AFK (unsure)` decisions (which `quest pr land` refuses) for `quest-back`. It waits for you on decisions a review flagged, `quest review accept`, PR closes, issue closes it would ask about, external comments, untrusted PRs lacking a security pass, teammates' stale claims, releases, and human-only actions; `afk soon` asks pending questions in one batch before you leave. |
| `quest-back` | End `quest-afk`, relitigate `AFK (unsure)` decisions on held ready PRs, list confident `AFK:` merges for spot-checks, settle queued blockers, and resume interactive mode, from [`quest next --back`](pull-requests.md#come-back-from-afk). |

Use `/quest-plan` in Claude Code or `$quest-plan` in Codex. Skills coordinate
within your agent session. A started quest stops at a pull request; merging is
a separate invocation, so you review every change.

To use Quest in your own repository, paste this into your agent:

```text
Follow https://github.com/kixel-ai/quest/blob/main/SETUP.md to set up Quest here.
```

The [getting started guide](getting-started.md) covers what happens next.

`quest context` prints the rules agents follow in every task with the checkout's
primary language packs and nested `AGENTS.md` index, `quest context <pack...>`
prints on-demand topic packs (`--list` lists them), `quest vision` prints the shared
engineering direction followed by the repository's optional root `VISION.md`, and `quest guide`
prints the quest format and workflow agents read before working on a quest outside a skill;
`quest guide prompting` prints one section.

Quest ships a shared [base vision](vision.md) for long-term engineering direction, and a repository's optional root
`VISION.md` adds to it and wins on conflict. `quest skill` appends both automatically for `audit`, `brainstorm`,
`import`, and `plan`, and `quest context` points agents to `quest vision` when weighing direction.

## Audit merged PRs

`quest audit` resolves the cutoff since the last audit and lists every commit and PR landed on the base branch since
then, checking `refs/notes/quest-audit/<base>` on `origin` first, then bootstrapping from the last merged
`quest-plan/audit-*` PR (preferring its `Audited-Through: <sha>` line), and falling back to the last 24 hours. Pass
`--since <ref|duration>` to override the cutoff or `--offline` to skip remote fetches and GitHub lookups.

When an audit finishes—whether it opened a `quest-plan/audit-*` PR or found nothing worth changing—run
`quest audit mark <sha> --pr <url>` or `quest audit mark <sha> --clean` to attach a watermark note to `<sha>` and push
`refs/notes/quest-audit/<base>` atomically, so the next run picks up cleanly without re-scanning already-audited commits.

## Configure your agent

`quest setup` configures your own Claude Code, Codex, and Antigravity (`agy`)
settings for quest work, in every repository:

```sh
quest setup
```

Host metrics default off. Setup stays quiet about this preference when no ingest server is configured. On a configured host,
terminal setup asks about unset host metrics. Use `--reconfigure` to answer again.
Flags work with or without a terminal.

- `--host-metrics` and `--no-host-metrics` set host-wide consent in
  `$XDG_CONFIG_HOME/quest/config.json` for uploading this host's gated command
  runs and agent admission waits. Disabling removes pending host
  metrics and their local logs at once.

Explicit flags take effect before any prompt or hook change.

It sets Claude Code's `env.BASH_MAX_TIMEOUT_MS` and
`env.BASH_DEFAULT_TIMEOUT_MS` to 3300000, so a foreground command such as
`quest wait` or a gated build runs for up to 55 minutes, just under the 1h
prompt-cache TTL, without the agent passing a timeout or backgrounding it.

It also loads the rules once. The repository's `Quests: ` line has agents run
`quest context` before any work, which costs a turn and is summarized away
when the session compacts. Instead, `quest setup` installs a `SessionStart`
hook for Claude Code, Codex (startup, resume, clear, and compact), and
Antigravity (`agy`), `Stop` hooks for all three, `SubagentStop` and `SessionEnd`
hooks for Claude Code and Codex, plus a Claude Code `SubagentStart` hook, each
running `quest hook` (`--harness codex` / `--harness agy`). On session or
subagent start, `quest hook` adds `quest context` in a repository whose root
`AGENTS.md` or `CLAUDE.md` has the `Quests: ` line (or one naming
`` `quest context` ``), and nothing elsewhere (using `additionalContext` on
Claude Code/Codex and `injectSteps` on Antigravity). It also adds:

- primary language packs for manifests at the checkout root (`rust` for
  `Cargo.toml`, `ts` for `package.json` or `tsconfig.json`, `python` for
  `pyproject.toml`, `rattle` for `snek.toml`, and `nix` for `flake.nix`), in
  one hook output well under Claude Code's 10,000-character limit (Codex holds
  them in full via `additionalContextLimit`; agents print other packs with
  `quest context <pack>`);
- a compact one-line-per-file index of any tracked or unignored nested
  `AGENTS.md` files in the checkout via `git ls-files` (skipping gitignored
  paths, submodules, and symlinks, capped at 1,800 characters with zero
  per-edit hooks);
- repository decision-mode context when `quest.toml` sets
  `[repo] decisions = "orchestrator"`;
- Codex shell polling guidance (`yield_time_ms`), runaway-session rotation
  notices when flagged, and a warning when skill stubs have findings.

Quest loads no rule files itself: Claude Code reads `.claude/rules/`, and Codex
reads its own instruction files (`AGENTS.md` and overrides) from the project
root down to its working directory.

A new session's `SessionStart` (startup or clear) and a Claude Code
`SubagentStart` also record the GitHub repositories the checkout's `origin`
fetches from and pushes to, and its branch, under
`$XDG_STATE_HOME/quest/started` for as long as its transcript stays, so its
[record](telemetry/session-records.md) still names its repository and PR once
the checkout is deleted. Because Codex transcripts record only the starting
branch and `token-max` records no branch for Antigravity, Codex's `Stop` and
`SubagentStop` hooks and Antigravity's `Stop` hook also record each branch a
turn ends on, and `quest start` records the branch it claims for a lone Codex
or Antigravity session (only one of `CODEX_THREAD_ID` or
`ANTIGRAVITY_CONVERSATION_ID` set, without `CLAUDE_CODE_SESSION_ID`). The
record sender matches those branches to PRs too.

The rules a program can check are enforced instead of read. A `PreToolUse`
hook denies the following calls and explains why. It checks calls made in a
checkout with the `Quests: ` line, and shell commands made elsewhere that run
`git`, `gh`, or `quest` and enter or name such a checkout with `cd`, `git -C`,
or `quest --root`. It follows commands inside shell wrappers including
`pwsh -Command`, `powershell -c`, and `cmd /c`. On native Windows it reads
Claude Code's `PowerShell` tool, Codex's shell and Antigravity's `run_command`
as PowerShell, where `$env:QUEST_USER_ASKED = '1';` right
before one command replaces the `QUEST_USER_ASKED=1` prefix below:

- a T3 `delegate_task` call missing `target.providerInstanceId` or `target.model`
  when `target.environmentId` or `ANTIGRAVITY_CONVERSATION_ID` is set. This
  check applies wherever the checkout has `quest/README.md`, independently of
  the `Quests: ` line.
- a local T3 `delegate_task` call without `isolation: "worktree"` in a checkout
  with either `quest/README.md` or the `Quests: ` line. Remote calls with
  `target.environmentId` set can omit isolation.
- a T3 `delegate_task` call whose `target.options` set `effort`,
  `reasoningEffort`, or `thought_level` to `max`, in a checkout with either
  `quest/README.md` or the `Quests: ` line. Nothing overrides it; use a stronger
  model.
- a `git push` whose refspecs lack a `:`, except one that starts the command
  line and pushes the current branch (`git push`, `git push -u origin HEAD`) to
  its own name. Where the Quest hook is installed, Claude Code and Codex rewrite safe chained pushes in place,
  including a single literal existing-directory `cd` or `Set-Location` prefix.
  Antigravity continues to deny chained bare pushes. It is still denied when
  the branch tracks one of another name, or when `push.default` or the remote's
  own `push` or `mirror` setting could send it elsewhere. Every other harness and unrewritten command must include the explicit refspec;
- a POSIX `sleep` or PowerShell `Start-Sleep` (including the `sleep` alias) that
  totals 5 seconds or more, or any sleep in a `for`, `while`, or `until` loop.
  Use a blocking command, `quest wait`, or background the wait or gate and end
  the turn. Prefix with `QUEST_USER_ASKED=1` only when the user explicitly
  asked for the sleep;
- a push to the repository's default branch (`origin/HEAD`, or `main` when unset),
  by name, wildcard, bare `:`, `--delete`, `--all`, `--branches`, or `--mirror`,
  with the same `QUEST_USER_ASKED=1` way through as the next rule;
- a force-push, `git rebase`, or `git pull --rebase`, unless the command
  starts with `QUEST_USER_ASKED=1` because the user asked for it;
- `git push --no-verify`, a global package install (`apt`, `dnf`, `brew`,
  `npm -g`, `pip --user`, or `nix profile`), or a `git clone` or `gh repo clone`
  into a system temp directory such as `/tmp` or `$TMPDIR`, with the same
  `QUEST_USER_ASKED=1` way through;
- a GitHub issue or PR write outside the checkout's `origin` owner, unless
  the user asked for it (`QUEST_USER_ASKED=1`). To authorize other owners
  on this host, set `"authorizedOrgs": ["example", "example-labs"]` in
  `$XDG_CONFIG_HOME/quest/config.json` (defaults to `~/.config/quest/config.json`).
  Owner names are case-insensitive. For `gh`, the hook checks repository flags,
  positional URLs and REST issue and pull request paths, then `GH_REPO`, then
  the remote marked `gh-resolved = base`, `upstream`, or `origin`. A fork's
  parent gets no implicit permission. For `quest pr` writes the hook checks
  explicit PR URLs, leaving bare PR numbers available to fork contributors.
- [manual picks](pull-requests/own.md#what-only-a-person-may-land) with
  `quest pr land --pick` or `--allow-unreviewed`, direct merges with `--direct`, and `gh pr merge`;
- `quest review accept --user-asked`, `quest pr hold --interrupt-queue`,
  `quest pr decide --by maintainer`, `quest pr decide --settle <index>:<hash>` without
  `--by orchestrator`, and `quest pr decide --settle-afk --index <n>`;
- a comment opening with `Maintainer decision:` (including takeover and landing)
  posted by `quest pr comment`, `gh pr comment`, `gh issue comment`, or `gh api`
  from an argument, a file, or stdin. These overrides require the same
  `QUEST_USER_ASKED=1` prefix. Quest also checks its own commands inside
  agent sessions even when the hook is absent;
- killing processes by name with `pkill` or `killall`, which can hit sibling agents;
- loading the CPU with `stress` or `stress-ng`, which starves sibling agents;
- `gh run view --job` (or `-j`) with `--log` or `--log-failed`, which can drain
  the shared GitHub REST quota. Download the run archive once with
  `gh api repos/<owner>/<repo>/actions/runs/<id>/logs > run.zip` or use
  `gh run view <run-id> --log-failed`. Prefix with `QUEST_USER_ASKED=1` only
  when the user explicitly asks for one job's log.
- a `gh pr` or `gh issue` command whose `--body-file` (or `-F`) names a file
  while a here-document, here-string, or `<` redirects its stdin, which `gh`
  ignores. Pass `--body-file -` to post stdin.
- a `gh pr edit` command that passes `--body`, `--body-file`, `-b`, or `-F`,
  since it bypasses Quest's PR-body governance checks. Use `quest pr edit`, or
  the dedicated `quest pr decide`, `quest pr caused-by`, or `quest pr ready`
  commands. Prefix it with `QUEST_USER_ASKED=1` only when the user explicitly
  asked for the raw `gh` edit.
- a question dialog — Claude Code's `AskUserQuestion`, Codex's
  `request_user_input` or `request_user_input_async`, or Antigravity's
  `ask_question` — with a question of two or more options none of which starts
  or ends with `(Recommended)`. A yes/no question of fact, such as "Is the
  screen on?", needs no mark.
- a Codex question dialog from a delegate: a native child, or a session that
  saved its routing with `quest records route`. Nobody answers it, and the
  pending question keeps its T3 thread from settling. A session with only a
  role may still ask.

A rule that turns on the repository, its branches, or a file named by a relative
path judges a command in the directory the line has moved to. It refuses one
whose directory the line does not tell: after `pushd`, `popd`, `cd -`, or a `cd`
or `git -C` to a missing directory or to a path holding a variable,
substitution, or glob, whatever follows it, as in `cd "$DIR/.."`. So does a `cd`
that may not have run where it would have moved the line, as in
`make && cd /a; git push` or `if test -d /a; then cd /a; fi; git push`, and one
in a loop, or in a function from its definition on. A `cd` or `git -C` to a
literal absolute path, or one under `~`, makes it known again.

A push is rewritten only when its name cannot be a tag's too, and never in a
loop or function, which can run after a later command checks out another branch.

Antigravity gets this `PreToolUse` check, running `quest hook --harness agy` on
its `run_command`, `ask_question`, and `call_mcp_tool` calls. Only T3 delegation
is checked inside `call_mcp_tool`. All three harnesses check T3’s `delegate_task`
both directly and through `tool_call`. Antigravity's `PreToolUse` hook output
allows, denies, or asks, and blocks in every writable mode,
`--dangerously-skip-permissions` included. Antigravity runs a call whose hook
fails, so `quest hook --harness agy` denies the call instead, naming why; only a
`quest` missing from its `PATH` lets calls through unchecked. Its `SessionStart`
hook keeps where each conversation started and injects `quest context`, primary
language packs, the nested `AGENTS.md` index, and repository context via
`injectSteps`; its `Stop` hook notes the branch it reached and queues its
record, which `token-max` prices from the conversation's transcript.

For Claude Code, `Stop` and `SubagentStop` hooks refuse to end an agent's turn
while a gated command (other than `quest gate status`), `quest test`, or `quest wait` (other
than `quest wait decisions`) it started still runs in the background. The hook names each command so the
agent can wait for it through the harness or stop it if it no longer needs
the result. Claude Code stops a subagent's background commands when it ends,
and a print-mode or Agent SDK session's when its turn ends. A session someone
attends (`CLAUDE_CODE_ENTRYPOINT` of `cli`, `claude-desktop`, `claude-vscode`,
or `t3-code`) keeps them and wakes when each ends, so its `Stop` hook refuses
none of them: an orchestrator can wait on agents, PRs, and gated commands that
may outlast Claude Code's 55-minute foreground cap in the background while the
user keeps talking to it.
A command is the agent's when its transcript holds the ID Claude Code
gave it on backgrounding it, so a sibling's command does not hold an agent. A
subagent Claude Code keeps no transcript for is held by every running gate,
since losing one loses a whole build, but never by another agent's wait. Claude Code lists a command
only while it runs, so the refusal ends with the command. When a turn,
subagent, or session ends, Claude Code's, Codex's, and Antigravity's hooks
queue the session's [record](telemetry/session-records.md) and start a flush.
Claude Code's `PreToolUse` hook appends the calling agent's ID as a hidden
`--claude-session` argument to each `quest records route` call, in pipelines, lists, and multiline scripts too, and
denies one inside an `sh -c` script.
Codex's trusted `PreToolUse` hook checks the literal routing and role arguments, saves
them under the session ID from the hook event, and replaces the command with
a confirmation.

`quest context` prints these rules under a `Checked` section, which the hook
leaves out. The command leaves it out too, in a checkout that uses Quest, once it
confirms that the agent calling it runs Quest's current hooks: from the settings
file that agent reads (a T3 Code Antigravity session's own profile, never
`~/.gemini`), plus Codex's own trust list. Anything it cannot confirm keeps the section.

`quest` must be on the `PATH` the agent starts with. Codex asks you to trust the hooks once, and after each upgrade that
changes them, through `/hooks`; until then it silently skips them. `quest
setup status` asks Codex which of Quest's hooks it trusts when `codex` is on
`PATH`. Without it, status checks the installed file and tells you to verify
trust with `/hooks` in Codex. It exits 1 if no supported agent is detected, or
unless every detected agent's hooks are current and, when checked, Codex trusts
them. `quest review` runs
Codex without your config, so its reviewers run none of them.

It discovers Claude Code when `claude` is on `PATH`, its configuration directory
already exists, or `CLAUDE_CONFIG_DIR` is set. It edits
`$CLAUDE_CONFIG_DIR/settings.json`, or `~/.claude/settings.json`,
`$CODEX_HOME/hooks.json`, or `~/.codex/hooks.json`, when that directory exists,
and the `quest` hook in `~/.gemini/config/hooks.json` and in each T3 Code
Antigravity profile's `config/hooks.json` (under
`$T3CODE_HOME/userdata/providers/antigravity/`, or `~/.t3/userdata/...`) when
that directory exists. `~` is `$HOME`, or `%USERPROFILE%` on Windows, and setup
fails when it is unset.
When no agent configuration is found, setup names `claude`, `codex`, and `agy`
as the configurations to install or enable. It warns when `quest` is not on the
agent's `PATH`. Codex hooks can still be installed for an app or editor-only
Codex home. If `codex` is not found, `quest setup status` reports the
installed hooks and tells you to verify trust with `/hooks` in Codex.

It keeps your other settings, refuses a malformed file unchanged, writes each
once, and prints each change. Rerun it after upgrading. `quest setup remove`
takes the hooks out, and each timeout while it still holds Quest's value. It
keeps the telemetry preferences.

Every non-exempt PR head needs verified `quest review` coverage before it can be queued or landed, including ordinary
source paths. Installed-bot branches, in-base sync PRs, validated parking PRs, and validated retirement deletions are
exempt only on non-protected paths. A maintainer's emergency hotfix or revert can use
`QUEST_USER_ASKED=1 quest pr land <pr> <sha> --allow-unreviewed`, which records a head-bound
`Maintainer decision: land unreviewed <sha>` comment. The override never applies to
[protected heads](review/protected-paths.md) or waives other landing and security checks.
Autonomous agents must not set that variable or post that
comment without the user's explicit request.
