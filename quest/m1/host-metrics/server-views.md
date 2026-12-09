# [XS] Verify the host metrics server rollout before the CLI release

## Goal

Make sure the deployed visibility server accepts host metrics and session records from the new CLI before that CLI ships.

## Waiting

- Host configuration: apply ClickHouse migration `0015_host_metrics.sql` and deploy the visibility server with the compatible parsers before releasing the CLI. Verify that `POST /ingest/host-metrics` accepts `cargoBaselines`, `POST /ingest/records` accepts shell `groupId` and `exit`, and `quest query` returns the posted Cargo baseline in `cache_savings` and the posted `group_id` and `exit` in `v_shell_groups` (working on either side of the Grafana UI cutover). Remove this quest once those checks pass.
