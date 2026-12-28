# Use Quest in your repository

Give your repository a quest log that you and your agents share: plans as
Markdown files, dependencies that `quest check` keeps honest, and work that
arrives as pull requests you review.

The binary carries the skills, the quest guide, and the engineering context, so your
repository only needs small stubs that call it.

## Before you start

On your machine:

- Git 2.41 or later, which `quest review` needs.
- The [GitHub CLI](https://cli.github.com), signed in with `gh auth login`, or a
  token in `GH_TOKEN`.
- Claude Code, Codex, or both, logged in. Either one can review an `XS` or `S`
  pull request; [larger and guarded ones](review/seats.md) need two of Claude Code,
  Codex, and Antigravity (`agy`).
- On Linux, `bwrap` and `socat` on `PATH`, for the
  [sandbox](review/sandbox.md#claude-codes-sandbox) of Claude Code reviews.

In the GitHub repository's **Settings → General → Pull Requests**, unless
GitHub's own merge queue lands your pull requests (`quest-land` still needs
auto-merge allowed):

- Turn on **Allow auto-merge**, which `quest pr land` uses to land a pull request
  once its checks pass. Without it, `quest pr land --direct` merges at once, so
  wait for the checks yourself.
- Choose a merge method. `quest pr land` uses the only one allowed, or a merge
  commit when several are; `--squash` or `--rebase` picks another.

Nix, `quest.toml`, a Kixel Quest server, and token-max are optional.
Only `quest records flush` needs token-max.

## Set it up

Paste this into Claude Code or Codex from your repository root:

```text
Follow https://github.com/kixel-ai/quest/blob/main/SETUP.md to set up Quest here.
```

[SETUP.md](../SETUP.md) has the agent ask before installing Quest once per host
with `nix profile add github:kixel-ai/quest`, `mise use -g github:kixel-ai/quest@latest`,
the standalone installer or a verified Windows ZIP. The agent then runs
`quest init` and fits Quest into your root `AGENTS.md` or
`CLAUDE.md`. Init writes a stub per skill under both `.claude/skills/` and
`.agents/skills/` without requiring symbolic links, and one line
starting with `Quests: ` in your root instructions; reword the rest of that
line freely. Quest recognizes it by the prefix or by `` `quest context` ``.
Without either, its hooks and session records skip the repository, which
`quest check` reports. In Claude
Code, `quest setup` then loads the rules that line points at into every
session from your own settings, so agents never spend a turn on them.

For native Windows installation and removal, see [the Windows guide](windows.md).
Current macOS releases require Apple Silicon; earlier
[releases](https://github.com/kixel-ai/quest/releases) keep their Intel archives.

To build from source with [Bun](https://bun.sh), run

```sh
git clone https://github.com/kixel-ai/quest.git
cd quest
bun install --frozen-lockfile
bun run build
bun --no-env-file dist/quest.js --version
```

then run `bun --no-env-file /path/to/quest/dist/quest.js` from the repository you
want to work on.

## Start your quest log

If `quest init` created an empty root, give it a goal in `quest/README.md`:

```markdown
# Quests

## Goal

What this project is working toward.
```

Invoke `/quest-plan` in Claude Code or `$quest-plan` in Codex with an outcome you
want to work toward. The skill helps settle the scope, then writes the quests,
grouped into epics and milestones, with what each one requires. Milestones run
in path order (`m0` before `m1`, or `0.22.0` before `0.23.0`). See the
[CSV export example](../examples/export/quest/README.md) for a populated tree.

From your repository root, validate the result and list the ready quests:

```sh
quest check
quest unblocked
```

Review the plan, then commit it and push it to the upstream default branch:
`quest start` reads quests there, not from your checkout. `/quest-start` claims one quest and opens a
pull request; `/quest-run` runs several agents when your session supports them,
starting each once your host has room, auto-merging clean write-access and reviewed `security-pass exempt` bot PRs, and
asking only when a PR genuinely needs your attention.
Use `$quest-start` and `$quest-run` in Codex.
Both claim through `quest start`, which pushes the quest's branch and opens a
draft PR right away, and refuses a quest whose branch or PR, including one from
a fork, already exists. `quest unblocked --unclaimed` lists the ready quests
nobody holds.

Standalone `/quest-review` has the models its size seats review a
draft locally, marks it ready, and asks for your pick; `/quest-merge`
(`$quest-merge` in Codex) queues it once a review covers its head, and the merge
queue lands it once its checks pass. `/quest-run` queues a write-access author's or reviewed `security-pass exempt`
bot's ready PR without asking (unless `quest.toml` sets
`[repo] auto_merge = false`), and
asks only when landing genuinely needs you: irreversible/high-blast-radius
changes (releases, destructive production data/schema changes, `CODEOWNERS` or
merge-gate/workflow-permission widenings), dramatic changes in direction
(overriding a settled plan/goal, major API/wire/architecture pivots, untracked
feature/API PRs), non-bot external PRs, review locks, or unsettled
decisions. A push after the review that changes only documentation or comments
needs no new one, except on a PR changing `.github/workflows/` or
`.github/actions/`.
The quest is complete, its plan leaves the tree, and the quests that required it
can become ready.

## Update or remove it

For a standalone or ZIP install, run `quest upgrade`, with `--check` to preview
it or `--version <tag>` to pick a release. Quest labels older releases as
downgrades and verifies the archive against the release's `SHA256SUMS` before
extracting it with `tar`. On Windows, even a check removes unlocked images left
by earlier upgrades. For Nix or mise, use your package manager, and rebuild a
source checkout. `quest next`, and a session's start, say when the installed
Quest is older than the latest release. Run `quest init` to add stubs for new
skills, refresh the unmodified stubs whose description or setup link changed,
and remove the unmodified stubs of retired ones; a stub you edited stays as it
is. To remove Quest, ask your agent to follow SETUP.md. It runs `quest uninstall`
and keeps the host install while other repositories use it. Uninstall never
deletes your quest tree, and completed plans remain in Git history.
