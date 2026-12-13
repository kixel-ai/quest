-- Subscription quota snapshots (packages/core/src/core/subscription-quota.ts), posted every five minutes by each host
-- that reads a seat. A seat is `(provider, account)`; person and host name only who sampled it, so two hosts observing
-- one seat add two rows. A retry replaces its own row, but views never wait for merges: they collapse retries and
-- same-instant observations themselves.
CREATE TABLE IF NOT EXISTS subscription_quota_samples (
	person LowCardinality(String),
	host LowCardinality(String),
	provider LowCardinality(String) COMMENT 'codex, claude, or antigravity: who bills the seat.',
	pool LowCardinality(String) COMMENT 'codex, claude, gemini, or antigravity_claude_gpt: the quota the window limits.',
	account String COMMENT 'Opaque seat label, stable across hosts.',
	window LowCardinality(String) COMMENT 'five_hour, seven_day, or fable (a weekly sub-window scoped to one model family).',
	at DateTime64(3, 'UTC'),
	used_percent Float64,
	resets_at Nullable(DateTime64(3, 'UTC')),
	monthly_usd Nullable(Float64) COMMENT 'The seat''s monthly price when sampled; null where the sender has none.',
	share_of_weekly Nullable(Float64),
	grant Nullable(String) COMMENT 'A reset grant claimed with this reading.',
	grant_result Nullable(String),
	grant_at Nullable(DateTime64(3, 'UTC')),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(at)
ORDER BY (provider, account, pool, window, at, host, person)
COMMENT 'Subscription quota readings by seat, pool, window, and sampling host';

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
