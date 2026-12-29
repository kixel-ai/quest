<p align="center"><img src="design/theme/logo.svg" alt="" width="96" height="96"></p>


# Quest

**A quest log for your repo and your agents.**

Readable plans, explicit dependencies, and reviewable Git changes. Quest keeps
your plans in your repository, so you and your agents read, claim, and finish
the same work. Each **quest** is a Markdown file scoped to one pull request: its
goal, what has been decided, and what stands in the way. A small TypeScript CLI
checks the links and dependencies. Skills help Claude Code and Codex plan the
work and set out on it.

It grew out of [MoQ](https://github.com/moq-dev/moq). This is the standalone
version, being built for use in other repositories.

<p align="center"><img src="design/demo.svg" alt="A terminal lists a ready quest, claims it, reviews it twice, merges it, and lists the quest that unblocks" width="800"></p>

## Every plan is a file

```markdown
# [S] Add a download button

## Goal

People can download their data as a CSV from the settings page.

## Plan

Use the export endpoint. Show progress and let the user retry a failed download.

## Required

- [CSV endpoint](/quest/m0/export.md) - the button needs something to call
```

Quests live in a tree under `quest/`. Folders are **epics**, and the top
folders are **milestones** that rank the work. A quest is ready once nothing in
its `## Required` list remains. The PR that finishes a quest deletes its file,
which unblocks the quests that needed it and leaves the plan in Git history
beside the code. [The quest log](docs/quest-log.md) covers the layout and rules.

## Try it

Install once per host:

```sh
# macOS (Apple Silicon) or Linux
curl -LsSf https://github.com/kixel-ai/quest/releases/latest/download/quest-installer.sh | sh
# or
mise use -g github:kixel-ai/quest@latest
# or
nix profile add github:kixel-ai/quest
```

You need Git 2.41 or later, the [GitHub CLI](https://cli.github.com) logged in, and Claude Code, Codex, or Antigravity (`agy` 1.6.1 or later) — one for `XS`/`S` reviews, two for larger or guarded PRs. See the
[prerequisites](docs/getting-started.md#before-you-start) for GitHub settings; Nix and a server are optional.

Native Windows has a [verified ZIP](docs/windows.md). Update it or a shell
install with `quest upgrade`; add `--check` to preview, or `--version <tag>` to
pick a release. To try Quest without installing it, run
`nix run github:kixel-ai/quest -- --help`.

From a checkout of this repository, walk the loop above offline in a throwaway
repository, with no GitHub login or model:

```sh
examples/export/demo.sh
```

It plays out the [CSV export example](examples/export/quest/README.md), a small
working quest tree.

## Set up your repository

Paste this into Claude Code or Codex from your repository root:

```text
Follow https://github.com/kixel-ai/quest/blob/main/SETUP.md to set up Quest here.
```

`quest init` adds a small stub per skill and one line to your agent
instructions; the binary carries the skills themselves. `quest setup`
configures your own Claude Code, Codex, and Antigravity settings once per host.
`quest uninstall` takes the repository changes back out and keeps your plans,
and `quest setup remove` undoes your own settings. The
[getting started guide](docs/getting-started.md) covers what happens next.

## Work through the log

| Skill | What it does |
| --- | --- |
| `/quest-plan` | Turn an idea into scoped quests. |
| `/quest-import` | Triage GitHub issues into fixes and quests. |
| `/quest-start` | Claim a ready quest and finish it in one PR. |
| `/quest-iterate` | Settle an open PR's decisions, CI failures, and findings. |
| `/quest-review` | Review a PR locally and mark it ready. |
| `/quest-merge` | Queue a reviewed PR to land. |
| `/quest-run` | Do all of it in a loop, asking you only for decisions. |

Codex spells them `$quest-plan` and so on. [Work with your agents](docs/agents.md)
lists every skill, including running unattended and across machines.

The skills drive the same commands you can run yourself:

```sh
quest unblocked --unclaimed        # ready quests nobody holds, ranked
quest waiting                      # decisions and steps that wait on you
quest next                         # every open PR and quest as one ranked action
quest start quest/m0/export.md     # claim one: push its branch and open a draft PR
quest gate cargo test              # wait for CPU and memory room, then run
quest next 128                     # one PR's action, without scanning the rest
quest pr status 128                # a PR's checks, reviews, threads, and holds
quest pr land 128 <sha>            # land exactly the head that was reviewed
```

Claims are draft PRs, so everyone sees who is working on what.

## Review with more than one model

`quest review` has one model review a small change, and two from different
families a larger or riskier one, on your machine, through the CLIs and logins
you already have. They read and never write, and neither sees the other's
findings.

```sh
quest review                                # round 1
quest review --responses .tmp/responses.md  # round 2: your fixes and refutations
```

The result is a commit status on the exact head it judged.
[Review locally](docs/review.md) has the details.

## Reference

`quest <command> --help` lists every flag, and `quest schema <command>` prints the JSON Schema of the JSON it
prints. [`llms.txt`](llms.txt) sums up the CLI for a coding agent. These pages explain the core workflow:

| Page | Covers |
| --- | --- |
| [The quest log](docs/quest-log.md) | Layout, ranking, dates, waits, claims, checks, moves, and list merges |
| [Pull requests](docs/pull-requests.md) | `wait`, `status`, `pr`, `next`, and the ownership commands |
| [Review](docs/review.md) | `review`, sandboxes, and protected paths |
| [Issue triage](docs/triage.md) | Confined triage for external GitHub issues |
| [Routing](docs/routing.md) | Which model writes which size, `models.json`, and briefing delegated agents |
| [Agents](docs/agents.md) | Skills, `setup`, and the hooks it installs |
| [Gate](docs/gate.md) | How `gate` and `admit` share a host's CPU and memory |
| [Windows](docs/windows.md) | Native installation and removal |

These cover optional CI, Nix, and server features:

| Page | Covers |
| --- | --- |
| [CI](docs/ci.md) | `quest.toml`, `quest test`, and `quest changed` |
| [Caching](docs/caching.md) | Cached passes, `cache serve`, and `cache push` |
| [GitHub Actions](docs/github-actions.md) | `ci post` and shared workflows |
| [Nix](docs/nix.md) | `quest.lib.mkFlake` and `fmt` |
| [Merge queue](docs/merge-queue.md) | Running `quest-land` |
| [Telemetry](docs/telemetry.md) | Session records, `query`, and the self-hosted server |

## Contributing

Quest is planned in the open with Quest itself: [its quest log](quest/README.md)
is the backlog. [CONTRIBUTING.md](CONTRIBUTING.md) covers building from source
and landing a change.

MIT or Apache-2.0, your choice. The CLI, initial skills, and development setup
were extracted from [MoQ at `2bb3e6e`](https://github.com/moq-dev/moq/tree/2bb3e6e3f3f357be7bb5f7a8e7feb4348cfdefe4).
Original notices are preserved in [LICENSE-MIT](LICENSE-MIT) and
[LICENSE-APACHE](LICENSE-APACHE).
