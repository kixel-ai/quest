# Pull requests

The commands that wait on, read, plan, own, and land pull requests on GitHub, a page each.

## Wait for pull request activity

[`quest wait`](pull-requests/wait.md) blocks until a PR has a review, comment, push, merge, CI result, or stopped landing.

## Read a pull request's state

[`quest status`](pull-requests/status.md) prints a PR's head, checks, reviews, holds, and what keeps it from landing.

### GitHub reads and review posts

[Which credential each GitHub read and write uses](pull-requests/github.md), and how rate limits are waited out.

### Work on pull requests with `quest pr`

[`quest pr`](pull-requests/pr.md) reads, opens, edits, and comments on PRs, and resolves review threads.

### Land bot pull requests

[`quest pr classify-bot`](pull-requests/bots.md) judges whether a Dependabot update may request its own landing.

## Plan the next actions

[`quest next`](pull-requests/next.md) sorts every open PR, ready quest, and wait into one action each.

### Choose a host

[`quest next --hosts`](pull-requests/next.md#choose-a-host) ranks the hosts that can take each dispatch.

## Hand a loop to a fresh session

[`quest loop`](pull-requests/loop.md) keeps a coordinator's state for a compacted or fresh session.

## Supersede a pull request

[`Supersedes:` lines](pull-requests/supersede.md) close the PRs a landed one replaces.

## Park a blocked draft

[`quest pr park`](pull-requests/park.md) folds a blocked draft back into its quest, keeping its commits.

## Own a pull request

[`quest iterate`, `ready`, `merge`, and `release`](pull-requests/own.md) hold a PR for one session and land it.

### Land without a pick

[What `quest ready` lands by itself](pull-requests/own.md#land-without-a-pick), and what waits for a person.
