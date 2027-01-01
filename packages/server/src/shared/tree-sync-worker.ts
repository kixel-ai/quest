import { PermanentError, repeat, singleFlight } from "./background";
import { type Connection, insert, rows } from "./clickhouse";
import { type GitHub, GitHubStatusError } from "./github";
import type { Identity } from "./repositories";
import { snapshot } from "./sync-tree";

// Stay within fetchTree's four checkout slots, leaving one for the initial repository seed.
const CONCURRENCY = 3;
// Match the redelivery sweep's initial follow-up and maximum backoff.
const RETRY_MS = 30_000;
const MAX_RETRY_MS = 3_600_000;
// An unreadable push whose failure is not known to be permanent must not block every later push forever. This matches
// GitHub's webhook redelivery retention, after which a delivery is already considered lost by the server.
const MAX_PENDING_AGE_MS = 3 * 24 * 3_600_000;

type Pending = {
	repository_id: number;
	repository: string;
	installation: number;
	commit: string;
	pushed_at: string;
	queued_at: string;
	attempts: number;
};

/** One server owns the queue. The worker re-reads the head after every attempt, including across restarts. */
export function treeSyncQueue(db: Connection, gh: Pick<GitHub, "token" | "fetchTree">, now = Date.now) {
	async function enqueue(repository: Identity, commit: string, pushed_at: string, installation: number) {
		const queued_at = new Date(now()).toISOString();
		await insert(db, "pending_tree_syncs", [
			{
				repository_id: repository.id,
				repository: repository.name,
				installation,
				commit,
				pushed_at,
				queued_at,
				next_retry_at: queued_at,
			},
		]);
		void worker.schedule();
	}

	async function processPush(row: Pending) {
		const attempts = row.attempts + 1;
		const self = { id: row.repository_id, name: row.repository, created: null };
		const sync = async (fresh: boolean) =>
			snapshot(db, self, row.commit, row.pushed_at, await gh.token(row.installation, fresh), { read: gh.fetchTree });
		try {
			await sync(false).catch((error: unknown) => {
				// A token reads only the repositories its installation held when it was minted, so a new one needs its own.
				if (!(error instanceof GitHubStatusError) || (error.status !== 403 && error.status !== 404)) throw error;
				return sync(true);
			});
		} catch (error) {
			console.error(`syncing ${row.repository}@${row.commit} failed`, error);
			// GitHub may answer 404 for a commit just pushed. One still missing after a backoff is gone.
			const gone = error instanceof GitHubStatusError && error.status === 404 && row.attempts > 0;
			const expired = row.attempts >= 5 && now() - Date.parse(row.queued_at) >= MAX_PENDING_AGE_MS;
			if (error instanceof PermanentError || gone || expired) {
				console.error(`giving up tree sync ${row.repository}@${row.commit} so later pushes proceed`);
				await insert(db, "pending_tree_syncs", [{ ...row, attempts, done: 1 }]);
				return;
			}
			const retry = Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** row.attempts);
			await insert(db, "pending_tree_syncs", [
				{
					...row,
					attempts,
					next_retry_at: new Date(now() + retry).toISOString(),
				},
			]);
			return;
		}
		// snapshot has confirmed or published both markers at this push time or later. A crash before
		// this tombstone simply repeats its existence checks.
		await insert(db, "pending_tree_syncs", [{ ...row, attempts, done: 1 }]);
	}

	const worker = singleFlight(async (stopping) => {
		while (!stopping.aborted) {
			// Filter by retry time only AFTER selecting the oldest push, or a retry in backoff can be overtaken.
			const heads = await rows<Pending>(
				db,
				`
				SELECT repository_id, repository, installation, commit, pushed_at, queued_at, attempts FROM (
					SELECT * FROM pending_tree_syncs FINAL
					ORDER BY repository_id, pushed_at, queued_at, commit LIMIT 1 BY repository_id
				)
				WHERE next_retry_at <= fromUnixTimestamp64Milli({now:Int64})
				ORDER BY next_retry_at, repository_id LIMIT {limit:UInt32}`,
				{
					param_now: String(now()),
					param_limit: String(CONCURRENCY),
					output_format_json_quote_64bit_integers: "0",
					date_time_output_format: "iso",
				},
			);
			if (!heads.length || stopping.aborted) return;
			// Even if a queue write fails, let every running checkout drain before starting another round.
			for (const result of await Promise.allSettled(heads.map(processPush)))
				if (result.status === "rejected") throw result.reason;
		}
	}, "processing pending tree syncs failed");
	const sweeps = repeat(async () => {
		await worker.schedule();
		return RETRY_MS;
	});
	return {
		enqueue,
		schedule: worker.schedule,
		start: sweeps.start,
		async stop() {
			await Promise.all([sweeps.stop(), worker.stop()]);
		},
	};
}
