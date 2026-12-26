# Land bot pull requests

`quest-land --dependabot` requests landing for eligible Dependabot PRs without
running the PR's code. It applies the same landing gates as `quest merge --land`
and leaves anything needing a maintainer alone.

| PR | Outcome |
| --- | --- |
| Open, non-draft `dependabot[bot]` update | Requested once per head |
| One changing `.github/workflows/`, `.github/actions/`, or a `--deny` path | Left to a maintainer |
| One holding a commit Dependabot did not make, such as a person's push | Left to a maintainer |
| Any into a base whose `quest.toml` sets `[repo] auto_merge = false` | Left to a maintainer |
| One from a fork, or changing 300 or more files | Left to a maintainer |
| Another author's, other bots included | Ignored |

Both sides of a rename count. A request passes the same gates as
`quest merge --land`, including holds, failed checks, requested changes,
unresolved required review threads, unanswered findings, and `quest check`
findings. A missing approval does not refuse the request, since auto-merge waits
for it. To land a PR the watcher left, review it and run
`quest merge <pr> --land <sha>`.

The option is off by default and needs no App key or workflow in the watched
repository. Use `--deny <pattern>` for each path that must stay with a
maintainer, such as a lockfile that must change together with another file.
See [Dependabot pull requests](../merge-queue.md#dependabot-pull-requests) for
state, retry, and queue details.
