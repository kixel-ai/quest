-- An acceptance reuses the reviewed turns. Keep the pre-acceptance lock and the
-- interim status together so recovery can verify the subsequent GitHub success.
ALTER TABLE review_runs ADD COLUMN IF NOT EXISTS checkpoint Nullable(String) COMMENT 'PR checkpoint before any acceptance, as JSON.';
ALTER TABLE review_runs ADD COLUMN IF NOT EXISTS review_status Nullable(String) COMMENT 'GitHub node ID of the interim review status.';
