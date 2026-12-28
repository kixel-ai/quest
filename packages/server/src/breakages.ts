// A landed fix's `## Caused by` lines are its own breakage reports, sender 0, which outrank any host's. The merge queue
// closes some PRs it lands, and its landing post and the `closed` delivery arrive in either order, so the server reads
// the lines of whatever v_landed shows landed and unreported rather than of any one event.

import { causedBy } from "@kixel-ai/quest-core/pr-body";
import { type Loop, repeat, singleFlight } from "./shared/background";
import { type Connection, insert, rows } from "./shared/clickhouse";

/** A landed fix with no report of its own, under the name its repository had, and its body, as of its landing. */
interface Fix {
	repository_id: number;
	number: number;
	repository: string;
	body: string;
	opened_at: string;
	landed_at: string;
}

// Editing a landed PR's body takes no write access, so only the body its close carried counts: the close nearest the
// landing, as a PR can reopen. A close from before bodies were recorded falls back to the current body unless an edit
// followed it. pull_events expires both after 365 days, so a landing about to outlive them is past recording: its body
// could have been edited unseen.
const UNREPORTED = String.raw`
-- Whether causedBy() may read a culprit in a body, so none it cannot is read out on every sync.
WITH body -> match(body, '(?is)caused\\s+by.*\\s\\[?[\\w.-]+/[\\w.-]+#\\d') AS names,
(SELECT aliases FROM v_alias_lookup) AS aliases,
arraySort(c -> (abs(dateDiff('millisecond', c.1, l.landed_at)), c.2), e.closes)[1] AS close,
landed AS (
	SELECT repository_id, number, landed_at FROM v_landed
	WHERE repository_id != 0 AND landed_at > now64(3) - INTERVAL 364 DAY
		AND (repository_id, number) NOT IN (SELECT fix_repository_id, fix FROM v_breakage_references WHERE sender = 0)
), events AS (
	-- A body naming no culprit reads as empty, so no other is held in memory.
	-- Older events carry no repository ID, only its name then.
	SELECT if(repository_id != 0, repository_id, arrayLast(x -> x.1 <= at, aliases[repository]).2) AS id, number,
		maxIf(at, action = 'edited') AS edited_at,
		groupArrayIf((at, delivery, repository, if(names(ifNull(closed_body, '')), assumeNotNull(closed_body), '')),
			action = 'closed' AND closed_body IS NOT NULL) AS closes
	FROM pull_events FINAL
	WHERE event = 'pull_request' AND action IN ('closed', 'edited')
	GROUP BY id, number
)
SELECT l.repository_id AS repository_id, l.number AS number, p.opened_at AS opened_at, l.landed_at AS landed_at,
	if(empty(e.closes), p.repository, close.3) AS repository,
	multiIf(notEmpty(e.closes), close.4, e.edited_at >= ifNull(p.closed_at, l.landed_at), '', p.body) AS body
FROM landed AS l
INNER JOIN pulls AS p FINAL ON p.repository_id = l.repository_id AND p.number = l.number
LEFT JOIN events AS e ON e.id = l.repository_id AND e.number = l.number
WHERE names(body)
ORDER BY landed_at, repository_id, number`;

/** The breakage_reports rows of `fix`'s own `## Caused by` lines, one per culprit or incident. */
function reports(fix: Fix) {
	const { repository, repository_id, number } = fix;
	const seen = new Set<string>();
	const lines = causedBy(fix.body).filter((line) => {
		if (line.repository === repository && line.culprit === number) return false;
		const key = JSON.stringify([line.repository, line.incident ?? line.culprit]);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	// Only the fix's own repository comes with its ID; v_breakage_references resolves another's name as of the landing.
	const own = (name: string | undefined) => (name === repository ? repository_id : 0);
	return lines.map((line) => ({
		repository: line.repository,
		repository_id: own(line.repository),
		incident: line.incident ?? "",
		sender: 0,
		fix_repository: repository,
		fix_repository_id: repository_id,
		fix: number,
		culprit: line.culprit,
		found: line.found,
		reviewer: line.reviewer,
		severity: line.severity,
		replaces_repository: line.replaces?.repository ?? null,
		replaces_repository_id: own(line.replaces?.repository),
		replaces: line.replaces?.number ?? null,
		at: fix.opened_at,
		named_at: fix.landed_at,
	}));
}

/** Record the breakages of every landed fix that has none recorded, then call `recorded` if that recorded any. */
export async function syncBreakages(db: Connection, recorded: () => void, stopping?: AbortSignal): Promise<void> {
	const fixes = await rows<Fix>(db, UNREPORTED, { output_format_json_quote_64bit_integers: "0" });
	let inserted = 0;
	let failed = 0;
	for (const fix of fixes) {
		if (stopping?.aborted) break;
		const lines = reports(fix);
		if (lines.length === 0) continue;
		// One fix whose lines ClickHouse refuses must not starve the fixes ordered after it.
		try {
			await insert(db, "breakage_reports", lines);
			inserted++;
		} catch (error) {
			failed++;
			console.error(`recording the breakages of ${fix.repository}#${fix.number} failed`, error);
		}
	}
	if (inserted) recorded();
	if (failed) throw new Error(`${failed} landed fixes' breakages were not recorded`);
}

/** Breakage syncs, one at a time. */
export interface Breakages extends Loop {
	/** Sync now, or again once the running sync ends, logging a failure for the next to retry. */
	schedule(): Promise<void>;
}

/** {@link Breakages} recording into `db`, calling `recorded` after a sync that recorded any. */
export function breakageSync(db: Connection, recorded: () => void): Breakages {
	const { schedule, stop } = singleFlight(
		(stopping) => syncBreakages(db, recorded, stopping),
		"recording landed fixes' breakages failed",
	);
	// Hourly, for a landing whose sync failed or that landed before the server recorded queue closes.
	const sweeps = repeat(async () => {
		await schedule();
		return 3_600_000;
	});
	return {
		schedule,
		start: sweeps.start,
		async stop() {
			await Promise.all([sweeps.stop(), stop()]);
		},
	};
}
