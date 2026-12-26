# Correcting indexed breakages

On the visibility server, run `kixel-quest-breakage-override decision.json`
with the server's `CLICKHOUSE_URL`, `CLICKHOUSE_USER` and `CLICKHOUSE_PASSWORD`
after the schema is current. Find the original attribution and its GitHub
repository IDs in `v_reported_breakages`. An incident target uses its owning
repository ID and incident name. The command refuses a target with no indexed
fix: a decision replaces the whole row, so correct an open incident after its
fix merges.

```json
{
  "target": { "repository": 123, "incident": "deploy-42" },
  "replacement": { "repository": 456, "culprit": 12, "found": "canary" },
  "reason": "The deployment included both repositories"
}
```

Set `replacement` to `null` to remove the attribution. For a row without an
incident, use `{"repository":123,"culprit":7,"fix":{"repository":456,"number":8}}`
as the target. A pair decision also covers reports of that pair that name an
incident. Repository IDs keep decisions bound across renames and name reuse.

A replacement can change `repository`, `incident`, `culprit`, `fix`, `found`,
`reviewer`, or `severity`. Omitted fields inherit from the active correction for
the same target or from the original attribution. The command retains the
original observation time and the evidence in `breakage_reports`. Keep the
decision file to retry it verbatim. Read `v_breakages`, `v_pr_cost`,
`v_model_cells`, or `v_escaped_bugs` for the result.

The flake's `server` package is what a host runs: `kixel-quest-server`, configured by the environment
[`packages/server/src/main.ts`](../../packages/server/src/main.ts) lists.
