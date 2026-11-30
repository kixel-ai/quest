-- The base's risk file a posted run's classifier read, as quest's `riskFileId` names it; null for a run that does not
-- say, as from a `quest` before it posted one, which counts as it always has.
ALTER TABLE review_records ADD COLUMN risk_file TEXT;
