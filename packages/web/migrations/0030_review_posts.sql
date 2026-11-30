-- Each `quest review` run posted to the `posts` stream: what it settled on a PR's head, in place of the PR body's
-- `## Review` record. `id` is the post's log key and the run's place in it, so a rebuild writes the same rows.
CREATE TABLE review_records (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	id TEXT NOT NULL,
	head TEXT NOT NULL,
	base_ref TEXT NOT NULL,
	-- The merge base the run diffed the head from.
	base TEXT NOT NULL,
	tier TEXT NOT NULL,
	reason TEXT NOT NULL,
	-- The classifier's own tier, lower when a reviewer raised it.
	classified TEXT NOT NULL,
	class TEXT,
	-- The classifier's seat and session; null when a path held high or the default set the tier.
	classifier_harness TEXT,
	classifier_model TEXT,
	classifier_effort TEXT,
	classifier_session TEXT,
	-- `passed`, `passed with no local reviewer`, `findings accepted`, or `findings open`.
	outcome TEXT NOT NULL,
	-- Who posted it, and whether they could push to the repository when they did: only a writer's run gates.
	sender INTEGER NOT NULL,
	writer INTEGER NOT NULL,
	-- When it was accepted, epoch ms.
	at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, number, id)
);
CREATE INDEX review_records_latest ON review_records (repository_id, number, writer, at);

-- A posted round's seat role (`pick`, `shadow`, or `second`), session, score, and the run that posted it; null on an
-- online reviewer's round.
ALTER TABLE review_rounds ADD COLUMN seat TEXT;
ALTER TABLE review_rounds ADD COLUMN session TEXT;
ALTER TABLE review_rounds ADD COLUMN score INTEGER;
ALTER TABLE review_rounds ADD COLUMN rationale TEXT;
ALTER TABLE review_rounds ADD COLUMN record TEXT;

-- A posted run, round, or finding that changes marks its PR, whose workflow points count posted rounds, as the
-- triggers in 0020 mark what else the series read. An online reviewer's rows are no posts and mark nothing.
CREATE TRIGGER workflow_review_record_insert AFTER INSERT ON review_records BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, NEW.number);
END;
CREATE TRIGGER workflow_review_record_delete AFTER DELETE ON review_records BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (OLD.repository_id, OLD.number);
END;
CREATE TRIGGER workflow_review_round_insert AFTER INSERT ON review_rounds WHEN NEW.origin = 'post' BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, NEW.number);
END;
CREATE TRIGGER workflow_review_round_update AFTER UPDATE ON review_rounds WHEN NEW.origin = 'post' BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, NEW.number);
END;
CREATE TRIGGER workflow_review_round_delete AFTER DELETE ON review_rounds WHEN OLD.origin = 'post' BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (OLD.repository_id, OLD.number);
END;
CREATE TRIGGER workflow_review_finding_insert AFTER INSERT ON review_findings WHEN NEW.origin = 'post' BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, NEW.number);
END;
CREATE TRIGGER workflow_review_finding_update AFTER UPDATE ON review_findings WHEN NEW.origin = 'post' BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, NEW.number);
END;
CREATE TRIGGER workflow_review_finding_delete AFTER DELETE ON review_findings WHEN OLD.origin = 'post' BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (OLD.repository_id, OLD.number);
END;

-- Whether a closed PR's tier and reason are those of the writer's posted run that counted when it closed, which a later
-- read of its body leaves in place; else they are its body's.
ALTER TABLE closed_pulls ADD COLUMN posted_risk INTEGER NOT NULL DEFAULT 0;
