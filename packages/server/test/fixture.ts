// A populated store for measuring the dashboards: about 90 days of telemetry across four repositories and four hosts,
// generated inside ClickHouse so the volume costs no client round trips. `scale` multiplies the per-day volume.

import { type Connection, exec } from "../src/shared/clickhouse";
import { admit, repositoryId } from "./seed";

/** An ended writer cohort the dashboard still reads out. */
export const ENDED_WRITER = "m-opus-astra";

/** A writer experiment available only to seeded dashboard queries. */
export const syntheticWriter = {
	id: "fixture-writer",
	question: "fixture-writer",
	surface: "writer",
	hashPrefix: "",
	control: "A",
	arms: [
		{ arm: "A", share: 64, label: "Control" },
		{ arm: "B", share: 192, label: "Pilot" },
	],
	sizes: ["M"],
	start: "2026-12-01",
} as const;

const names = ["kixel-ai/quest", "kixel-ai/site", "moq-dev/moq", "kixelated/dotfiles"];
const repos = `[${names.map((name) => `'${name}'`).join(", ")}]`;
// Each repository's ID at the same index, which writers carry beside its name.
const ids = `[${names.map(repositoryId).join(", ")}]`;
const hosts = "['workstation', 'build', 'laptop', 'runner']";
/** Quest builds, `unknown` standing for a post that named none. */
const BUILDS = "['0.39.13', '0.40.0', 'unknown']";
/** Insert the populated fixture, its instants relative to now. `scale` scales per-day volume across tables. */
export async function populate(db: Connection, scale = 1, days = 90): Promise<void> {
	const treesPerRepoDay = Math.max(1, Math.round(4 * scale));
	const questsPerTree = Math.max(15, Math.round(150 * scale));
	const junitPerRun = Math.max(10, Math.round(200 * scale));
	const taskDays = Math.min(31, days);
	const taskHoursPerDay = Math.max(1, Math.round(24 * scale));
	const quotaPerHour = Math.max(1, Math.round(12 * scale));
	const quotaTicksPerDay = Math.max(24, Math.round(288 * scale));
	const quotaTicks = quotaTicksPerDay * days;
	const pick = (list: string, n: string) => `${list}[(${n}) % length(${list}) + 1]`;
	// One instant for every statement, so rows that must match across tables (a tree and its quests) do.
	const now = Date.now();
	const ago = (ms: string) => `fromUnixTimestamp64Milli(toInt64(${now}), 'UTC') - toIntervalMillisecond(${ms})`;
	const day = 86_400_000;
	const sessions = 200 * days * scale;
	const pulls = 40 * days * scale;
	const statements = [
		`INSERT INTO releases (repository, repository_id, tag, target_commitish, commit_sha, prerelease, published_at)
 VALUES ('kixel-ai/quest', ${repositoryId("kixel-ai/quest")}, 'v1', 'main', repeat('a',40), false, now() - INTERVAL 1 DAY)`,
		`INSERT INTO repo_pins (repository, repository_id, commit_sha, pushed_at, input_name, upstream_repository, locked_rev, locked_ref)
 SELECT ${pick(repos, "number+1")}, ${pick(ids, "number+1")}, repeat('c',40), now(), 'quest', 'kixel-ai/quest', repeat(if(number=0,'a','b'),40), 'main' FROM numbers(2)`,
		`INSERT INTO repo_pin_snapshots (repository, repository_id, commit_sha, pushed_at, pins)
 SELECT repository, repository_id, commit_sha, pushed_at, 1 FROM repo_pins`,
		// Main pushes per repository, each a full tree of quests in three milestones.
		`INSERT INTO quest_trees (repository, repository_id, commit, pushed_at, quests)
		SELECT ${pick(repos, "number")}, ${pick(ids, "number")}, leftPad(toString(number), 40, '0'), ${ago(`intDiv(number, 4) * ${Math.floor(day / treesPerRepoDay)} + 1000`)}, ${questsPerTree}
		FROM numbers(${4 * treesPerRepoDay * days})`,
		`INSERT INTO quest_snapshots (repository, repository_id, commit, pushed_at, path, milestone, title, size, kind, state_after_schedule, scheduled_until, waits)
		SELECT ${pick(repos, "t")}, ${pick(ids, "t")}, leftPad(toString(t), 40, '0'), ${ago(`intDiv(t, 4) * ${Math.floor(day / treesPerRepoDay)} + 1000`)},
			concat('quest/m', toString(q % 3), '/q', toString(q), '.md'), concat('m', toString(q % 3)), concat('Quest ', toString(q)),
			${pick("['XS', 'S', 'M', 'L', 'XL']", "q")}, if(q % 10 = 0, 'epic', 'quest'),
			${pick("['ready', 'ready', 'waiting', 'blocked', 'ready']", "q + t")}, if((q + t) % 5 = 4, today() + 1, NULL),
			if((q + t) % 5 = 2, ['decide'], [])
		FROM (SELECT intDiv(number, ${questsPerTree}) AS t, number % ${questsPerTree} AS q FROM numbers(${4 * treesPerRepoDay * days * questsPerTree}))
		WHERE q < ${questsPerTree} - intDiv(t, 16)`,
		// Every tenth session, an iterate on a PR, runs a synthetic writer arm or an ended cohort's arm, and every
		// thirteenth fell past a routed entry.
		`INSERT INTO sessions (harness, session, repository, repository_id, quest, pulls, role, size, model, effort, arm, cohort, rules_version, models, cost, complete, start, end, waits, host, raw, shell_groups)
		SELECT ${pick("['claude', 'codex']", "number")}, toString(number), ${pick(repos, "number")}, ${pick(ids, "number")},
			if(number % 3 = 0, NULL, concat('quest/m0/q', toString(number % ${questsPerTree}), '.md')),
			if(number % 5 = 0, [], [toUInt32(number % ${pulls} + 1)]),
			${pick("['implementing', 'reviewing', 'iterating', 'planning', 'classifying']", "number")},
			${pick("['XS', 'S', 'M', 'L']", "number")}, ${pick("['claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-6.2-astra']", "number")},
			${pick("['low', 'medium', 'high']", "number")},
			multiIf(number % 10 = 2, if(number % 20 = 2, 'A', 'B'), number % 10 = 7, if(number % 20 = 7, 'A', 'B'), NULL),
			multiIf(number % 10 = 2, '${syntheticWriter.id}', number % 10 = 7, '${ENDED_WRITER}', NULL),
			${pick(BUILDS, "intDiv(number, 7)")},
			[(if(number % 2 = 0, 'claude-opus-4-8', 'gpt-6.2-astra'), 'high', 0, 0, 10000, 0, (number % 97) / 20, true)],
			(number % 97) / 10, number % 11 != 0,
			${ago(`(number * ${Math.floor((days * day) / sessions)})`)}, ${ago(`(number * ${Math.floor((days * day) / sessions)}) - 600000`)},
			[('gate-queue', ${ago(`(number * ${Math.floor((days * day) / sessions)})`)}, ${ago(`(number * ${Math.floor((days * day) / sessions)}) - 5000`)}, NULL)],
			${pick(hosts, "number")}, multiIf(number % 13 = 0, '{"routing":{"passed":[{"harness":"codex"}]}}',
				number % 10 = 2, concat('{"routing":{"planAdvice":', if(number % 20 = 2, 'true', 'false'), '}}'), '{}'),
			[(NULL, 250., false, [('git status', ${ago(`(number * ${Math.floor((days * day) / sessions)})`)},
				${ago(`(number * ${Math.floor((days * day) / sessions)}) - 5000`)}, toInt64(0))])]
		FROM numbers(${sessions})`,
		`INSERT INTO pulls (repository, repository_id, number, title, state, draft, head_ref, head_sha, base, author, quest, size, waits, body, opened_at, merged_at, closed_at, updated_at)
		SELECT ${pick(repos, "number")}, ${pick(ids, "number")}, number + 1, concat('PR ', toString(number + 1)),
			if(number % 20 = 0, 'open', if(number % 7 = 0, 'closed', 'merged')), number % 3 = 0, concat('quest/m0/q', toString(number % ${questsPerTree})),
			leftPad(toString(number), 40, '0'), 'main', 'kixelated', concat('quest/m0/q', toString(number % ${questsPerTree}), '.md'),
			${pick("['XS', 'S', 'M', 'L']", "number")}, if(number % 4 = 0, ['decide'], []),
			if(number % 50 = 0, concat('This reverts commit ', leftPad('1', 40, '0')), 'Body'),
			${ago(`number * ${Math.floor((days * day) / pulls)} + ${day}`)},
			if(number % 20 = 0 OR number % 7 = 0, NULL, ${ago(`number * ${Math.floor((days * day) / pulls)}`)}),
			NULL, ${ago(`number * ${Math.floor((days * day) / pulls)}`)}
		FROM numbers(${pulls})`,
		// Every fifth PR's first run, and every culprit's, carries a tiebreaker's dismissal of its first round's finding.
		`INSERT INTO review_runs (repository, repository_id, number, head, run, base_ref, base_sha, level, tier, classified, risk_reason, outcome, rules_version, disputes, host)
		SELECT ${pick(repos, "intDiv(number, 2)")}, ${pick(ids, "intDiv(number, 2)")}, intDiv(number, 2) + 1, leftPad(toString(intDiv(number, 2)), 40, '0'), toString(number % 2),
			'main', leftPad('0', 40, '0'), 'M', ${pick("['low', 'medium', 'high']", "number")}, 'medium', 'reason', 'passed',
			nullIf(${pick(BUILDS, "intDiv(number, 14)")}, 'unknown'),
			if(number % 2 = 0 AND (intDiv(number, 2) % 5 = 0 OR intDiv(number, 2) % 37 = 0),
				concat('[{"roundId":"codex:', toString(4 * intDiv(number, 2)), ':1","finding":1,"path":"src/a.ts","start":null,"end":null,',
					'"title":"Races","body":"Two writers race.","writer":null,',
					'"peer":{"harness":"claude","model":"claude-opus-5-5","effort":"high","session":"peer","refutation":"A lock holds."},',
					'"ruling":{"harness":"claude","model":"claude-fable-5-2","effort":"high","session":"tiebreak","verdict":"dismiss",',
					'"irreversible":false,"closed":true,"reason":"The lock serializes them."}}]'),
				'[]'),
			'workstation'
		FROM numbers(${2 * pulls})`,
		`INSERT INTO review_rounds (repository, repository_id, number, head, run, harness, session, round, model, effort, seat, findings, notes)
		SELECT ${pick(repos, "intDiv(number, 4)")}, ${pick(ids, "intDiv(number, 4)")}, intDiv(number, 4) + 1, leftPad(toString(intDiv(number, 4)), 40, '0'), '',
			'codex', toString(number % ${sessions}), number % 2 + 1, 'gpt-6.2-astra', 'high', ${pick("['pick', 'shadow', 'second']", "number")},
			number % 4, 0
		FROM numbers(${4 * pulls})`,
		// Each round's findings, every other one on the line its peer seat flagged.
		`INSERT INTO review_findings (repository, number, harness, session, round, note, finding, path, line_start, severity, title)
		SELECT repository, number, harness, session, round, false, f, 'src/a.ts', 10 * (f + round % 2), 'medium', 'A finding'
		FROM review_rounds ARRAY JOIN range(1, findings + 1) AS f WHERE findings > 0`,
		`INSERT INTO finding_outcomes (repository, number, harness, session, round, finding, outcome, reason)
		SELECT ${pick(repos, "intDiv(number, 4)")}, intDiv(number, 4) + 1, 'codex', toString(number % ${sessions}), number % 2 + 1, 1,
			${pick("['fixed', 'refuted', 'deferred']", "number")}, ''
		FROM numbers(${4 * pulls})`,
		`INSERT INTO breakage_reports (repository, culprit, culprit_merged, culprit_tier, fix_repository, fix, incident, found, reviewer, at)
		SELECT ${pick(repos, "number * 37")}, number * 37 + 1, ${ago(`number * 37 * ${Math.floor((days * day) / pulls)}`)}, 'medium',
			${pick(repos, "number * 37 + 1")}, number * 37 + 2, '', ${pick("['check', 'reviewer', 'queue', 'person']", "number")},
			if(number % 4 = 1, 'shadow', NULL), ${ago(`number * 37 * ${Math.floor((days * day) / pulls)} - ${day}`)}
		FROM numbers(${Math.floor(pulls / 37)})`,
		`INSERT INTO queue_events (repository, repository_id, base, number, candidate, state, at, duration_ms, reason, host)
		SELECT ${pick(repos, "pr")}, ${pick(ids, "pr")}, 'main', pr + 1, leftPad(toString(pr), 40, '0'),
			multiIf(step = 0, 'queued', step = 1, 'testing', pr % 5 = 0, 'dropped', 'landed'),
			${ago(`pr * ${Math.floor((days * day) / pulls)} + (2 - step) * 60000`)},
			if(step = 0, NULL, 60000), if(step = 2 AND pr % 5 = 0, 'failed', NULL), 'build'
		FROM (SELECT intDiv(number, 3) AS pr, number % 3 AS step FROM numbers(${3 * pulls}))`,
		`INSERT INTO queue_snapshots (repository, repository_id, base, at, entries)
		SELECT ${pick(repos, "number")}, ${pick(ids, "number")}, 'main', ${ago("0")}, [(1, ${ago("120000")}, NULL), (2, ${ago("900000")}, ${ago("600000")})]
		FROM numbers(4)`,
		`INSERT INTO ci_runs (repository, run_id, attempt, workflow, job, status, started_at, ended_at, cpu_ms, peak_memory_bytes,
			nix_built_paths, nix_substituted_paths)
		SELECT ${pick(repos, "number")}, number, 1, 'queue', 'build', 'success',
			${ago(`number * ${Math.floor((days * day) / pulls)} + 60000`)}, ${ago(`number * ${Math.floor((days * day) / pulls)}`)},
			120000, 2000000000, if(number % 11 = 0, 8, 0), 40
		FROM numbers(${pulls})`,
		`INSERT INTO ci_stages (repository, run_id, attempt, workflow, job, started_at, stage, status, wall_ms, cpu_ms)
		SELECT repository, run_id, attempt, workflow, job, started_at, 'test', status, 30000, 45000 FROM ci_runs`,
		`INSERT INTO junit_results (repository, run_id, attempt, started_at, branch, commit, task, suite, test, status)
		SELECT ${pick(repos, `intDiv(number, ${junitPerRun})`)}, intDiv(number, ${junitPerRun}), 1, ${ago(`intDiv(number, ${junitPerRun}) * ${Math.floor((days * day) / (20 * days * scale))}`)},
			'main', leftPad('0', 40, '0'), 'ci', 'unit', concat('test', toString(number % ${junitPerRun})),
			if(number % 97 = 0, 'flaky', if(number % 50 = 0, 'skipped', 'passed'))
		FROM numbers(${junitPerRun * 20 * days * scale})`,
		`INSERT INTO benchmarks (repository, branch, commit, run_id, attempt, at, benchmark, measure, unit, value)
		SELECT ${pick(repos, "intDiv(number, 10)")}, 'main', leftPad('0', 40, '0'), intDiv(number, 10), 1,
			${ago(`intDiv(number, 10) * ${Math.floor((days * day) / (20 * days * scale))}`)}, concat('bench', toString(number % 10)),
			'latency', 'ms', 10 + (number % 13)
		FROM numbers(${10 * 20 * days * scale})`,
		`INSERT INTO host_metrics (host, hour, cores, memory_bytes, cpu_ms, memory_avg_bytes, memory_peak_bytes, psi_cpu_ms, psi_memory_ms, psi_io_ms,
			disk_read_bytes, disk_write_bytes, net_rx_bytes, net_tx_bytes, groups)
		SELECT ${pick(hosts, "number")}, toStartOfHour(toDateTime(${Math.floor(now / 1000)}, 'UTC') - toIntervalHour(intDiv(number, 4))), 16, 64000000000, (number % 50) * 1000000,
			32000000000, 48000000000, 0, 0, 0, 0, 0, 0, 0,
			[('gated', (number % 30) * 1000000, 10., 20., 0., 0., 0., NULL, 0., NULL, 0., NULL)]
		FROM numbers(${4 * 24 * days})`,
		`INSERT INTO host_gate_runs (host, start, end, admitted, event_id, context, repository, command, wait_reason, cpu_ms, exit, cancelled)
		SELECT host, hour + INTERVAL 1 MINUTE, hour + INTERVAL 3 MINUTE, hour + INTERVAL 2 MINUTE,
			toString(hour), 'ci', 'kixel-ai/quest', 'bun test', 'load', 100000., 0, false
		FROM host_metrics FINAL`,
		`INSERT INTO cache_savings (host, hour, cache, hits, misses, saved_ms, bytes, outcome, provenance, estimated_cpu_ms,
			estimated_wall_seconds, counter, counter_value)
		SELECT ${pick(hosts, "number")}, toStartOfHour(toDateTime(${Math.floor(now / 1000)}, 'UTC') - toIntervalHour(intDiv(number, 8))), ${pick("['tasks', 'nix']", "intDiv(number, 4)")} AS cache,
			number % 40, number % 7, (number % 40) * 3000, 0, if(cache = 'tasks', 'hit-local', NULL), if(cache = 'tasks', 'local', NULL),
			if(cache = 'tasks', (number % 40) * 1000, NULL), if(cache = 'tasks', (number % 40) * 3, NULL),
			if(cache = 'nix', 'narinfoHits', ''), if(cache = 'nix', number % 40, NULL)
		FROM numbers(${8 * 24 * days})`,
		`INSERT INTO task_cache_events (hour, repository, task, authenticated, requests, lookups, hits, saved_seconds)
		SELECT toStartOfHour(toDateTime(${Math.floor(now / 1000)}, 'UTC') - toIntervalHour(intDiv(intDiv(number, 40) * 24, ${taskHoursPerDay}))),
			${pick(repos, "intDiv(number, 10)")}, concat('task-', toString(number % 10)),
			intDiv(number, 40) % 2, 5, 20, number % 20, (number % 20) * 2.5
		FROM numbers(${40 * taskHoursPerDay * taskDays})`,
		// An hourly heartbeat per host, and a decision on every fourth session, one in ten of whose sessions never arrived.
		`INSERT INTO heartbeats (host, at, ended)
		SELECT ${pick(hosts, "number")}, ${ago(`intDiv(number, 4) * 3600000`)}, []
		FROM numbers(${4 * 24 * days})`,
		`INSERT INTO decisions (repository, number, harness, session, surfaced, ordinal, at, title, role, model, effort, category, prompts, waiting, rules_version)
		SELECT ${pick(repos, "number * 4")}, toUInt32(number * 4 % ${pulls} + 1), ${pick("['claude', 'codex']", "number * 4")},
			if(number % 10 = 0, concat('lost-', toString(number)), toString(number * 4)), number % 3 = 0, 0,
			${ago(`(number * 4 * ${Math.floor((days * day) / sessions)})`)}, 'Pick', 'implementing', 'claude-opus-5-5', 'high', 'scope', 1, 0, '1'
		FROM numbers(${sessions / 4})`,
		`INSERT INTO quota_samples (person, host, resource, at, limit, used, reset)
		SELECT 'dev', ${pick(hosts, "number")}, ${pick("['core', 'graphql']", "intDiv(number, 4)")},
			toDateTime(${Math.floor(now / 1000)}, 'UTC') - toIntervalMinute(intDiv(intDiv(number, 8) * 60, ${quotaPerHour})), 5000, number % 5000, toDateTime(${Math.floor(now / 1000)}, 'UTC')
		FROM numbers(${8 * quotaPerHour * 24 * days})`,
		// Four seats' five-hour and seven-day windows, each rising steadily and resetting on schedule.
		`INSERT INTO subscription_quota_samples (person, host, provider, pool, account, window, at, used_percent, resets_at, monthly_usd, share_of_weekly)
		SELECT 'dev', ${pick(hosts, "k")}, tupleElement(seat, 1), tupleElement(seat, 2), tupleElement(seat, 3), w, at,
			100 * (elapsed % len) / len, at + toIntervalMinute(len - elapsed % len), if(k < 2, NULL, 200.), NULL
		FROM (
			SELECT number % 8 AS k, intDiv(number, 8) AS t,
				[('codex', 'codex', 'a'), ('claude', 'claude', 'a'), ('antigravity', 'gemini', 'w'),
					('antigravity', 'antigravity_claude_gpt', 'w')][intDiv(k, 2) + 1] AS seat,
				if(k % 2 = 0, 'five_hour', 'seven_day') AS w, if(w = 'five_hour', 300, 10080) AS len,
				(${quotaTicks} - t) * ${Math.round(1440 / quotaTicksPerDay)} AS elapsed,
				${ago(`t * ${Math.floor(day / quotaTicksPerDay)}`)} AS at
			FROM numbers(${8 * quotaTicks})
		)`,
	];
	for (const sql of statements) await exec(db, sql);
	await admit(db, ...names);
}
