-- Each repository's default-branch push runs, which every red-run lookup reads, apart from the pull request runs that
-- make up most of the table.
CREATE INDEX runs_pushed ON runs (repository_id, id) WHERE event = 'push' AND on_default = 1;
