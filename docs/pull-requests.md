# Pull requests

The commands that wait on, read, plan, own, and land pull requests on GitHub, a page each.

`quest start` and `quest takeover` put linked checkouts under the main checkout's
`.worktrees/` directory by default. Set `QUEST_WORKTREES_DIR`, or `worktreesDir`
in `$XDG_CONFIG_HOME/quest/config.json`, to use an existing writable external
directory. Quest namespaces that directory per repository before adding a branch
worktree.

## Wait for pull request activity

[`quest wait pr`](pull-requests/wait.md) blocks until a PR has a review, comment, push, merge, CI result, or stopped landing.

## Read a pull request's state

[`quest pr status`](pull-requests/status.md) prints a PR's head, checks, reviews, holds, and what keeps it from landing.

### GitHub credentials and rate limits

[Which credential each GitHub read and write uses](pull-requests/github.md), and how rate limits are waited out.

### Work on pull requests with `quest pr`

[`quest pr`](pull-requests/pr.md) reads, opens, edits, and comments on PRs, and resolves review threads.

### Land Dependabot pull requests

[`quest-land --dependabot`](merge-queue.md#dependabot-pull-requests) selects eligible updates for landing.

## Plan the next actions

[`quest next`](pull-requests/next.md) sorts every open PR, ready quest, and wait into one action each.

### Choose a host

[`quest next --hosts`](pull-requests/next.md#choose-a-host) ranks the hosts that can take each dispatch.

### Come back from afk

[`quest next --back`](pull-requests/next.md#come-back-from-afk) lists the decisions and PRs to revisit.

## Read a failure

[Exit codes and JSON errors](pull-requests/failure.md) describe why a command failed.

## Hand a loop to a fresh session

[`quest loop`](pull-requests/loop.md) keeps a coordinator's state for a compacted or fresh session.

## Supersede a pull request

[`Supersedes:` lines](pull-requests/supersede.md) close the PRs a landed one replaces.

## Park a blocked draft

[`quest pr park`](pull-requests/park.md) folds a blocked draft back into its quest, keeping its commits.

## Own a pull request

[`quest pr hold`, `ready`, `land`, and `release`](pull-requests/own.md) hold a PR for one session and land it.

### Checkpoint unfinished work

[`quest pr hold --checkpoint`](pull-requests/own.md#checkpoint-unfinished-work) saves work and releases the hold.

### Take over a contributor's PR

[`quest takeover`](pull-requests/own.md#take-over-a-contributors-pr) continues a cleared PR on your own branch.

### Land without a pick

[What `quest pr ready` lands by itself](pull-requests/own.md#land-without-a-pick), and what waits for a person.
