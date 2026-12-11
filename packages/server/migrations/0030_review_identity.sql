-- 0010's v_finding_outcomes keyed by resolved repository ID, so a renamed or transferred repository's findings posted
-- under its former name read back under its ID, and a verdict, supersession or order posted under either name settles
-- them. As ui_reviewers resolves outcomes, each row takes the ID of the round it names, posted under the name it gives;
-- one whose round no post holds takes its own post's ID, else the name's holder when it was read. A finding reposted
-- under the new name (`quest review --accept`) keeps its latest copy, whose path and starting line it carries.
CREATE OR REPLACE VIEW v_finding_outcomes AS
WITH
	(SELECT aliases FROM v_alias_lookup) AS aliases,
	posted AS (
		SELECT repository, number, harness, session, round,
			if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id
		FROM review_rounds FINAL
	),
	findings AS (
		SELECT if(p.id != 0, p.id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= if(f.ingested_at < toDateTime64('2000-01-01', 3, 'UTC'), addMilliseconds(f.ingested_at, 3155760000000), f.ingested_at), aliases[f.repository]), 2)) AS id,
			if(id = 0, f.repository, '') AS unresolved, f.repository AS repository, f.number AS number, f.harness AS harness,
			f.session AS session, f.round AS round, f.finding AS finding, f.severity AS severity, f.path AS path,
			f.line_start AS line_start
		FROM review_findings AS f FINAL
		LEFT JOIN posted AS p ON (p.repository, p.number, p.harness, p.session, p.round)
			= (f.repository, f.number, f.harness, f.session, f.round)
		WHERE NOT f.note
		ORDER BY f.ingested_at DESC
		LIMIT 1 BY id, unresolved, number, harness, session, round, finding
	),
	verdicts AS (
		SELECT multiIf(p.id != 0, p.id, o.repository_id != 0, o.repository_id,
				tupleElement(arrayLast(x -> tupleElement(x, 1) <= o.named_at, aliases[o.repository]), 2)) AS id,
			if(id = 0, o.repository, '') AS unresolved, o.number AS number, o.harness AS harness, o.session AS session,
			o.round AS round, o.finding AS finding, argMax(o.outcome, o.ingested_at) AS outcome,
			argMax(o.reason, o.ingested_at) AS reason
		FROM finding_outcomes AS o FINAL
		LEFT JOIN posted AS p ON (p.repository, p.number, p.harness, p.session, p.round)
			= (o.repository, o.number, o.harness, o.session, o.round)
		GROUP BY id, unresolved, number, harness, session, round, finding
	),
	supersessions AS (
		SELECT if(p.id != 0, p.id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= if(s.ingested_at < toDateTime64('2000-01-01', 3, 'UTC'), addMilliseconds(s.ingested_at, 3155760000000), s.ingested_at), aliases[s.repository]), 2)) AS id,
			if(id = 0, s.repository, '') AS unresolved, s.number AS number, s.harness AS harness, s.session AS session,
			s.round AS round, s.finding AS finding, argMax(s.reason, s.ingested_at) AS reason
		FROM finding_supersessions AS s FINAL
		LEFT JOIN posted AS p ON (p.repository, p.number, p.harness, p.session, p.round)
			= (s.repository, s.number, s.harness, s.session, s.round)
		GROUP BY id, unresolved, number, harness, session, round, finding
	),
	-- One owner per round, the person who posted its first order, so a round replayed through the Worker and direct
	-- ingest reads as one finding; ties break by ID, never by when a copy was ingested.
	rounds AS (
		SELECT if(p.id != 0, p.id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= if(o.ingested_at < toDateTime64('2000-01-01', 3, 'UTC'), addMilliseconds(o.ingested_at, 3155760000000), o.ingested_at), aliases[o.repository]), 2)) AS id,
			if(id = 0, o.repository, '') AS unresolved, o.number AS number, o.harness AS harness, o.session AS session,
			o.round AS round, argMin(o.github_id, (o.review_order, o.github_id)) AS github_id,
			argMin(o.seat, (o.review_order, o.github_id)) AS seat, min(o.review_order) AS first_order
		FROM review_round_orders AS o FINAL
		LEFT JOIN posted AS p ON (p.repository, p.number, p.harness, p.session, p.round)
			= (o.repository, o.number, o.harness, o.session, o.round)
		GROUP BY id, unresolved, number, harness, session, round
	),
	seats AS (
		SELECT id, unresolved, number, seat, github_id, groupArray((harness, session, first_order)) AS ordered
		FROM rounds
		GROUP BY id, unresolved, number, seat, github_id
	)
SELECT f.id AS id, f.unresolved AS unresolved, f.repository AS repository, f.number AS number, f.harness AS harness,
	f.session AS session, f.round AS round, f.finding AS finding, f.severity AS severity, f.path AS path,
	f.line_start AS line_start,
	multiIf(
		o.outcome NOT IN ('', 'superseded'), o.outcome,
		p.reason != '' OR arrayExists(
			x -> x.3 > r.first_order AND (x.1 != f.harness OR x.2 != f.session), s.ordered
		), 'superseded',
		''
	) AS outcome,
	multiIf(o.outcome NOT IN ('', 'superseded'), o.reason, p.reason != '', p.reason, NULL) AS reason
FROM findings AS f
LEFT JOIN verdicts AS o ON (o.id, o.unresolved, o.number, o.harness, o.session, o.round, o.finding)
	= (f.id, f.unresolved, f.number, f.harness, f.session, f.round, f.finding)
LEFT JOIN supersessions AS p ON (p.id, p.unresolved, p.number, p.harness, p.session, p.round, p.finding)
	= (f.id, f.unresolved, f.number, f.harness, f.session, f.round, f.finding)
LEFT JOIN rounds AS r ON (r.id, r.unresolved, r.number, r.harness, r.session, r.round)
	= (f.id, f.unresolved, f.number, f.harness, f.session, f.round)
LEFT JOIN seats AS s ON (s.id, s.unresolved, s.number, s.seat, s.github_id) = (r.id, r.unresolved, r.number, r.seat, r.github_id)
COMMENT 'Each posted finding (notes apart) by resolved repository ID (`id`, else its name as `unresolved`) with its effective outcome, '''' while open; `repository` is the name its latest copy was posted under';

-- Review runs once each by resolved repository ID, PR, head and run, as v_review_rounds keeps rounds: a run reposted
-- under a renamed repository's new name keys apart in review_runs.
CREATE OR REPLACE VIEW v_review_runs AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
	if(id = 0, repository, '') AS unresolved
FROM review_runs FINAL
ORDER BY ingested_at DESC
LIMIT 1 BY id, unresolved, number, head, run
COMMENT 'Review runs, each once by its resolved repository ID (`id`, else its name as `unresolved`), PR, head and run';

-- Each writing session's spend on each model, by the repository ID its sender carried, else the one its name resolved
-- to when it was read, so `quest review` and `quest writer` find a renamed repository's writers under its ID.
CREATE OR REPLACE VIEW v_writer_spend AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT harness, session, start, arm, cohort, pulls, tupleElement(m, 'model') AS model, tupleElement(m, 'effort') AS effort,
	tupleElement(m, 'cost') AS cost, repository,
	if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
	if(id = 0, repository, '') AS unresolved
FROM v_sessions
LEFT ARRAY JOIN models AS m
WHERE role IN ('implementing', 'iterating')
COMMENT 'Implementing and iterating sessions'' spend per model, by resolved repository ID (`id`, else its name as `unresolved`); `cost` is the session''s whole spend on the model, over all its `pulls`';
