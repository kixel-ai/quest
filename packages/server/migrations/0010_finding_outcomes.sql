-- Who posted each review round and its forge-issued order, and one effective outcome per posted finding: an explicit
-- verdict (fixed, refuted, deferred) outranks a supersession whichever arrives, replays, or merges first, and a finding
-- with neither is superseded when a post says so or the same person's newer ordered session holds its seat on the PR.

-- Each order a reviewing run gave one of its rounds, with the GitHub user ID of who posted it, as both the Worker's posts
-- and an ingest token name them; an acceptance gives none. A round keeps its first (lowest) order, so a repeat or replay
-- of it later never moves it.
CREATE TABLE IF NOT EXISTS review_round_orders (
	repository LowCardinality(String),
	number UInt32,
	harness LowCardinality(String),
	session String,
	round UInt16,
	seat LowCardinality(String),
	github_id UInt64,
	review_order UInt64 COMMENT 'The id of the quest review status the run set before posting.',
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository, number, harness, session, round, github_id, review_order)
COMMENT 'Forge-issued orders of posted review rounds; v_finding_outcomes reads each round''s first';

-- What replaced a posted finding: a later round carried it, a new session dropped it, or the Worker found a newer
-- session in its seat. Kept apart from finding_outcomes, whose verdicts it never replaces however rows merge.
CREATE TABLE IF NOT EXISTS finding_supersessions (
	repository LowCardinality(String),
	number UInt32,
	harness LowCardinality(String),
	session String,
	round UInt16,
	finding UInt16,
	reason String,
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository, number, harness, session, round, finding)
COMMENT 'Superseded posted findings, keyed like review_findings; v_finding_outcomes ranks verdicts above them';

-- Each posted finding (notes apart) with its effective outcome, '' while open: its verdict, else superseded when a
-- supersession names it or the same person's newer ordered session holds its seat on the PR.
CREATE OR REPLACE VIEW v_finding_outcomes AS
WITH
	-- One owner per round, the person who posted its first order, so a round replayed through the Worker and direct
	-- ingest reads as one finding; ties break by ID, never by when a copy was ingested.
	rounds AS (
		SELECT repository, number, harness, session, round, argMin(o.github_id, (o.review_order, o.github_id)) AS github_id,
			argMin(o.seat, (o.review_order, o.github_id)) AS seat, min(o.review_order) AS first_order
		FROM review_round_orders AS o FINAL
		GROUP BY repository, number, harness, session, round
	),
	seats AS (
		SELECT repository, number, seat, github_id, groupArray((harness, session, first_order)) AS ordered
		FROM rounds
		GROUP BY repository, number, seat, github_id
	)
SELECT f.repository AS repository, f.number AS number, f.harness AS harness, f.session AS session, f.round AS round,
	f.finding AS finding, f.severity AS severity,
	multiIf(
		o.outcome NOT IN ('', 'superseded'), o.outcome,
		p.reason != '' OR arrayExists(
			x -> x.3 > r.first_order AND (x.1 != f.harness OR x.2 != f.session), s.ordered
		), 'superseded',
		''
	) AS outcome,
	multiIf(o.outcome NOT IN ('', 'superseded'), o.reason, p.reason != '', p.reason, NULL) AS reason
FROM review_findings AS f FINAL
LEFT JOIN finding_outcomes AS o FINAL ON o.repository = f.repository AND o.number = f.number
	AND o.harness = f.harness AND o.session = f.session AND o.round = f.round AND o.finding = f.finding
LEFT JOIN finding_supersessions AS p FINAL ON p.repository = f.repository AND p.number = f.number
	AND p.harness = f.harness AND p.session = f.session AND p.round = f.round AND p.finding = f.finding
LEFT JOIN rounds AS r ON r.repository = f.repository AND r.number = f.number AND r.harness = f.harness
	AND r.session = f.session AND r.round = f.round
LEFT JOIN seats AS s ON s.repository = r.repository AND s.number = r.number AND s.seat = r.seat AND s.github_id = r.github_id
WHERE NOT f.note;
