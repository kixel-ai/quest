# Set up Quest

Instructions for a coding agent. A user pastes a line like
"Follow https://github.com/kixel-ai/quest/blob/main/SETUP.md to set up Quest here"
(or "... to remove Quest"). Work from the repository root and show the user
every file you changed before committing.

Quest carries its skills and guide. Each repository keeps small skill stubs
and a reference line in its root instructions.

## Check the prerequisites

Check these first, and tell the user what is missing:

- `git --version` is 2.41 or later, which `quest review` needs.
- `gh auth status` succeeds, or `GH_TOKEN` is set. If neither, ask the user to
  run `gh auth login`.
- Claude Code, Codex, or Antigravity (`agy` 1.6.1 or later) is logged in. Any
  one can review a writer's `XS`, `S`, or docs-only pull request; larger ones,
  contributors', and ones that change workflows, actions, or `CODEOWNERS` need
  two of them.
- On Linux, `bwrap` and `socat` are on `PATH`, for the sandbox of Claude Code
  reviews.
- The GitHub repository allows auto-merge and only the merge method the user
  wants (Settings → General → Pull Requests), or its default branch has GitHub's
  own merge queue. With several methods allowed, `/quest-run` leaves landing to
  the user. `quest-land` needs auto-merge allowed too. Elsewhere, without either, `quest pr land` lands only with `--direct`, which merges at once
  without waiting for pending checks. Change settings only if the user agrees.

Nix and token-max are optional.

## Install once per host

Check `quest --version` first. **Ask the user before changing their global
environment**, including installing or updating tools and editing PATH.
With consent, choose one method for all repositories.

- **Nix** — `nix profile add github:kixel-ai/quest` tracks the default branch.
- **mise** — `mise use -g github:kixel-ai/quest@latest`.
- **macOS (Apple Silicon) or Linux (arm64 or x64)** — run
  `curl -LsSf https://github.com/kixel-ai/quest/releases/latest/download/quest-installer.sh | sh`.
  It installs to `~/.local/bin` by default and leaves shell configuration alone.
- **Windows (arm64 or x64)** — follow the [verified ZIP instructions](docs/windows.md).

Confirm `quest --version` works inside the repository too. Remove any local
mise or dev shell entry that shadows the host install. Keep the `quest` flake
input for `quest.lib.mkFlake` or `nixpkgs.follows = "quest/nixpkgs"` only.
The sandboxed `checks.quest` gets its own CLI. Never add
`quest.packages.${system}.default` to a dev shell. On a hosted runner with
Nix and no Quest, use `nix run github:kixel-ai/quest -- check`.

Use the package manager to update Nix or mise installs.
For standalone or ZIP updates, run `quest upgrade --check`.
With consent, run `quest upgrade` for the latest verified release or
`quest upgrade --version <tag>` for a specific release.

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

`quest setup` configures the user's own agent settings (not the repository's)
for every detected agent:

- **Claude Code** (detected via `claude` on `PATH`, existing config directory,
  or `CLAUDE_CONFIG_DIR`): edits `$CLAUDE_CONFIG_DIR/settings.json` (or
  `~/.claude/settings.json`). Sets `env.BASH_MAX_TIMEOUT_MS` and
  `env.BASH_DEFAULT_TIMEOUT_MS` to 55 minutes, injects `quest context` on
  session/subagent start and compaction, blocks checked rule violations, and
  queues session records.
- **Codex** (detected when `$CODEX_HOME` or `~/.codex` exists, including
  app/editor-only installs): edits `$CODEX_HOME/hooks.json` (or
  `~/.codex/hooks.json`) with context injection, checked-rule blocking, and
  session-record hooks. Codex asks the user to trust the hooks once through
  `/hooks`.
- **Antigravity (`agy`)**: edits `~/.gemini/config/hooks.json` and each T3 Code
  Antigravity profile's `config/hooks.json` under
  `$T3CODE_HOME/userdata/providers/antigravity/` (or `~/.t3/userdata/...`) when
  present, injecting `quest context` on `SessionStart`, blocking checked-rule
  violations, and tracking branches and session records on `SessionStart`/`Stop`.

Offer `quest setup`, explaining that it applies across all repositories the user
opens, and run it with consent. Context injection and session records require
the `Quests: ` line or one naming `` `quest context` ``. Claude Code and Codex
handle `quest records route` in any directory, and Codex's trusted hook saves
the routing locally before the shell runs. Setup keeps other settings, warns
if `quest` is not on the agent's `PATH`, and prints what it changed. See
[Configure your agent](docs/agents.md#configure-your-agent) for the full hook
reference.

On a terminal with an ingest server configured, setup asks about host metrics;
without one it stays quiet. Pass `--host-metrics`, `--no-host-metrics`, or
`--reconfigure` to set or change it later. Disabling metrics deletes their local
queue and logs. The preference defaults off and survives `quest setup remove`.
Transcripts stay local.

For uploads, set `QUEST_INGEST_URL` and `QUEST_INGEST_TOKEN`, or leave both
unset and store `{"url":"https://…","token":"…"}` in
`$XDG_CONFIG_HOME/quest/ingest.json` (mode 600). To read GitHub through the
Kixel Quest App, store a separate broker token the same way in
`$XDG_CONFIG_HOME/quest/github-broker.json`.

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
Installing `token-max` is optional: only `quest records flush`, which uploads to a
Kixel Quest server, needs it on the `PATH`.
Ask before installing it globally with `cargo install --locked token-max`.

## Adapt the instructions

Read the root instructions with the new line in place:

- Make sure the agents the user runs load the file holding the `Quests: ` line,
  as `quest guide prompting` describes.
- Reword the line to match the file's style if needed. Quest recognizes it by the
  `Quests: ` prefix or by `` `quest context` ``, and `quest uninstall` deletes the
  whole line, so put unrelated rules on their own.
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

Run `quest check`. Once the user approves the changes, commit and push them to
the default branch: `quest start` reads quests there, not from the checkout.
Then suggest next steps: restart the agent session so it
loads the new skills, then `/quest-plan` (`$quest-plan` in Codex) to plan
work or `/quest-import` to bring in open GitHub issues.

## Remove

1. Run `quest uninstall`. It removes only unmodified stubs of any version,
   lines starting with `Quests: ` or naming `` `quest context` ``, and the merge
   driver, and never deletes the quest tree.
2. Keep the host install if any other repository uses it. Otherwise ask
   before changing the host. With consent, run `quest setup remove` first
   so agent hooks can still find Quest during removal. Remove the profile
   entry with `nix profile remove <name>` (see `nix profile list`), run
   `mise unuse -g github:kixel-ai/quest`, or delete the standalone binary
   and any PATH entry added just for it. Keep flake inputs still in use.
3. Ask the user whether to delete `quest/`. Git history keeps the plans either
   way.
