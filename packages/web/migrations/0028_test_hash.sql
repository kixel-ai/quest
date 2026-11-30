-- Each failed test's hash, as `test_passes` keeps a pass, so judging reads an attempt's failures in hash order beside
-- the sorted passes rows, a page and a row at a time. Null on a row a Worker before it wrote, which judging hashes
-- before it reads any.
ALTER TABLE test_results ADD COLUMN hash TEXT;
CREATE INDEX test_results_hash ON test_results (repository_id, artifact, hash);
