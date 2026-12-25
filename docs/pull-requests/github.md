# GitHub reads and review posts

Quest prefers a repository-scoped read-only GitHub App installation token for
reads — resolved in order from `QUEST_GITHUB_READ_TOKEN` (`owner/repo=token`,
comma-separated for multiple repositories, or a plain unscoped read token, with
optional `QUEST_GITHUB_VIEWER`), a local GitHub App key (`QUEST_GITHUB_APP_ID`
+ `QUEST_GITHUB_APP_KEY`), or the visibility server's `GET /ingest/github-token`
endpoint using `ingest.json` (minting a short-lived single-repository token for
verified writers, cached under `$XDG_CACHE_HOME/quest/github-read-tokens`) — so
fleet reads draw from each installation's own 5,000-point/hour GraphQL bucket
instead of sharing one personal account's quota. Writes (review statuses,
comments, PR edits, merges) and repositories without an App read token use
`GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`.

When GitHub answers an App token with 401, Quest drops it from the cache and
sends the read once more with a new one, telling the endpoint the old token's
SHA-256 as `rejected`, or with the personal token when it gets none. A
`QUEST_GITHUB_READ_TOKEN` that fails is not replaced. GitHub's 401, 403, and 404
errors name the credential used, such as `(credential: broker_app_cached)`:
`env:GH_TOKEN`, `env:GITHUB_TOKEN`, `gh_cli`, `direct_read_token`, or a
`local_app` or `broker_app` token, `_cached` when read from disk and `_fresh`
when this process obtained it.

A command that does not wait on GitHub fails at once when the hourly quota is
spent, and on a secondary rate limit that asks for over 15 seconds or outlasts
one wait. `quest wait` waits both out, and a finished `quest review` waits out one
secondary limit to set its status.

`quest review` posts to `/ingest/reviews` with the host's ingest token and the repository's GitHub ID,
`{"repositoryId", "runs", "outcomes"}`, as `parseReviews` reads it. A run's
`order`, when present, must be the id of a `quest review` status its sender set
on its head. The newest ordered session a
person posts in a seat supersedes the open findings of their older ones there,
whichever arrives first, while a run with no order supersedes nothing beyond
its explicit outcomes. An explicit outcome always outranks a supersession.
An acceptance after a base merge can include a `carried` run naming the
original head and reason alongside the rounds on the reviewed commit.
