-- A writer flag by itself does not prove GitHub push access was checked.
ALTER TABLE review_records ADD COLUMN push_verified INTEGER NOT NULL DEFAULT 0;
