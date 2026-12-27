// Repository identity and admission: which GitHub repository ID went by which name when, and which repositories the
// App holds under an internal owner. Signed PR and `repository` deliveries record names at the instant their payload
// dates. Membership deliveries carry no date, so a redelivered one could be stale: each instead triggers a seed from
// the App's own listing, which also runs at boot and hourly.

import { array, type ObjectValue, object, string } from "@kixel-ai/quest-github/client";
import { type Loop, repeat, singleFlight } from "./background";
import { type Connection, insert, rows } from "./clickhouse";

/** A GitHub ID from a signed payload or the App's listing. */
export function id(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
		throw new Error("invalid GitHub response: expected an ID");
	return value;
}

/** A repository as identity evidence names it. */
export interface Identity {
	id: number;
	/** Lowercase `owner/repo`. */
	name: string;
	/** When it was created, ISO 8601, if the payload says. */
	created: string | null;
	defaultBranch?: string | null;
}

/** The identity of a payload's or listing's repository object. */
export function identity(repository: unknown): Identity {
	const repo = object(repository);
	// Push payloads date it in epoch seconds, every other payload in ISO 8601.
	const created =
		typeof repo.created_at === "number"
			? new Date(repo.created_at * 1000).toISOString()
			: typeof repo.created_at === "string"
				? repo.created_at
				: null;
	return {
		id: id(repo.id),
		name: string(repo.full_name).toLowerCase(),
		created,
		defaultBranch: repo.default_branch == null ? null : string(repo.default_branch),
	};
}

/** A repository_names row: `repository`'s name at `at`, as `source` evidenced it. */
export function observation(repository: Identity, at: string, source: string) {
	return {
		repository_id: repository.id,
		name: repository.name,
		at,
		source,
		created_at: repository.created,
		default_branch: repository.defaultBranch ?? null,
	};
}

type Name = Pick<ReturnType<typeof observation>, "repository_id" | "name" | "default_branch" | "at">;

/** Only PR deliveries can omit repeated evidence. Rename boundaries and dated installation listings always stand. */
export class RepositoryNames {
	private latest = new Map<number, Name>();
	private writing = new Map<number, Promise<void>>();

	async load(db: Connection) {
		const known = await rows<Name>(
			db,
			`SELECT repository_id, name, default_branch, latest_at AS at FROM v_repositories
			INNER JOIN (
				SELECT repository_id, argMax(default_branch, at) AS default_branch,
					formatDateTime(max(at), '%FT%T.%fZ', 'UTC') AS latest_at
				FROM repository_names FINAL GROUP BY repository_id
			) AS evidence USING (repository_id)`,
			{ output_format_json_quote_64bit_integers: "0" },
		);
		for (const row of known) this.record(row);
	}

	record(row: Name) {
		const prior = this.latest.get(row.repository_id);
		if (!prior || Date.parse(prior.at) <= Date.parse(row.at)) this.latest.set(row.repository_id, row);
	}

	/** Serialize the comparison with its write. Never suppress a retry of a failed insert. */
	async pull(db: Connection, row: ReturnType<typeof observation>) {
		const key = row.repository_id;
		const save = async () => {
			const prior = this.latest.get(key);
			if (prior && prior.name === row.name && prior.default_branch === row.default_branch) return;
			await insert(db, "repository_names", [row]);
			this.record(row);
		};
		const done = (this.writing.get(key) ?? Promise.resolve()).catch(() => {}).then(save);
		this.writing.set(key, done);
		try {
			await done;
		} finally {
			if (this.writing.get(key) === done) this.writing.delete(key);
		}
	}
}

/** The ID of the repository GitHub serves `name` as to an installation, or null where it serves none. */
export type Resolve = (name: string, installation: number) => Promise<number | null>;

/** The login of the owner a `repository` delivery's transfer names as its former one, or null for any other. */
export function formerOwner(payload: ObjectValue): string | null {
	if (payload.action !== "transferred" || payload.changes == null) return null;
	const from = object(object(object(payload.changes).owner).from);
	return string(object(from.organization ?? from.user).login).toLowerCase();
}

/** Record the names a `repository` delivery shows, at the instant its payload dates them. */
export async function repositoryEvent(db: Connection, payload: ObjectValue, resolve: Resolve, cache?: RepositoryNames) {
	const repository = identity(payload.repository);
	// The payload's repository is as the event left it, so its last update is when it took this name.
	const since = string(object(payload.repository).updated_at);
	const source = `repository.${String(payload.action)}`;
	const names = [observation(repository, since, source)];
	// The old name was the repository's until just before it changed. The new name's run starts at the change, which
	// v_repository_aliases reads from the source; the old name's reaches back.
	const before = new Date(Date.parse(since) - 1).toISOString();
	const former = (name: string) => observation({ ...repository, name }, before, `${source}.from`);
	const [owner, current] = repository.name.split("/") as [string, string];
	if (payload.action === "renamed" && payload.changes != null) {
		const from = string(object(object(object(payload.changes).repository).name).from);
		names.push(former(`${owner}/${from}`.toLowerCase()));
	}
	// Record what the payload signs before asking GitHub anything, so a failed lookup loses only the former name.
	await insert(db, "repository_names", names);
	cache?.record(names[0]!);
	// A transfer names only the old owner and may rename too, so the old owner with the current name is the old name
	// only while GitHub still serves it as this repository.
	const previous = formerOwner(payload);
	if (previous !== null) {
		const name = `${previous}/${current}`;
		if ((await resolve(name, id(object(payload.installation).id))) === repository.id)
			await insert(db, "repository_names", [former(name)]);
	}
}

/** The App's own view of its installations and their repositories. */
export interface Listing {
	installations(): Promise<ObjectValue[]>;
	/** An installation's repositories, page by page, each with when its response returned (epoch ms). */
	repositories(installation: number): Promise<{ at: number; rows: unknown[] }[]>;
}

/**
 * Record every repository the App holds under an internal owner, each as of when the page listing it returned, and
 * withdraw every admission recorded before the seed began that the listing no longer shows, such as one whose
 * removal GitHub never redelivered. An admission a later seed recorded while this one listed stays. Returns the IDs of
 * the repositories recorded.
 */
export async function seed(
	db: Connection,
	listing: Listing,
	owners: string[],
	now: () => number,
	cache?: RepositoryNames,
): Promise<ReadonlySet<number>> {
	const began = new Date(now()).toISOString();
	const names = [];
	const members = [];
	for (const installation of await listing.installations()) {
		const account = string(object(installation.account).login).toLowerCase();
		// A suspended installation can read nothing, and one under another owner is never admitted.
		if (!owners.includes(account) || installation.suspended_at != null) continue;
		const installationId = id(installation.id);
		// A page shows each name held by when it returned, so a handover while it was read never dates earlier, and one
		// while a later page was read never dates this page's sighting after it.
		for (const page of await listing.repositories(installationId)) {
			const at = new Date(page.at).toISOString();
			for (const row of array(page.rows)) {
				const repository = identity(row);
				names.push(observation(repository, at, "seed"));
				members.push({
					repository_id: repository.id,
					installation: installationId,
					admitted: true,
					archived: row.archived === true,
					at,
				});
			}
		}
	}
	const recorded = new Set(members.map((m) => m.repository_id));
	const held = new Set(members.map((m) => `${m.repository_id}/${m.installation}`));
	const admitted = await rows<{ repository_id: number; installation: number; archived: boolean }>(
		db,
		"SELECT repository_id, installation, archived FROM app_repositories FINAL WHERE admitted AND at < {at:DateTime64(3, 'UTC')}",
		{
			param_at: began.replace("T", " ").replace("Z", ""),
			output_format_json_quote_64bit_integers: "0",
		},
	);
	const withdrawn = new Date(now()).toISOString();
	for (const row of admitted)
		if (!held.has(`${row.repository_id}/${row.installation}`))
			members.push({
				repository_id: row.repository_id,
				installation: row.installation,
				admitted: false,
				// The listing no longer says, so its backlog stays hidden if it was.
				archived: row.archived,
				at: withdrawn,
			});
	if (names.length > 0) await insert(db, "repository_names", names);
	for (const row of names) cache?.record(row);
	if (members.length > 0) await insert(db, "app_repositories", members);
	return recorded;
}

/** Seed the contents of the repository with ID `repository`, as `installation` reads it, writing its `issue_seeds` row last. */
export type Sync = (repository: number, installation: number) => Promise<void>;

/** Sync each admitted repository no sync has completed for, one at a time. */
async function syncUnseeded(db: Connection, sync: Sync, stopping: AbortSignal) {
	const unseeded = await rows<{ repository_id: number; installation: number }>(
		db,
		`SELECT repository_id, min(installation) AS installation FROM app_repositories FINAL
		WHERE admitted AND repository_id NOT IN (SELECT repository_id FROM issue_seeds)
		GROUP BY repository_id ORDER BY repository_id`,
		{ output_format_json_quote_64bit_integers: "0" },
	);
	for (const { repository_id, installation } of unseeded) {
		if (stopping.aborted) return;
		// One repository that keeps failing must not starve those ordered after it.
		try {
			await sync(repository_id, installation);
		} catch (error) {
			console.error(`seeding repository ${repository_id} failed`, error);
		}
	}
}

/** Seeds of the App's repositories, one at a time, each then syncing newly admitted repositories in the background. */
interface Tracker extends Loop {
	names: RepositoryNames;
	/**
	 * Seed after any seed already running, failing as it fails, in one run shared by every call made before it starts.
	 * Never waits for a sync.
	 */
	seed(): Promise<void>;
	/** Read which repositories earlier seeds admitted, for {@link admitted} to answer before this process's first. */
	load(): Promise<void>;
	/** Whether the last seed, or {@link load}, found the repository with this ID admitted. */
	admitted(repository: number): boolean;
}

/** A {@link Tracker} recording into `db`. */
export function tracker(db: Connection, listing: Listing, owners: string[], now: () => number, sync: Sync): Tracker {
	const { schedule, stop } = singleFlight(
		(stopping) => syncUnseeded(db, sync, stopping),
		"finding repositories to seed failed",
	);
	const names = new RepositoryNames();
	let admitted: ReadonlySet<number> = new Set();
	let last: Promise<void> = Promise.resolve();
	/** The run not yet started, which reads the listing after every call that joins it. */
	let waiting: Promise<void> | null = null;
	const run = () => {
		waiting ??= last = last
			.catch(() => {})
			.then(async () => {
				waiting = null;
				admitted = await seed(db, listing, owners, now, names);
				void schedule();
			});
		return waiting;
	};
	// Hourly, so the next sweep retries a failed one.
	const sweeps = repeat(async () => {
		try {
			await run();
		} catch (error) {
			console.error("seeding the App's repositories failed", error);
		}
		return 3_600_000;
	});
	return {
		names,
		seed: run,
		async load() {
			await names.load(db);
			const found = await rows<{ repository_id: number }>(
				db,
				"SELECT DISTINCT repository_id FROM app_repositories FINAL WHERE admitted",
				{ output_format_json_quote_64bit_integers: "0" },
			);
			admitted = new Set(found.map((row) => row.repository_id));
		},
		admitted: (repository) => admitted.has(repository),
		start: sweeps.start,
		async stop() {
			await Promise.all([sweeps.stop(), stop()]);
		},
	};
}
