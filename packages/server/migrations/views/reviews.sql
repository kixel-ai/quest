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
			s.round AS round, s.finding AS finding, argMax(s.reason, s.ingested_at) AS reason,
			argMax((s.carried_round, s.carried_finding), s.ingested_at) AS carried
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
	f.line_start AS line_start, tupleElement(p.carried, 1) AS carried_round, tupleElement(p.carried, 2) AS carried_finding,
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
COMMENT 'Each posted finding (notes apart) by resolved repository ID (`id`, else its name as `unresolved`) with its effective outcome, '''' while open; `carried_round` and `carried_finding` name the later round''s finding that kept it open, null where none did; `repository` is the name its latest copy was posted under';

-- Review rounds once each by resolved repository ID, PR, seat session and round: `quest review --accept` reposts a
-- round under its repository's name then, which keys apart in review_rounds once the repository is renamed.
CREATE OR REPLACE VIEW v_review_rounds AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
	if(id = 0, repository, '') AS unresolved
FROM review_rounds FINAL
ORDER BY ingested_at DESC
LIMIT 1 BY id, unresolved, number, harness, session, round
COMMENT 'Review rounds, each once by its resolved repository ID (`id`, else its name as `unresolved`), PR, session and round';

CREATE OR REPLACE VIEW v_review_runs AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
	if(id = 0, repository, '') AS unresolved
FROM review_runs FINAL
ORDER BY ingested_at DESC
LIMIT 1 BY id, unresolved, number, head, run
COMMENT 'Review runs, each once by its resolved repository ID (`id`, else its name as `unresolved`), PR, head and run';

-- 0016's review rounds, once each by the repository ID its post carried, else its name as of when it was read, under
-- the repository's shown name, so a rename keeps a PR's rounds and a reused name never shows them.
CREATE OR REPLACE VIEW v_pr_review_rounds AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders
SELECT multiIf(r.id = 0, r.repository, mapContains(names, r.id), names[r.id],
		holders[r.repository] IN (0, r.id), r.repository, concat(r.repository, ' (id ', toString(r.id), ')')) AS repository, r.number AS number,
	toString(r.head) AS head, r.run AS run, r.harness AS harness, r.session AS session, r.model AS model,
	r.effort AS effort, r.seat AS seat, r.round AS round, r.score AS score, r.findings AS findings,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(r.number)), NULL) AS pr_url
FROM v_review_rounds AS r
COMMENT 'Each recorded PR review round with its seat, model, score, and finding count';

CREATE OR REPLACE VIEW ui_pr_review_rounds AS
SELECT * FROM v_pr_review_rounds
COMMENT 'Dashboard: per-PR review rounds';

-- Each landed PR's review coverage: the head its passing or accepted review names, preferring the tested head.
CREATE OR REPLACE VIEW v_pr_review_coverage AS
WITH heads AS (
	SELECT id, unresolved, number, head, argMax(tier, ingested_at) AS tier
	FROM v_review_runs
	WHERE outcome IN ('passed', 'passed with no local reviewer', 'findings accepted')
	GROUP BY id, unresolved, number, head
), reviews AS (
	SELECT id, unresolved, number, mapFromArrays(groupArray(head), groupArray(toString(tier))) AS tiers
	FROM heads GROUP BY id, unresolved, number
)
SELECT l.repository AS repository, l.repository_id AS repository_id, l.unresolved AS unresolved, l.number AS number,
	l.title AS title, l.quest AS quest, l.head_sha AS head_sha, l.tested_head AS tested_head, l.landed_at AS landed_at,
	CAST(multiIf(
		l.tested_head IS NOT NULL AND mapContains(r.tiers, assumeNotNull(l.tested_head)), 'tested',
		mapContains(r.tiers, l.head_sha), 'head',
		notEmpty(r.tiers), 'earlier',
		'none'
	), 'Enum8(\'tested\' = 1, \'head\' = 2, \'earlier\' = 3, \'none\' = 4)') AS matched,
	multiIf(matched = 'tested', l.tested_head, matched = 'head', toNullable(l.head_sha), NULL) AS reviewed_head,
	if(isNull(reviewed_head), NULL, nullIf(r.tiers[assumeNotNull(reviewed_head)], '')) AS tier
FROM (SELECT *, if(repository_id = 0, repository, '') AS unresolved FROM v_landed) AS l
LEFT JOIN reviews AS r ON (r.id, r.unresolved, r.number) = (l.repository_id, l.unresolved, l.number)
COMMENT 'Each landed PR once per landing with the head its passing or accepted review names: `tested` (the queue-tested head), `head` (GitHub''s head), `earlier` (only other heads passed), or `none`; `reviewed_head` and its run''s `tier` are NULL unless tested or head matched, and `tier` is NULL for an unclassified run';

-- Each reviewer seat's returns on each PR it reviewed, under the model and effort that ran it and the PR's quest size
-- (else the level its session was routed at): its rounds and their cost, as the reviewing session's split over its
-- rounds plus the shares of its sub-agents at any depth; its findings net of only the superseded copies a later round
-- carried, so one superseded with nothing carrying it still counts, by outcome as v_finding_outcomes settles them,
-- superseded and unobserved (open) ones apart, each credited to the round that raised it, whichever round kept it open;
-- whether another seat reviewed one of its heads (`shared`); whether it scored a round 0 to 3, the wrong approach; its
-- fixed findings no other seat
-- raised on the same head within 3 lines (`unique_fixed`), counted only on heads another seat reviewed; and the escaped
-- bugs later found naming the PR, which it missed. `sub_cost` prices each model it and its sub-agents ran on a $200
-- subscription; `sub_cost_complete` is false where any of that spend has no multiplier.
CREATE OR REPLACE VIEW ui_reviewer_pulls AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
	(SELECT multipliers FROM v_subscription_multipliers) AS multipliers,
	-- Each sub-agent between a reviewer and a deeper one, with its parent, and each ID a reviewer had before a resume, with
	-- its last: few or none, so one scalar holds them all.
	(
		SELECT mapFromArrays(groupArray(concat(harness, ':', was)), groupArray(concat(harness, ':', now)))
		FROM (
			SELECT harness, session AS was, assumeNotNull(parent) AS now
			FROM v_sessions
			WHERE notEmpty(parent) AND role = 'reviewing'
				AND (harness, session) IN (SELECT harness, assumeNotNull(parent) FROM v_sessions WHERE notEmpty(parent) AND role = 'reviewing')
				AND (harness, session) NOT IN (SELECT harness, session FROM v_review_rounds)
			UNION ALL
			SELECT harness, arrayJoin(snapshots) AS was, session FROM v_sessions
			WHERE length(snapshots) > 1 AND has(roles, 'reviewing') AND was != session
		)
	) AS ancestors,
rounds AS (
	-- Rounds under every ID a reviewer had share its one spend.
	SELECT *, concat(harness, ':', session) AS own,
		if(mapContains(ancestors, own), substring(ancestors[own], length(harness) + 2), session) AS reviewer,
		count() OVER (PARTITION BY harness, reviewer) AS session_rounds,
		count() OVER (PARTITION BY harness, reviewer, id, unresolved) AS repository_rounds,
		count() OVER (PARTITION BY harness, reviewer, id, unresolved, number) AS pull_rounds
	FROM v_review_rounds WHERE seat != 'shadow'
),
findings AS (
	SELECT f.id AS id, f.unresolved AS unresolved, f.number AS number, r.harness AS harness, r.session AS session,
		r.round AS round, tupleElement(f.credited, 3) AS path, tupleElement(f.credited, 4) AS line, f.outcome AS outcome,
		f.carried_round IS NOT NULL AS carried, r.head AS head, r.seat AS seat
	FROM (
		-- Each copy follows the links back to its original, whose head its line must be compared on.
		SELECT *, concat(harness, ':', session, ':', toString(round)) AS turn, concat(turn, ':', toString(finding)) AS own,
			mapFromArrays(
				groupArrayIf(concat(assumeNotNull(carried_round), ':', toString(assumeNotNull(carried_finding))), carried_round IS NOT NULL)
					OVER (PARTITION BY id, unresolved, number),
				groupArrayIf(own, carried_round IS NOT NULL) OVER (PARTITION BY id, unresolved, number)
			) AS links,
			arrayFold((at, _) -> if(mapContains(links, at), links[at], at), mapKeys(links), own) AS origin,
			arrayFirst(x -> tupleElement(x, 1) = origin,
				groupArray((own, turn, path, line_start)) OVER (PARTITION BY id, unresolved, number)) AS credited
		FROM v_finding_outcomes
	) AS f
	INNER JOIN (SELECT *, concat(harness, ':', session, ':', toString(round)) AS turn FROM v_review_rounds) AS r
		ON (r.id, r.unresolved, r.number, r.turn) = (f.id, f.unresolved, f.number, tupleElement(f.credited, 2))
	WHERE r.seat != 'shadow'
),
heads AS (
	SELECT id, unresolved, number, head, uniqExact(harness, seat) AS seats
	FROM v_review_rounds WHERE seat != 'shadow' GROUP BY id, unresolved, number, head
),
raised AS (
	SELECT id, unresolved, number, head, groupArray((harness, seat, path, line)) AS raised
	FROM findings GROUP BY id, unresolved, number, head
),
by_round AS (
	SELECT f.id AS id, f.unresolved AS unresolved, f.number AS number, f.harness AS harness, f.session AS session,
		f.round AS round, count() AS raised, countIf(f.outcome = 'fixed') AS fixed, countIf(f.outcome = 'refuted') AS refuted,
		countIf(f.outcome = 'deferred') AS deferred, countIf(f.outcome = 'superseded') AS superseded,
		countIf(f.outcome = 'superseded' AND f.carried) AS carried,
		countIf(f.outcome = '') AS open,
		countIf(f.outcome = 'fixed' AND h.seats > 1 AND NOT arrayExists(x -> (tupleElement(x, 1), tupleElement(x, 2)) != (f.harness, f.seat)
			AND tupleElement(x, 3) = f.path
			AND (tupleElement(x, 4) IS NULL OR f.line IS NULL OR abs(toInt64(tupleElement(x, 4)) - toInt64(f.line)) <= 3), g.raised))
			AS unique_fixed
	FROM findings AS f
	LEFT JOIN heads AS h ON (h.id, h.unresolved, h.number, h.head) = (f.id, f.unresolved, f.number, f.head)
	LEFT JOIN raised AS g ON (g.id, g.unresolved, g.number, g.head) = (f.id, f.unresolved, f.number, f.head)
	GROUP BY id, unresolved, number, harness, session, round
),
-- Each session's spend at its own models' multipliers, capped at the session's total as ui_spend caps it.
priced AS (
	SELECT *, arraySum(m -> tupleElement(m, 'cost'), models) AS recorded, if(recorded > cost, cost / recorded, 1) AS scale,
		arrayFilter(m -> mapContains(multipliers, ifNull(tupleElement(m, 'model'), '')), models) AS known,
		cost_complete AND cost - recorded <= 1e-9
			AND arrayAll(m -> tupleElement(m, 'cost') = 0 OR mapContains(multipliers, ifNull(tupleElement(m, 'model'), '')), models)
			AS sub_complete,
		if(empty(known) AND NOT sub_complete, NULL,
			scale * arraySum(m -> tupleElement(m, 'cost') / multipliers[ifNull(tupleElement(m, 'model'), '')], known)) AS sub_cost
	FROM v_priced_sessions
),
reviewing AS (
	SELECT *,
		-- Eight hops up at most, so a cycle ends. A session with rounds of its own is no hop.
		substring(arrayFold((at, _) -> if(mapContains(ancestors, at), ancestors[at], at), range(8),
			concat(harness, ':', assumeNotNull(parent))), length(harness) + 2) AS reviewer,
		if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved
	FROM priced WHERE notEmpty(parent) AND role = 'reviewing'
),
children AS (
	SELECT harness, reviewer, id, unresolved, number, sum(cost / length(pulls)) AS cost, min(cost_complete) AS cost_complete,
		sumOrNull(sub_cost / length(pulls)) AS sub_cost, min(sub_complete) AS sub_complete
	FROM reviewing ARRAY JOIN pulls AS number
	GROUP BY harness, reviewer, id, unresolved, number
),
unscoped AS (
	SELECT harness, reviewer, id, unresolved, sum(cost) AS cost, min(cost_complete) AS cost_complete,
		sumOrNull(sub_cost) AS sub_cost, min(sub_complete) AS sub_complete
	FROM reviewing WHERE empty(pulls)
	GROUP BY harness, reviewer, id, unresolved
),
pulls AS (
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, title, size
	FROM v_pulls
),
landed AS (
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, min(landed_at) AS landed_at
	FROM v_landed GROUP BY id, unresolved, number
),
bugs AS (
	SELECT repository_id AS id, culprit AS number, count() AS bugs
	FROM v_breakage_links WHERE culprit != 0 GROUP BY id, number
)
SELECT multiIf(r.id = 0, r.unresolved, mapContains(names, r.id), names[r.id],
		holders[any(r.repository)] IN (0, r.id), any(r.repository), concat(any(r.repository), ' (id ', toString(r.id), ')'))
		AS repository,
	r.id AS repository_id, r.number AS number, any(nullIf(p.title, '')) AS title,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(r.number)), NULL) AS pr_url,
	any(if(l.landed_at = toDateTime64(0, 3, 'UTC'), NULL, l.landed_at)) AS landed_at, coalesce(p.size, s.size) AS size,
	r.harness AS harness, r.model AS model, r.effort AS effort, r.seat AS seat,
	concat('reviewer:', ifNull(size, '-'), ':', harness, ':', model, ':', effort, ':', seat) AS cell,
	minOrNullIf(s.start, s.session != '') AS started_at,
	-- Keep the earliest real draw across restarts, even if a prior head was excluded. Preserve that order
	-- for readers merging a PR's seats.
	minMap(minMap(mapApply((k, v) -> (k, (v = 'excluded', s.start, s.session, v)), s.experiments)))
		OVER (PARTITION BY r.id, r.unresolved, r.number, r.harness, r.seat) AS draws,
	mapApply((k, v) -> (k, v.4), draws) AS experiments,
	count() AS rounds, toInt64(sum(o.raised)) - toInt64(sum(o.carried)) AS findings, sum(o.fixed) AS fixed, sum(o.refuted) AS refuted,
	sum(o.deferred) AS deferred, sum(o.superseded) AS superseded, sum(o.open) AS open, sum(o.unique_fixed) AS unique_fixed,
	(max(h.seats) > 1)::Bool AS shared,
	(countIf(r.score <= 3) > 0)::Bool AS wrong_approach, any(ifNull(b.bugs, 0)) AS missed_bugs,
	sum(s.cost / r.session_rounds + c.cost / r.pull_rounds + u.cost / r.repository_rounds) AS cost,
	sumOrNull(arrayReduce('sumOrNull', [s.sub_cost / r.session_rounds, c.sub_cost / r.pull_rounds,
		u.sub_cost / r.repository_rounds])) AS sub_cost,
	(countIf(s.session = '' OR NOT s.sub_complete OR (c.reviewer != '' AND NOT c.sub_complete)
		OR (u.reviewer != '' AND NOT u.sub_complete)) = 0)::Bool AS sub_cost_complete,
	countIf(s.session = '' OR NOT s.cost_complete OR (c.reviewer != '' AND NOT c.cost_complete)
		OR (u.reviewer != '' AND NOT u.cost_complete)) AS incomplete_rounds
FROM rounds AS r
LEFT JOIN by_round AS o ON (o.id, o.unresolved, o.number, o.harness, o.session, o.round)
	= (r.id, r.unresolved, r.number, r.harness, r.session, r.round)
LEFT JOIN priced AS s ON s.harness = r.harness AND s.session = r.reviewer
LEFT JOIN children AS c ON c.harness = r.harness AND c.reviewer = r.reviewer AND c.id = r.id
	AND c.unresolved = r.unresolved AND c.number = r.number
LEFT JOIN unscoped AS u ON u.harness = r.harness AND u.reviewer = r.reviewer AND u.id = r.id
	AND u.unresolved = r.unresolved
LEFT JOIN pulls AS p ON (p.id, p.unresolved, p.number) = (r.id, r.unresolved, r.number)
LEFT JOIN landed AS l ON (l.id, l.unresolved, l.number) = (r.id, r.unresolved, r.number)
LEFT JOIN heads AS h ON (h.id, h.unresolved, h.number, h.head) = (r.id, r.unresolved, r.number, r.head)
LEFT JOIN bugs AS b ON (b.id, b.number) = (r.id, r.number)
GROUP BY r.id, r.unresolved, r.number, size, r.harness, r.model, r.effort, r.seat
COMMENT 'Dashboard: each reviewer seat''s rounds, API list-price and $200 subscription-effective cost, findings by outcome (superseded and open apart), wrong-approach score, unique fixed catches, and missed escaped bugs on each PR it reviewed';

CREATE OR REPLACE VIEW v_review_scores AS
WITH landed AS (
	SELECT repository_id AS id, number, min(landed_at) AS landed_at
	FROM v_landed WHERE repository_id != 0 GROUP BY id, number
), mature AS (
	SELECT l.id AS id, l.number AS number,
		countIf(b.culprit != 0 AND b.at <= l.landed_at + INTERVAL 7 DAY AND l.landed_at <= b.escapes_until) > 0 AS escaped
	FROM landed AS l LEFT JOIN v_breakage_links AS b ON b.repository_id = l.id AND b.culprit = l.number
	WHERE l.landed_at <= now64(3) - INTERVAL 7 DAY
	GROUP BY l.id, l.number
)
SELECT toMonday(if(s.session = '', r.named_at, s.start)) AS week, r.seat AS seat, r.model AS model, r.effort AS effort,
	r.score AS score, count() AS rounds,
	uniqExactIf((r.id, r.number), m.id != 0) AS mature_prs,
	uniqExactIf((r.id, r.number), m.escaped) AS escaped_prs_7d
FROM v_review_rounds AS r LEFT JOIN (SELECT harness, arrayJoin(snapshots) AS session, start FROM v_sessions) AS s
	ON s.harness = r.harness AND s.session = r.session
LEFT JOIN mature AS m ON r.id = m.id AND r.number = m.number
WHERE r.seat != 'shadow' AND r.score IS NOT NULL
GROUP BY week, seat, model, effort, score
ORDER BY week, seat, model, effort, score
COMMENT 'Weekly gating reviewer score distributions with distinct PRs aged seven days and those with escapes in their first week, per score bucket';
