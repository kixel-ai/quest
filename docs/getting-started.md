# Use Quest in your repository

Give your repository a quest log that you and your agents share: plans as
Markdown files, dependencies that `quest check` keeps honest, and work that
arrives as pull requests you review.

The binary carries the skills, the quest guide, and the engineering context, so your repository only pins a
version and installs small stubs that call it.

## Set it up

Paste this into Claude Code or Codex from your repository root:

```text
Follow https://github.com/kixel-ai/quest/blob/main/SETUP.md to set up Quest here.
```

[SETUP.md](../SETUP.md) has the agent install and pin the binary with mise or a
nix flake, run `quest init`, and fit Quest into your root `AGENTS.md` or
`CLAUDE.md`. Init writes a stub per skill under both `.claude/skills/` and
`.agents/skills/` without requiring symbolic links, and one line
starting with `Quests: ` in your root instructions; reword the rest of that
line freely, since init and uninstall recognize it by the prefix. In Claude
Code, `quest setup` then loads the rules that line points at into every
session from your own settings, so agents never spend a turn on them.

For native Windows installation and removal, see [the Windows guide](windows.md).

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
in path order (`m0` before `m1`, or `0.22.0` before `0.23.0`). Init already
planted one quest per [recurring audit](../README.md#run-recurring-audits),
such as `quest/m1/audit-deps.md`. In a fresh tree they are ready at once; to hold
one until other work lands, add a `Required` link to that work. See the
[CSV export example](../examples/export/quest/README.md) for a populated tree.

From your repository root, validate the result and list the ready quests:

```sh
quest check
quest unblocked
```

Review the plan before setting out. `/quest-start` claims one quest and opens a
pull request; `/quest-run` runs several agents when your session supports them,
starting each once your host has room, auto-merging clean write-access PRs, and
asking before merging PRs that need your pick.
Use `$quest-start` and `$quest-run` in Codex.
Both claim through `quest start`, which pushes the quest's branch and opens a
draft PR right away, and refuses a quest whose branch or PR, including one from
a fork, already exists. `quest unblocked --unclaimed` lists the ready quests
nobody holds.

Standalone `/quest-review` has a model no weaker than its writers review a
draft locally, marks it ready, and asks for your pick; `/quest-merge`
(`$quest-merge` in Codex) queues it once a review covers its head, and the merge
queue lands it once its checks pass. `/quest-run` queues a write-access author's
ready, cleanly reviewed PR without asking (unless your `CONTRIBUTING.md` opts
out), and still asks before merging external-contributor, release,
agent-instruction or merge-gate (`CODEOWNERS`, `.github/`),
untracked feature/API, standalone `quest-plan/*`, unpicked/`Agent:`-decision
`quest-import/*`, disputed-decision, or verification-gap PRs. Trivial
post-review edits skip re-review, except on a PR changing `.github/workflows/`
or `.github/actions/`, which still requires a review covering the head.
The quest is complete, its plan leaves the tree, and the quests that required it
can become ready.

## Update or remove it

Upgrade by changing the pin, then rerun `quest init` to add stubs for new
skills, refresh the unmodified stubs whose description or setup link changed,
and remove the unmodified stubs of retired ones; a stub you edited stays as it
is. It also plants a quest for each new audit in the pack, which never changes
once planted. To remove Quest, ask
your agent to follow SETUP.md to remove Quest. It exports active quests to
GitHub issues, runs `quest uninstall`, and drops the pin. Uninstall never
deletes your quest tree, and completed plans remain in Git history.
