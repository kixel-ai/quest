// A merged fix's `## Caused by` names its culprit by number only. A culprit merged before ClickHouse saw its repository
// has no pulls row, so its breakage would lack the merge time, tier and size the host's sender once read from GitHub.
// After a delivery or seed that may admit such a reference, the server reads each missing culprit from GitHub once.

import { recordedRisk, recordedSize } from "@kixel-ai/quest-core/core";
import { type ObjectValue } from "@kixel-ai/quest-core/github/client";
import { type Connection, insert, rows } from "./shared/clickhouse";

/** PR `number` of the repository with ID `repository`, as its installation reads it, or null when it has none. */
export type ReadPull = (repository: number, number: number, installation: number) => Promise<ObjectValue | null>;

/** The culprit_pulls row for what GitHub answered of PR `number`. */
export function culpritRow(repository: number, number: number, pull: ObjectValue | null) {
	if (pull === null)
		return { repository_id: repository, number, missing: true, merged_at: null, tier: null, size: null };
	const body = typeof pull.body === "string" ? pull.body : "";
	// The body is its author's text, so a record this version cannot read leaves the field empty.
	const risk = recordedRisk(body);
	return {
		repository_id: repository,
		number,
		missing: false,
		merged_at: typeof pull.merged_at === "string" ? pull.merged_at : null,
		tier: risk === null || "malformed" in risk ? null : risk.tier,
		size: recordedSize(body),
	};
}

/** Read and record every admitted merged fix's culprit that neither a merged pulls row nor an earlier read holds. */
export async function lookup(db: Connection, read: ReadPull): Promise<void> {
	const missing = await rows<{ repository_id: number; number: number; installation: number }>(
		db,
		`SELECT r.repository_id AS repository_id, r.culprit AS number, min(a.installation) AS installation
		FROM v_breakage_references AS r
		INNER JOIN (SELECT repository_id, installation FROM app_repositories FINAL WHERE admitted) AS a
			ON a.repository_id = r.repository_id
		WHERE r.state = 'admitted' AND r.sender = 0 AND r.culprit != 0
			AND (r.repository_id, r.culprit) NOT IN (SELECT repository_id, number FROM v_pulls WHERE state = 'merged')
			AND (r.repository_id, r.culprit) NOT IN (SELECT repository_id, number FROM culprit_pulls)
		GROUP BY repository_id, number
		ORDER BY repository_id, number`,
		{ output_format_json_quote_64bit_integers: "0" },
	);
	let failed = 0;
	for (const { repository_id, number, installation } of missing) {
		// One culprit that keeps failing must not starve the culprits ordered after it.
		try {
			// ClickHouse reads each table of a query at its own moment, so the query above can hold a reference yet miss the
			// merged pulls row written before it. This query starts after that one ended, so it sees every such row.
			const [merged] = await rows<{ merged: number }>(
				db,
				`SELECT count() AS merged FROM v_pulls
				WHERE repository_id = {repository:UInt64} AND number = {number:UInt32} AND state = 'merged'`,
				{
					param_repository: String(repository_id),
					param_number: String(number),
					output_format_json_quote_64bit_integers: "0",
				},
			);
			if (merged === undefined) throw new Error("ClickHouse answered no count");
			if (merged.merged > 0) continue;
			await insert(db, "culprit_pulls", [
				culpritRow(repository_id, number, await read(repository_id, number, installation)),
			]);
		} catch (error) {
			failed++;
			console.error(`looking up culprit ${repository_id}#${number} failed`, error);
		}
	}
	if (failed) throw new Error(`${failed} of ${missing.length} culprit lookups failed`);
}

/** Culprit lookups, one at a time. */
export interface Lookups {
	/** Look up now, or again once the running lookup ends, logging a failure for the next to retry. */
	schedule(): Promise<void>;
	/** Look up now and each hour thereafter, so a reference a failed lookup or a quiet seed left is retried. */
	start(): void;
}

/** {@link Lookups} recording into `db`. */
export function lookups(db: Connection, read: ReadPull): Lookups {
	let running: Promise<void> | null = null;
	let again = false;
	const schedule = () => {
		if (running) {
			again = true;
			return running;
		}
		running = (async () => {
			try {
				do {
					again = false;
					await lookup(db, read);
				} while (again);
			} catch (error) {
				console.error("looking up breakage culprits failed", error);
			} finally {
				running = null;
			}
		})();
		return running;
	};
	return {
		schedule,
		start() {
			const sweep = () => void schedule().finally(() => setTimeout(sweep, 3_600_000));
			sweep();
		},
	};
}
