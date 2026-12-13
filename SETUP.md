# Set up Quest

Instructions for a coding agent. A user pastes a line like
"Follow https://github.com/kixel-ai/quest/blob/main/SETUP.md to set up Quest here"
(or "... to remove Quest"). Work from the repository root and show the user
every file you changed before committing.

Quest is a CLI that carries its skills and guide. A repository pins the binary
with its own tool manager and keeps only one-line skill stubs and one reference
line in its root instructions.

## Install and pin

Pin the latest [release](https://github.com/kixel-ai/quest/releases) tag.
A day's merges that change what Quest ships become one release, cut daily, so a
release tag is at most about a day behind `main`; prefer it to pinning a commit.
Releases ship binaries for Apple Silicon macOS and for Linux and native Windows
on arm64 and x64. Intel Macs are unsupported.
Never pin v0.1.0: it has no Windows archives and no `quest worktree hook`
command, which `quest init`'s Claude Code hooks call. Every later release has
both.

Use the tool manager the repository already has:

- **mise** (`mise.toml`): `mise use github:kixel-ai/quest@<tag>`.
- **nix flake** (`flake.nix`): add the input
  `quest.url = "github:kixel-ai/quest/<tag-or-sha>"`, put
  `quest.packages.${system}.default` in the dev shell, and update `flake.lock`.
- **Neither:** ask the user before installing anything globally. With consent,
  run the release's shell installer,
  `curl -LsSf https://github.com/kixel-ai/quest/releases/download/<tag>/quest-installer.sh | sh`,
  which puts `quest` in `~/.local/bin` (set `QUEST_INSTALL_DIR` to change it)
  and edits no shell configuration. On native Windows, use the verified ZIP
  installation in [the Windows guide](docs/windows.md) with consent instead of
  the shell installer. Tell the user this install is unpinned.

Confirm `quest --version` runs before continuing.

For subsequent standalone or ZIP updates, run `quest upgrade --check`.
With consent, run `quest upgrade` for the latest verified release or
`quest upgrade --version <tag>` for a specific release. If the installed
version predates this command, repeat the installation above once.

## Initialize

```sh
quest init
```

Init writes a stub per skill under both `.claude/skills/` and `.agents/skills/`
without creating symbolic links. Claude Code's stub inlines `quest skill <name>`
when the skill is invoked, pre-approving only that command in Bash and
PowerShell, and follows it with a setup pointer for when `quest` is missing; the
`.agents/skills/` stub, which a skill both directories read through a link
gets, asks the agent to run it. Init also creates `quest/README.md` when missing,
and appends a line
starting with `Quests: ` to the root `AGENTS.md`, or `CLAUDE.md` when only that
exists. It also appends `quest/**/*.md merge=quest` to `.gitattributes` and sets
`merge.quest.driver` in the clone's git config, so local merges resolve
concurrent edits to quest link lists. It writes no Claude Code hooks. It
prints each path it changed and is safe to rerun. Rerun after an upgrade, it
also rewrites the unmodified stubs the new version writes differently and
removes the unmodified stubs of skills the new version no longer ships.

If init refuses, it names the conflicting path. Report it and ask the user how
to proceed; never delete or rename their files to get past it.

## Configure the user's agent

`quest setup` configures the user's own agent settings, not the repository's:
Claude Code's in `$CLAUDE_CONFIG_DIR/settings.json` (or
`~/.claude/settings.json`), Codex's in `$CODEX_HOME/hooks.json` (or
`~/.codex/hooks.json`) when that directory exists, and Antigravity's `quest`
hook in `~/.gemini/config/hooks.json`, and in each T3 Code Antigravity profile's
`config/hooks.json` under `$T3CODE_HOME/userdata/providers/antigravity/` (or
`~/.t3/userdata/...`), when that directory exists. It sets Claude Code's
`env.BASH_MAX_TIMEOUT_MS` and `env.BASH_DEFAULT_TIMEOUT_MS` to 55 minutes, so
agents can block on a long wait or build in one call instead of polling. It also adds the rules the `Quests: ` line points
at to every session, and again after compaction, which would otherwise
summarize them away, and blocks tool calls that break the rules a program can
check, such as a `git push` without an explicit refspec, through hooks that
need `quest` on the `PATH` the agent runs hooks with. Antigravity gets
that blocking check plus `SessionStart` and `Stop` hooks that keep where each
conversation started and the branches it reached and queue its session record
for Kixel Quest, but no added rules. Offer it, explaining that
it applies in every repository the user opens (the hooks act only in those with
the `Quests: ` line), and run it with consent. Codex then asks the user to
trust the hooks once through `/hooks`. It keeps the files' other settings and
prints what it changed.

On a terminal, setup asks about host-wide metrics and per-origin transcript
uploads when each preference is unset. Both default to no. Use
`quest setup --reconfigure` to answer again, or give `--host-metrics` or
`--no-host-metrics` and `--transcripts` or `--no-transcripts` to answer
explicitly. In a script, unanswered preferences stay unset. If the host is
already signed in with transcripts disabled, use `quest login --transcripts`
to enable uploads for that origin. Disabling host metrics deletes their local
queue and logs. `quest setup --remove` keeps both preferences.

## Check agent settings

[token-max](https://github.com/kixel-ai/token-max) reads the user's Claude
Code and Codex transcripts and recommends cheaper agent settings. Offer it, and
with consent run it once without putting anything on the `PATH`:
`npx --yes @kixel/crabx token-max doctor`, or `npx.cmd` in place of `npx` in
native Windows PowerShell, whose default execution policy blocks `npx.ps1`. It
needs Node.js; skip this step where `npx` is missing. crabx downloads the newest
token-max release at least a day old, verifies its GitHub build attestation,
caches it, and runs `token-max doctor`. Without
a terminal, as an agent runs it, it only prints its report and exits 1 when it
recommends a change; show the user the recommendations and apply none unasked.
On a terminal, it walks the user through each change and writes settings only
after a final yes.
`quest implementer` and `quest records flush` also need `token-max` on the `PATH`.
`quest implementer` needs token-max 0.2.0 or newer for `sessions --session`.
Ask before installing it globally with `cargo install --locked token-max`.

## Opt into worktree hooks

Quest can create and reclaim Claude Code's worktrees through hooks in the user's own Claude Code
settings rather than the repository's, since repository settings apply to
every contributor. Offer them, explaining that they then apply in every
repository the user opens in Claude Code and need `quest` on the `PATH`
Claude Code runs hooks with. If `~/.claude/settings.json` already has a
`WorktreeCreate` or `WorktreeRemove` hook, ask the user which to keep. With
consent, run `quest setup --worktrees`, which keeps the file's other settings;
see [Claude Code checkouts](README.md#claude-code-checkouts).

## Adapt the instructions

Read the root instructions with the new line in place:

- Make sure the agents the user runs load the file holding the `Quests: ` line,
  as `quest guide prompting` describes.
- Reword the line to match the file's style if needed, keeping the `Quests: `
  prefix so `quest uninstall` can find it.
- Point out existing rules that overlap with Quest, such as a planning doc, a
  TODO list, or rules about tracking work in issues. Propose how to reconcile
  them and let the user decide; do not rewrite them unasked.
- If `quest/README.md` was just created, ask the user what the project is
  working toward and write that as its Goal.

If the repository's CI runs checks on pull requests, recommend moving them into
the merge queue's build, then dropping that trigger: agents run the checks
locally before marking a PR ready, and the merge queue is the only synchronous gate. Check
first that the queue's build runs every check the base requires, and that each
context the base requires still reports on the PR's head, since GitHub's merge
queue and the watcher's own queue both wait for those before building: keep a
job that builds nothing and only reports such a context, except `quest land`,
which must stay unreported so GitHub's auto-merge cannot land a pick before the
watcher builds it, and verify that a picked PR enters the queue before relying
on it.
Change workflows only if the user agrees.

Agents push their quest branches to the repository itself, and GitHub gives
workflows on those branches the repository's secrets and default token, so
recommend keeping any workflow they run read-only: code no maintainer has reviewed should
meet only a read-only `GITHUB_TOKEN` and no write credentials. In GitHub, set
Settings → Actions → General → Workflow permissions to read; move repository
secrets, and organization secrets shared with the repository, into
environments whose deployment branches are limited to protected branches; and
keep write `permissions:` out of jobs that pull requests and pushes to other
branches run.
Change settings and workflows only if the user agrees.

Run `quest check`, then suggest next steps: restart the agent session so it
loads the new skills, then `/quest-plan` (`$quest-plan` in Codex) to plan
work or `/quest-import` to bring in open GitHub issues.

## Remove

Releases before `quest records flush` ran a resident session-record sender. On
a host where `quest records install` set one up, remove it before or after
upgrading, as [README's Session records](README.md#session-records) says: run
`quest records install` with the new release, which now only removes it,
`quest records uninstall` with the old one, or remove the systemd user unit
`quest-records.service`, the launchd agent `dev.moq.quest.records`, or the
Windows scheduled task `Quest Records <SID>` by hand.

1. Run `quest uninstall`. It removes only unmodified stubs of any version, the
   `Quests: ` line, and the merge driver, and never deletes the quest tree.
2. Remove the pin added above: the mise entry, or the flake input and dev
   shell package. For an unpinned install, delete the `quest` binary the
   installer placed (`~/.local/bin/quest` by default, or `quest.exe` in the
   chosen Windows install directory). Remove any PATH entry you added. If the
   user uses Quest in no other repository, run `quest setup --remove` before
   removing the binary, since Quest's worktree hooks stop Claude Code making
   worktrees once it cannot find `quest`.
3. Ask the user whether to delete `quest/`. Git history keeps the plans either
   way.
