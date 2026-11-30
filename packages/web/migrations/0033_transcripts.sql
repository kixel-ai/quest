-- When the person last agreed at `quest login` to store their sessions' transcripts, epoch ms; null while they have not,
-- or since they turned it off, which deleted every one they sent. An upload stores only under the value it began with.
ALTER TABLE people ADD COLUMN transcripts_at INTEGER;

-- When the person last turned it off, epoch ms, or null if they never have: a `quest login` code sealed before then
-- cannot turn it on again, whenever it is approved.
ALTER TABLE people ADD COLUMN transcripts_off_at INTEGER;

-- Each read of a stored transcript by someone other than its sender, a maintainer of its session's repository, logged
-- before it is served.
CREATE TABLE transcript_reads (
	sender INTEGER NOT NULL,
	harness TEXT NOT NULL,
	session TEXT NOT NULL,
	repository_id INTEGER NOT NULL,
	reader INTEGER NOT NULL,
	read_at INTEGER NOT NULL
);
-- Its rowid, which pages the reads newest first, trails every index key, so paging needs no sort.
CREATE INDEX transcript_reads_sender ON transcript_reads (sender);
