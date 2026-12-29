-- Effective API-value-per-dollar multipliers on $200/mo subscriptions (Claude Ultra, ChatGPT Pro 20x, Google AI
-- Ultra 20x), from https://mypriors.com/subsidies (2026-12-28). Claude Ultra figures divide out Anthropic's temporary
-- 2x holiday promotion (Dec 21–Jan 3) so historical views stay on steady-state SemiAnalysis measurements; GPT-6.3 Astra
-- and Gemini 4 Neon reflect matured readings. Models not listed yield NULL in subscription-effective views so unmapped
-- historical or pay-as-you-go models never mix API dollars into subscription-dollar sums.
-- Refresh when a vendor changes $200 plan quotas or releases a new model.
CREATE OR REPLACE VIEW v_subscription_multipliers AS
SELECT map(
	'claude-opus-5-6', 57.32,
	'claude-sonnet-5-6', 42.70,
	'claude-opus-5-5', 58.60,
	'claude-sonnet-5-5', 42.70,
	'claude-haiku-5-5', 38.40,
	'claude-fable-5-2', 12.30,
	'claude-opus-5', 86.38,
	'claude-sonnet-5', 60.15,
	'claude-opus-4-8', 60.15,
	'claude-fable-5', 23.56,
	'claude-fable-5-1', 12.40,
	'gpt-6.3-astra', 52.40,
	'gpt-6.2-sol', 22.40,
	'gpt-6.2-astra', 17.70,
	'gpt-6.1-sol', 20.84,
	'gpt-6.1-terra', 22.40,
	'gpt-6-astra', 28.67,
	'gpt-6-sol', 29.52,
	'gpt-6-luna', 13.53,
	'gemini-4-neon', 52.20,
	'gemini-4-carbon', 17.40,
	'gemini-4-hydrogen', 52.20,
	'gemini-4-hydrogen-tiered', 52.20,
	'gemini-helium', 52.08,
	'gemini-4', 41.71,
	'gemini-3.8-flash', 41.71
) AS multipliers
COMMENT 'API-value-per-dollar multipliers on $200/mo subscriptions by model ID (mypriors.com/subsidies steady-state, 2026-12-28)';

-- Each seat window's readings in time order, one per instant whichever hosts sent it, and the burn since the previous
-- reading. Use rises against the highest earlier reading of the same period, so interleaved hosts' rounding never
-- counts twice. A period ends at a reset or a refund. A reset moves the reset time forward by over an hour, either
-- once the previous one passed or as use fell; jitter under an hour never resets. A refund is use falling with a grant
-- claimed since the previous reading. A reset's first reading burned its whole use, while a refund's burn is unknown
-- (NULL). Any other fall over a point is ambiguous: its burn is unknown, and later rises still count only past the
-- period's earlier high, so a glitch never invents burn. A gap over three five-minute ticks is flagged; its burn still
-- counts, since use is cumulative within a period, but it cannot be placed in time.
-- Every step windows over the table's own key order, which ClickHouse reads without sorting; a GROUP BY would lose it.
-- Copies of one instant (a retry, or hosts reading the seat together) sort next to each other and agree, so each
-- reading but the first at its instant is dropped.
CREATE OR REPLACE VIEW v_subscription_quota AS
WITH
	copies AS (
		SELECT provider, account, pool, window, at, used_percent, resets_at, monthly_usd, share_of_weekly, grant,
			grant_result, grant_at,
			ifNull(lagInFrame(toNullable(at)) OVER (PARTITION BY provider, account, pool, window ORDER BY at
				ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) = at, false) AS copy
		FROM subscription_quota_samples
	),
	readings AS (SELECT * EXCEPT (copy) FROM copies WHERE NOT copy),
	steps AS (
		SELECT *,
			lagInFrame(toNullable(at)) OVER previous AS prev_at,
			lagInFrame(toNullable(used_percent)) OVER previous AS prev_used,
			lagInFrame(resets_at) OVER previous AS prev_resets_at,
			used_percent < prev_used - 1 AS dropped,
			multiIf(
				prev_at IS NULL, 'first',
				ifNull(prev_resets_at <= at AND (resets_at > prev_resets_at + INTERVAL 1 HOUR
					OR (resets_at IS NULL AND (dropped OR used_percent = 0))), false), 'reset',
				ifNull(dropped AND grant_at > prev_at, false), 'refund',
				ifNull(dropped AND resets_at > prev_resets_at + INTERVAL 1 HOUR, false), 'reset',
				ifNull(dropped, false), 'ambiguous',
				'') AS boundary
		FROM readings
		WINDOW previous AS (PARTITION BY provider, account, pool, window ORDER BY at ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)
	),
	periods AS (
		SELECT *, sum(boundary IN ('first', 'reset', 'refund')) OVER (PARTITION BY provider, account, pool, window ORDER BY at
			ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS period
		FROM steps
	)
SELECT provider, pool, account, window, at, used_percent, resets_at, monthly_usd, share_of_weekly, grant, grant_result,
	grant_at, period, boundary,
	dateDiff('second', prev_at, at) AS interval_seconds,
	toBool(ifNull(interval_seconds > 900, false)) AS gap,
	-- Periods only increase, so the greatest earlier (period, use) holds this period's highest use on any row that does
	-- not start one.
	multiIf(boundary = 'reset', used_percent, boundary = '', greatest(0, used_percent - tupleElement(
		max((period, used_percent)) OVER (PARTITION BY provider, account, pool, window ORDER BY at
			ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 2)), NULL) AS delta_percent,
	if(window = 'seven_day', delta_percent / 100 * monthly_usd / 4.33, NULL) AS capacity_usd
FROM periods
COMMENT 'Subscription quota readings per seat window with positive burn since the previous reading, period boundaries, gaps, and full-capacity weekly $';

-- Each pool's day: weekly burn (five-hour and scoped windows excluded), its full-capacity $ at each reading's own price,
-- realized seat $ (each seat's monthly price prorated over the day's calendar month, counted once per seat and split
-- over the pools it supplies by their weekly burn, evenly on a day with none), and the API list-price $ of sessions on
-- the pool's harness (agy split by model family). Sessions name no seat, so the join is pool-wide. An unpriced seat
-- leaves the pool's $ NULL rather than partial, as does an agy session's cost its models leave unattributed for API $
-- completeness. `coverage` is the share of the day's five-minute ticks with a weekly reading of the pool's seats.
CREATE OR REPLACE VIEW v_subscription_cost AS
WITH
	weekly AS (
		SELECT toDate(at) AS day, provider, pool, account, sum(ifNull(delta_percent, 0)) AS burn,
			countIf(delta_percent IS NULL AND boundary != 'first') AS unknown_intervals, countIf(gap) AS gaps,
			if(countIf(delta_percent > 0 AND monthly_usd IS NULL) = 0, sum(ifNull(capacity_usd, 0)), NULL) AS capacity,
			uniqExact(toStartOfFiveMinutes(at)) / 288 AS coverage, countIf(monthly_usd IS NULL) AS unpriced,
			sum(ifNull(monthly_usd, 0)) AS price_sum, count(monthly_usd) AS priced
		FROM v_subscription_quota WHERE window = 'seven_day'
		GROUP BY day, provider, pool, account
	),
	-- A seat's day costs its average price over its readings in every pool, once, split over those pools.
	pools AS (
		SELECT day, provider, pool, account, burn, unknown_intervals, gaps, capacity, coverage,
			if(sum(unpriced) OVER seat = 0,
				sum(price_sum) OVER seat / sum(priced) OVER seat / toDayOfMonth(toLastDayOfMonth(day)), NULL)
			* if(sum(burn) OVER seat > 0, burn / sum(burn) OVER seat, 1 / count() OVER seat) AS seat_share
		FROM weekly
		WINDOW seat AS (PARTITION BY day, provider, account)
	),
	api AS (
		SELECT toDate(start) AS day,
			multiIf(harness = 'codex', 'codex', harness = 'claude', 'claude',
				harness = 'agy' AND startsWith(ifNull(tupleElement(part, 1), ''), 'gemini'), 'gemini',
				harness = 'agy' AND tupleElement(part, 1) IS NOT NULL, 'antigravity_claude_gpt', '') AS pool,
			sum(tupleElement(part, 2)) AS api_usd, min(complete) AS api_complete
		FROM (
			WITH arraySum(m -> tupleElement(m, 'cost'), models) AS recorded, if(recorded > cost, cost / recorded, 1) AS scale
			SELECT start, harness, cost_complete AND (harness != 'agy' OR cost <= recorded + 1e-9) AS complete,
				arrayConcat(arrayMap(m -> (tupleElement(m, 'model'), tupleElement(m, 'cost') * scale), models),
					[(NULL, greatest(0, cost - recorded))]) AS parts
			FROM v_priced_sessions WHERE harness IN ('codex', 'claude', 'agy')
		) ARRAY JOIN parts AS part
		GROUP BY day, pool
		HAVING pool != ''
	)
SELECT p.day AS day, provider, p.pool AS pool, count() AS accounts, sum(burn) AS weekly_burn_percent,
	if(count(capacity) = count(), sum(ifNull(capacity, 0)), NULL) AS capacity_usd,
	if(count(seat_share) = count(), sum(ifNull(seat_share, 0)), NULL) AS seat_usd,
	-- A pool-day no session ran on joins nothing: zero API $, completely priced.
	ifNull(any(a.api_usd), 0) AS api_usd, countIf(a.pool != '') = 0 OR any(a.api_complete) AS api_complete,
	api_usd / nullIf(seat_usd, 0) AS api_per_usd,
	avg(coverage) AS coverage, sum(gaps) AS gaps, sum(unknown_intervals) AS unknown_intervals
FROM pools AS p
LEFT JOIN api AS a ON a.day = p.day AND a.pool = p.pool
GROUP BY day, provider, pool
COMMENT 'Subscription pools per day: weekly burn, full-capacity and realized seat $, API list-price $ of the pool''s sessions, and realized API $ per $1';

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
WHERE hasAny(roles, ['implementing', 'iterating'])
COMMENT 'Implementing and iterating sessions'' spend per model, by resolved repository ID (`id`, else its name as `unresolved`); `cost` is the session''s whole spend on the model, over all its `pulls`';

-- Sizing every session joins them all to their quests and PRs, so spend_windows keeps the result, refreshed every five
-- minutes from whole deduplicated sessions: adding up arrivals instead would count a resent or resumed one again.
CREATE OR REPLACE VIEW v_spend_windows AS
WITH (SELECT multipliers FROM v_subscription_multipliers) AS multipliers,
	(SELECT names FROM v_repository_lookup) AS names,
	(SELECT holders FROM v_repository_lookup) AS holders
SELECT days, toDate(start) AS day, repository, role, size, harness, tupleElement(part, 1) AS model,
	tupleElement(part, 2) AS effort, host, uniqExactState(toString(harness), session) AS sessions_state,
	sum(tupleElement(part, 3)) AS spend, sumIf(tupleElement(part, 3), attributed) AS attributed_spend,
	sumOrNullIf(tupleElement(part, 3) / multipliers[ifNull(tupleElement(part, 1), '')],
		mapContains(multipliers, ifNull(tupleElement(part, 1), ''))) AS sub_spend,
	sumOrNullIf(tupleElement(part, 3) / multipliers[ifNull(tupleElement(part, 1), '')],
		attributed AND mapContains(multipliers, ifNull(tupleElement(part, 1), ''))) AS attributed_sub_spend,
	countIf(i = 1 AND NOT exact) AS incomplete_count,
	sumMapIf(mapFromArrays(reasons, arrayMap(x -> toUInt64(1), reasons)), i = 1 AND NOT exact) AS incomplete_reasons,
	countIf(NOT tupleElement(part, 4)) AS incomplete_parts
FROM (
	WITH arrayAll(m -> tupleElement(m, 'complete'), models) AS priced_models,
		arraySum(m -> tupleElement(m, 'cost'), models) AS recorded, if(recorded > cost, cost / recorded, 1) AS scale
	SELECT harness, session, start,
		multiIf(mapContains(names, id), names[id], holders[repository] = 0, repository,
			concat(repository, ' (id ', toString(id), ')')) AS repository,
		role, size, host,
		notEmpty(pulls) OR notEmpty(ifNull(quest, '')) AS attributed,
		cost_complete AS exact,
		if(empty(unpriced_codes), ['unspecified'], unpriced_codes) AS reasons,
		arrayConcat(
			arrayMap(m -> (tupleElement(m, 'model'), tupleElement(m, 'effort'), tupleElement(m, 'cost') * scale,
				tupleElement(m, 'complete')), models),
			[(NULL, NULL, greatest(0, cost - recorded), complete OR NOT priced_models)]
		) AS parts
	FROM v_sized_sessions
)
ARRAY JOIN parts AS part, arrayEnumerate(parts) AS i
ARRAY JOIN [1, 7, 30] AS days
WHERE start BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
	AND (i < length(parts) OR i = 1 OR tupleElement(part, 3) > 1e-9 OR NOT tupleElement(part, 4))
GROUP BY days, day, repository, role, size, harness, model, effort, host
COMMENT 'Session API list-price and $200 subscription-effective spend per window, day, repository, role, size (v_sized_sessions), harness, model, effort, and host, computed now; read ui_spend';

CREATE OR REPLACE VIEW ui_spend AS
SELECT * EXCEPT refreshed_at FROM spend_windows
COMMENT 'Dashboard: session API list-price and $200 subscription-effective spend per window, day, repository, role, size (v_sized_sessions), harness, model, effort, and host, as of the last five-minute refresh';

-- One row per ended PR and model, including a missing model for unexplained spend or absent telemetry.
CREATE OR REPLACE VIEW v_wasted_spend AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases, (SELECT multipliers FROM v_subscription_multipliers) AS multipliers,
ended AS (
	SELECT p.repository AS repository, p.repository_id AS repository_id, p.unresolved AS unresolved, p.number AS number,
		l.landed_at IS NOT NULL AS landed, coalesce(l.landed_at, p.closed_at, p.updated_at) AS ended_at
	FROM (SELECT *, if(repository_id = 0, repository, '') AS unresolved FROM v_pulls) AS p
	LEFT JOIN (
		SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, number, minOrNull(landed_at) AS landed_at
		FROM v_landed GROUP BY repository_id, unresolved, number
	) AS l USING (repository_id, unresolved, number)
	WHERE p.state = 'closed' OR l.landed_at IS NOT NULL
), parts AS (
	-- As in ui_spend, cap the parts at the session total and preserve any residual. Divide before exploding pulls.
	WITH arraySum(m -> m.cost, models) AS recorded, if(recorded > cost, cost / recorded, 1) AS scale
	SELECT if(repository_id != 0, repository_id, arrayLast(x -> x.1 <= named_at, aliases[repository]).2) AS id,
		if(id = 0, repository, '') AS unresolved, pulls, length(pulls) AS divisor,
		arrayConcat(arrayMap(m -> (m.model, m.cost * scale, m.complete), models),
			[(NULL, greatest(0, cost - recorded), complete OR NOT arrayAll(m -> m.complete, models))]) AS pieces
	FROM v_priced_sessions WHERE notEmpty(pulls)
), spend AS (
	SELECT id, unresolved, number, part.1 AS model, sum(part.2 / divisor) AS usd, min(part.3) AS priced
	FROM parts ARRAY JOIN pieces AS part, arrayEnumerate(pieces) AS i ARRAY JOIN pulls AS number
	WHERE i < length(pieces) OR i = 1 OR part.2 > 1e-9 OR NOT part.3
	GROUP BY id, unresolved, number, model
)
SELECT p.repository AS repository, p.repository_id AS repository_id, p.number AS number,
	p.ended_at AS ended_at, toMonday(p.ended_at) AS week, p.landed AS landed, s.model AS model,
	s.usd AS spend_usd, toBool(s.priced) AS spend_usd_complete,
	s.usd / nullIf(multipliers[ifNull(s.model, '')], 0) AS sub_spend_usd,
	toBool(s.priced AND sub_spend_usd IS NOT NULL) AS sub_spend_usd_complete
FROM ended AS p LEFT JOIN spend AS s ON p.repository_id = s.id AND p.unresolved = s.unresolved AND p.number = s.number
COMMENT 'Lifetime recorded spend per ended PR and model by outcome week. Count distinct PRs across models. Missing sessions are incomplete';

-- ClickHouse inlines a view or CTE at each reference and plans every copy, so planning, not reading, dominated the
-- cost views even on an empty store: v_pr_cost expanded its fix spend, and with it v_breakages, twice, and
-- ui_quest_cost expanded v_pr_cost twice. Each now names v_breakage_links and v_pr_cost once, with the same output.

-- 0017's v_pr_cost, its keys gathered by one GROUP BY over spend and fix spend instead of a DISTINCT key list joined
-- back to both. A key's missing side adds zeros and an empty name, as its LEFT JOIN defaults did.
CREATE OR REPLACE VIEW v_pr_cost AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
spend AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, number, count() AS sessions,
		any(repository) AS seen, sum(cost) AS spent, countIf(NOT cost_complete) AS incomplete,
		sumIf(cost, role IN ('planning', 'implementing')) AS writing_cost,
		sumIf(cost, role IN ('reviewing', 'classifying')) AS review_cost,
		sumIf(cost, role = 'iterating') AS iterate_cost,
		sumIf(cost, role NOT IN ('planning', 'implementing', 'reviewing', 'classifying', 'iterating')) AS other_cost
	FROM v_session_pulls
	GROUP BY repository_id, unresolved, number
),
-- Distinct culprit-fix pairs: one fix closing several incidents of a culprit counts once.
named AS (
	SELECT repository_id, culprit, fix_repository_id, fix,
		count() OVER (PARTITION BY fix_repository_id, fix) AS culprits
	FROM (SELECT DISTINCT repository_id, culprit, fix_repository_id, fix FROM v_breakage_links WHERE fix != 0 AND culprit != 0)
),
fixes AS (
	SELECT n.repository_id AS repository_id, '' AS unresolved, n.culprit AS number, count() AS fixes,
		sum(s.spent / n.culprits) AS fix_cost,
		-- A fix with no recorded sessions yet has unknown spend, not $0.
		countIf(s.sessions = 0 OR s.incomplete > 0) AS incomplete_fixes
	FROM named AS n
	LEFT JOIN spend AS s ON s.repository_id = n.fix_repository_id AND s.unresolved = '' AND s.number = n.fix
	GROUP BY repository_id, number
),
-- Each key holds at most one spend row and one fix row.
costs AS (
	SELECT repository_id, unresolved, number, sum(sessions) AS sessions, max(seen) AS seen, sum(spent) AS spent,
		sum(incomplete) AS incomplete, sum(writing_cost) AS writing_cost, sum(review_cost) AS review_cost,
		sum(iterate_cost) AS iterate_cost, sum(other_cost) AS other_cost, sum(fixes) AS fixes, sum(fix_cost) AS fix_cost,
		sum(incomplete_fixes) AS incomplete_fixes
	FROM (
		SELECT repository_id, unresolved, number, sessions, seen, spent, incomplete, writing_cost, review_cost,
			iterate_cost, other_cost, toUInt64(0) AS fixes, toFloat64(0) AS fix_cost, toUInt64(0) AS incomplete_fixes
		FROM spend
		UNION ALL
		SELECT repository_id, unresolved, number, 0, '', 0, 0, 0, 0, 0, 0, fixes, fix_cost, incomplete_fixes FROM fixes
	)
	GROUP BY repository_id, unresolved, number
)
SELECT
	-- An ID no evidence names, as a session's sender may carry, shows under the name its sessions gave, marked with its
	-- ID while another holds that name.
	multiIf(c.repository_id = 0, c.unresolved, mapContains(names, c.repository_id), names[c.repository_id],
		holders[c.seen] IN (0, c.repository_id), c.seen, concat(c.seen, ' (id ', toString(c.repository_id), ')'))
		AS repository, c.repository_id AS repository_id, c.number AS number,
	nullIf(p.title, '') AS title, nullIf(p.state, '') AS state, p.merged_at AS merged_at, p.quest AS quest, p.size AS size,
	c.sessions AS sessions, c.spent AS cost, c.writing_cost AS writing_cost, c.review_cost AS review_cost,
	c.iterate_cost AS iterate_cost, c.other_cost AS other_cost,
	c.fixes AS fixes, c.fix_cost AS fix_cost, c.spent + c.fix_cost AS total_cost,
	-- A culprit known only through a fix has no recorded spend of its own, so its spend is a lower bound.
	(c.sessions > 0 AND c.incomplete = 0)::Bool AS cost_complete, (c.incomplete_fixes = 0)::Bool AS fix_cost_complete,
	(cost_complete AND fix_cost_complete)::Bool AS total_cost_complete
FROM costs AS c
LEFT JOIN v_pulls AS p ON p.repository_id = c.repository_id AND if(p.repository_id = 0, p.repository, '') = c.unresolved
	AND p.number = c.number
COMMENT 'Per-PR spend by role plus follow-up fix spend (## Caused by), total_cost = cost + fix_cost, by repository ID across its names';

CREATE OR REPLACE VIEW ui_pr_cost AS
SELECT repository, number, title, quest, cost AS spend_usd, fix_cost AS fix_usd, total_cost AS total_usd,
	cost_complete AS spend_usd_complete, fix_cost_complete AS fix_usd_complete, total_cost_complete AS total_usd_complete,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(number)), NULL) AS pr_url
FROM v_pr_cost
COMMENT 'Dashboard: lifetime spend and follow-up fix spend per PR';

CREATE OR REPLACE VIEW ui_quest_cost AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders, unmatched AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, number, assumeNotNull(quest) AS path, any(repository) AS seen,
		sum(cost / greatest(length(pulls), 1)) AS direct, min(cost_complete) AS direct_complete,
		count() OVER (PARTITION BY id, unresolved, number) AS paths
	FROM v_priced_sessions LEFT ARRAY JOIN pulls AS number
	WHERE notEmpty(quest)
	GROUP BY id, unresolved, number, path
	HAVING (id, unresolved, number) NOT IN (
		SELECT repository_id, if(repository_id = 0, repository, ''), number FROM v_pulls WHERE notEmpty(quest)
	)
)
SELECT repository, quest, sum(direct) AS spend_usd, sum(followup) AS fix_usd, spend_usd + fix_usd AS total_usd,
	min(direct_complete) AS spend_usd_complete, min(followup_complete) AS fix_usd_complete,
	(spend_usd_complete AND fix_usd_complete)::Bool AS total_usd_complete
FROM (
	SELECT
		-- A path marks an unmatched session group; v_pr_cost's own quest marks a matched PR.
		if(empty(u.path), p.repository, multiIf(u.id = 0, u.unresolved, mapContains(names, u.id), names[u.id],
			holders[u.seen] IN (0, u.id), u.seen, concat(u.seen, ' (id ', toString(u.id), ')'))) AS repository,
		if(empty(u.path), assumeNotNull(p.quest), u.path) AS quest,
		if(empty(u.path), p.cost, u.direct) AS direct,
		-- Each unmatched PR's fix charge belongs to its one known quest. With conflicting paths only the PR total is
		-- attributable; each candidate quest keeps its known charges and a lower bound.
		if(empty(u.path), p.fix_cost, if(u.paths = 1, p.fix_cost, 0)) AS followup,
		if(empty(u.path), p.cost_complete, u.direct_complete) AS direct_complete,
		if(empty(u.path), p.fix_cost_complete,
			(p.fixes = 0 OR (p.fix_cost_complete AND (u.paths = 1 OR p.fix_cost = 0)))::Bool) AS followup_complete
	FROM v_pr_cost AS p
	FULL JOIN unmatched AS u
		ON p.repository_id = u.id AND if(p.repository_id = 0, p.repository, '') = u.unresolved AND p.number = u.number
	WHERE notEmpty(u.path) OR notEmpty(p.quest)
)
GROUP BY repository, quest
COMMENT 'Dashboard: lifetime spend and follow-up fix spend per quest';
