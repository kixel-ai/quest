# Telemetry

Use [`quest query`](telemetry/query.md) for warehouse analytics and `token-max sessions` for local spend.

## Session records

[Session records](telemetry/session-records.md) hold what each agent session worked on, spent, and waited for.

- [Send records](telemetry/flush.md): the hooks, `quest records flush`, `ingest.json`, heartbeats, and host metrics
- [Ingest endpoints](telemetry/ingest.md): what the server's `/ingest/*` routes take and answer
- [Report an incident](telemetry/incidents.md): `quest records incident`

## Server wire baseline

After a successful deploy, the deployment job force-updates the `server-deployed` git tag to the exact commit serving
`kixel.quest`. The `server-skew` check sends the candidate's requests to that revision. It also sends requests from the
latest local `vX.Y.Z` release to the candidate server, so installed CLIs keep working. Without a local deployment tag,
the release serves both roles. Moving `origin/main`, an explicit base and a release that is newer than the branch use
their merge base with the candidate for branch-local comparisons. The exact latest release remains the released-sender
floor, while `server-deployed` always stays exact. CI fetches tags. A checkout without release tags needs
`git fetch origin --tags` before checking.

The check runs the actual HTTP handlers locally with simulated ClickHouse and GitHub replies. It covers canonical POST
bodies, ingest GET queries, the runaways endpoint, PR-state responses, bearer credentials and admission statuses.
Add sender requests in `packages/server/test/wire/http.ts` when their clients start using them. A server expansion can
land first. Deploy it and refresh the tag before sending a new field or using a new route.

To refresh a moved tag in an existing checkout, fetch it explicitly with
`git fetch origin '+refs/tags/server-deployed:refs/tags/server-deployed'`.

## GitHub App webhooks

The App must subscribe to `member`, `membership`, `team`, and `organization` in addition to repository, installation, and
installation-repositories events. These access-control deliveries invalidate the server's cached writer grants. Until
the subscriptions are enabled, a grant can remain usable for at most 15 minutes. Member and membership deliveries are
scoped by the affected member ID, while team, organization, repository, and installation changes clear the affected
repository or installation.

## Prices

[The price catalog](telemetry/prices.md) the server serves and a flush passes to `token-max`, and how to refresh it.

## Querying telemetry

[`quest query`](telemetry/query.md) runs read-only SQL against the server's ClickHouse.
`quest pr status` and `quest records flush` read runaway-session signals directly from
`GET /api/runaways`.

## Engineering dashboard

[Serve the dashboard](telemetry/dashboard.md), and what its pages and health checks show.

## Correcting indexed breakages

[How to correct a breakage](telemetry/breakages.md) the server indexed from a merged PR.
