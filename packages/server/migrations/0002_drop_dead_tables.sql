-- Tables retired after the ClickHouse cutover. Kept separate so the deployed ledger can rebaseline without replaying DDL.
DROP TABLE IF EXISTS otel_spans;
DROP TABLE IF EXISTS breakages;
DROP TABLE IF EXISTS transcripts;
