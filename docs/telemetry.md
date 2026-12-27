# Telemetry

Use [`quest query`](telemetry/query.md) for warehouse analytics and `token-max sessions` for local spend.

## Session records

[Session records](telemetry/session-records.md) hold what each agent session worked on, spent, and waited for.

- [Send records](telemetry/flush.md): the hooks, `quest records flush`, `ingest.json`, heartbeats, and host metrics
- [Ingest endpoints](telemetry/ingest.md): what the server's `/ingest/*` routes take and answer
- [Report an incident](telemetry/incidents.md): `quest records incident`

## GitHub App webhooks

The App must subscribe to `member`, `membership`, `team`, and `organization` in addition to repository, installation, and
installation-repositories events. These access-control deliveries invalidate the server's cached writer grants. Until
the subscriptions are enabled, a grant can remain usable for at most 15 minutes. Member and membership deliveries are
scoped by the affected member ID, while team, organization, repository, and installation changes clear the affected
repository or installation.

## Prices

[The price catalog](telemetry/prices.md) Quest passes to `token-max`, and how to refresh it.

## Querying telemetry

[`quest query`](telemetry/query.md) runs read-only SQL against the server's ClickHouse.
`quest pr status` and `quest records flush` read runaway-session signals directly from
`GET /api/runaways`.

## Engineering dashboard

[Serve the dashboard](telemetry/dashboard.md), and what its pages and health checks show.

## Correcting indexed breakages

[How to correct a breakage](telemetry/breakages.md) the server indexed from a merged PR.
