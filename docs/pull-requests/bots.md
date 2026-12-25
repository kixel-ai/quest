# Land bot pull requests

`quest pr classify-bot <pr> --head <sha>` judges whether a bot's PR may request
its own landing, reading only GitHub and never the PR's code. It prints
`{"action":"request_landing"}`, or `{"action":"writer_handoff","reason":"..."}`
when a maintainer must land it. Both exit 0, so a handoff leaves no failed
check to block that landing.

| PR | Outcome |
| --- | --- |
| `dependabot[bot]` update | Lands |
| One changing `.github/workflows/`, `.github/actions/`, or a `--deny` path | Handoff |
| One holding a commit Dependabot did not make, such as a person's push | Handoff |
| One onto a base with neither a merge queue nor a required check | Handoff |
| Another author (other bots included), a fork, a closed PR, a moved head, 3,000 or more files, or a PR that changed while it was read | Exit 1 |

Both sides of a rename count. `--deny <pattern...>` takes path patterns such as
`test/smoke/flake.lock` or `**/Cargo.lock`, for a lockfile that must change
together with something else. `--github-output` writes `request_landing=true` or
`false` to `$GITHUB_OUTPUT` and prints a handoff as a workflow notice.

The reusable `.github/workflows/dependabot-land.yml` runs that in a read-only
job, then `quest merge --land` in a second one with a GitHub App token. Call it
from `pull_request_target`, which runs the base's workflow, never the PR's:

```yaml
name: Bot landing
on:
  pull_request_target: # zizmor: ignore[dangerous-triggers] runs no PR code
    types: [opened, reopened, synchronize]
permissions: {}
jobs:
  land:
    if: >-
      github.event.pull_request.user.login == 'dependabot[bot]' &&
      github.event.pull_request.head.repo.full_name == github.repository
    uses: kixel-ai/quest/.github/workflows/dependabot-land.yml@<sha> # vX.Y.Z
    permissions:
      contents: read
      pull-requests: read
    with:
      pr-number: ${{ github.event.pull_request.number }}
      pr-head: ${{ github.event.pull_request.head.sha }}
      pr-url: ${{ github.event.pull_request.html_url }}
      environment: bot
      # deny-paths: |
      #   test/smoke/flake.lock
```

A refusal by `quest merge`, such as a held PR or a head behind its base, is a
notice rather than a failure. GitHub may keep auto-merge across a push, so on a
base without a merge queue, a later head that is handed off can still merge once
its required checks pass. Turn auto-merge off to hold it.

Keep `APP_CLIENT_ID` and `APP_PRIVATE_KEY` only in the calling repository's
`bot` environment, restricted to its protected branches, never as repository
secrets. The App needs write access to contents, pull requests, and merge
queues, and read access to actions, checks, and commit statuses. The token
omits `workflows`, so it cannot land a workflow change.
