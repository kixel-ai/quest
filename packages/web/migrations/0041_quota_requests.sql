-- Quest's own request attempts in the UTC clock hour preceding the sample. Older senders leave this unknown.
ALTER TABLE github_samples ADD COLUMN requests INTEGER;
