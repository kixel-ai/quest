import { Access } from "./access";
import { fromBase64, toBase64 } from "./crypto";
import * as fanout from "./fanout";
import type { Reader } from "./forge";
import { type Api, GITHUB, GitHubError } from "./github";
import * as junit from "./junit";
import type * as raw from "./raw";
import { chunks } from "./records";
import type { Db, Statement } from "./store";

// Each repository's measurements, read from the `kixel-metrics` artifacts its Actions runs upload once the run attempt
// that uploaded them finishes, so CI holds no write token. An artifact is hostile input, from a fork's pull request as
// readily as from the default branch: it is bounded in bytes before it is parsed, and parsed strictly, so a run
// attempt stores all of its points or none. Each archive is appended to the repository's log in the raw store as
// GitHub served it, and kept for good after GitHub deletes it; the metric and test-result tables derive from the log
// alone.

/** The most bytes one run attempt's metrics archives may hold together, as uploaded (compressed). */
export const ARCHIVES = 1 << 20;

/**
 * The most bytes one run attempt's `metrics.json` and `junit.xml` files may inflate to together. Deflate reaches about
 * 1000:1, so the archives' budget alone would admit a gigabyte; this one sets how many points, series, and rows a run
 * can add, and, since the files are parsed whole and everything after is done a batch at a time, the memory a read
 * holds: about this many bytes times a small constant, whatever the files' shape.
 */
export const FILES = 8 << 20;

/** An artifact, or one run attempt's set of them, that cannot be read as metrics however often it is fetched. */
export class Unreadable extends Error {}

/** A zip archive's files, listed from its central directory without inflating any. */
export interface Archive {
	/** Every file's path, in the archive's order. */
	names: string[];
	/**
	 * The file at `name`, deflated or stored, inflated to at most `limit` bytes: a file whose declared size exceeds it is
	 * refused before inflating, and one that inflates past its declared size is cut off.
	 */
	read(name: string, limit: number): Promise<Uint8Array>;
}

/**
 * A zip archive as `actions/upload-artifact` writes one: its sizes in the central directory, as each local header
 * defers them to a data descriptor. Refuses ZIP64, encryption, two files of one path, and a directory it cannot read.
 */
export function unzip(zip: Uint8Array): Archive {
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	const u16 = (at: number) => (at + 2 <= zip.length ? view.getUint16(at, true) : fail("truncated"));
	const u32 = (at: number) => (at + 4 <= zip.length ? view.getUint32(at, true) : fail("truncated"));
	const fail = (why: string): never => {
		throw new Unreadable(`not a zip archive: ${why}`);
	};
	// The end of central directory record, before a comment of at most 65535 bytes.
	let end = -1;
	for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at--)
		if (u32(at) === 0x06054b50) {
			end = at;
			break;
		}
	if (end < 0) fail("no end of central directory");
	const entries = u16(end + 10);
	const size = u32(end + 12);
	const offset = u32(end + 16);
	if (u16(end + 4) !== 0 || u16(end + 6) !== 0 || u16(end + 8) !== entries) fail("spans disks");
	if (entries === 0xffff || size === 0xffffffff || offset === 0xffffffff) fail("ZIP64");
	if (offset + size > end) fail("central directory overlaps its end");
	const files = new Map<string, { flags: number; method: number; compressed: number; size: number; local: number }>();
	const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
	for (let at = offset, i = 0; i < entries; i++) {
		if (at + 46 > offset + size || u32(at) !== 0x02014b50) fail("bad central directory");
		const nameLength = u16(at + 28);
		const next = at + 46 + nameLength + u16(at + 30) + u16(at + 32);
		if (next > offset + size) fail("bad central directory");
		const name = decoder.decode(zip.subarray(at + 46, at + 46 + nameLength));
		if (files.has(name)) fail(`two files named ${name}`);
		files.set(name, {
			flags: u16(at + 8),
			method: u16(at + 10),
			compressed: u32(at + 20),
			size: u32(at + 24),
			local: u32(at + 42),
		});
		at = next;
	}
	return { names: [...files.keys()], read };

	async function read(name: string, limit: number): Promise<Uint8Array> {
		const found = files.get(name) ?? fail(`no file named ${name}`);
		if (found.flags & 1) fail(`${name} is encrypted`);
		if (found.size > limit)
			throw new Unreadable(`${name} is ${found.size} bytes inflated, over the ${limit} inflated bytes left to read`);
		if (found.compressed === 0xffffffff || found.size === 0xffffffff) fail("ZIP64");
		if (u32(found.local) !== 0x04034b50) fail("bad local header");
		const start = found.local + 30 + u16(found.local + 26) + u16(found.local + 28);
		if (start + found.compressed > offset) fail("file data overlaps the central directory");
		const data = zip.subarray(start, start + found.compressed);
		if (found.method === 0) {
			if (found.compressed !== found.size) fail("stored sizes disagree");
			return data;
		}
		if (found.method !== 8) fail(`compression method ${found.method}`);
		// The declared size bounds what inflating may produce, so a small archive cannot expand without limit.
		const out = new Uint8Array(found.size);
		let length = 0;
		try {
			const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (length + value.length > out.length) {
					await reader.cancel();
					fail(`${name} inflates past its declared size`);
				}
				out.set(value, length);
				length += value.length;
			}
		} catch (err) {
			if (err instanceof Unreadable) throw err;
			fail(`${name} does not inflate: ${err instanceof Error ? err.message : String(err)}`);
		}
		if (length !== out.length) fail(`${name} inflates short of its declared size`);
		return out;
	}
}

/** The files a report holds, by path in its archive. */
export interface Report {
	/** The report's place in the artifact: its directory, empty for one at the root. */
	dir: string;
	metrics: string | null;
	junit: string | null;
}

/**
 * The reports in an archive: each directory, at the root or one or two down, that holds a `metrics.json` or a
 * `junit.xml`, as `quest test --report` writes `<task>/` and, for a Cargo task, `<task>/<crate>/`. One that sits deeper,
 * or whose path has an empty, `.`, or `..` segment or a control character, is no report but a refusal, so an artifact never half reads.
 */
export function reports(names: string[]): Report[] {
	const found = new Map<string, Report>();
	for (const name of names) {
		// A Windows path would hide its file from the split below, so it is refused rather than skipped.
		if (/\\(junit\.xml|metrics\.json)$/.test(name)) throw new Unreadable(`${name} has a backslash in its path`);
		const parts = name.split("/");
		const file = parts.pop();
		if (file !== "metrics.json" && file !== "junit.xml") continue;
		if (parts.some((part) => part === "" || part === "." || part === ".."))
			throw new Unreadable(`${name} has an empty, . or .. segment in its path`);
		// The flake tables join a key to a part number with a newline, so a name may not hold one, or any control character.
		if (/\p{Cc}/u.test(name)) throw new Unreadable(`${name} has a control character in its path`);
		if (parts.length > 2) throw new Unreadable(`${name} is more than two directories down`);
		const dir = parts.join("/");
		const report = found.get(dir) ?? { dir, metrics: null, junit: null };
		report[file === "junit.xml" ? "junit" : "metrics"] = name;
		found.set(dir, report);
	}
	return [...found.values()].sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
}

/** One measurement an artifact holds. */
export interface Point {
	benchmark: string;
	measure: string;
	unit: string;
	/** Its sample's position in the artifact. */
	sample: number;
	commit: string;
	value: number;
	lower: number | null;
	upper: number | null;
}

/** The longest benchmark name taken, in characters, as Bencher allows. */
const BENCHMARK_LIMIT = 1024;
/** The longest measure or unit name taken, in characters. */
const NAME_LIMIT = 64;

/** A validated `metrics.json`: how many points it holds, their `bound` size, and each as often as it is iterated, none kept. */
export interface Parsed extends Iterable<Point> {
	count: number;
	size: number;
}

/**
 * Measures the bytes `write` binds for a point, its names spelled out in UTF-8, which a long benchmark shared by many
 * measures multiplies. Each distinct name is encoded once.
 */
function bounder(): (p: Point) => number {
	const encoder = new TextEncoder();
	const known = new Map<string, number>();
	const bytes = (name: string) => {
		let n = known.get(name);
		if (n === undefined) {
			n = encoder.encode(name).length;
			known.set(name, n);
		}
		return n;
	};
	return (p) => bytes(p.benchmark) + bytes(p.measure) + bytes(p.unit) + 80;
}

/**
 * The points of a `metrics.json`, failing on any missing, extra, or ill-typed field before returning, so what it
 * returns is read without fear and a run stores all of its points or none. It is an object of `units`, each
 * measure's unit, and `samples`, each an observation: `metrics` in the [Bencher Metric Format](https://bencher.dev/docs/reference/bencher-metric-format/)
 * and, for a sample of another commit than the run's, such as a paired comparison's base, its `commit`. The points
 * are made one at a time, so a file holds in memory its own tree and no more, whatever its points' number.
 */
export function parse(text: string, head: string): Parsed {
	const fail = (why: string): never => {
		throw new Unreadable(`malformed metrics.json: ${why}`);
	};
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		fail("not JSON");
	}
	const isObject = (value: unknown): value is Record<string, unknown> =>
		typeof value === "object" && value !== null && !Array.isArray(value);
	const exact = (value: Record<string, unknown>, keys: string[], what: string) => {
		const extra = Object.keys(value).find((key) => !keys.includes(key));
		if (extra !== undefined) fail(`${what} has an unknown field ${JSON.stringify(extra)}`);
	};
	const name = (value: string, limit: number, what: string): string =>
		value !== "" && [...value].length <= limit && !/\p{Cc}/u.test(value) ? value : fail(`bad ${what} name`);
	const number = (value: unknown, what: string): number =>
		typeof value === "number" && Number.isFinite(value) ? value : fail(`${what} is not a finite number`);
	if (!isObject(json)) return fail("not an object");
	exact(json, ["units", "samples"], "the file");
	const { units, samples } = json;
	if (!isObject(units)) return fail("units is not an object");
	for (const [measure, unit] of Object.entries(units)) {
		name(measure, NAME_LIMIT, "measure");
		if (typeof unit !== "string") return fail(`measure ${measure}'s unit is not a string`);
		name(unit, NAME_LIMIT, "unit");
	}
	if (!Array.isArray(samples) || samples.length === 0) return fail("samples is not a non-empty list");
	const walk = function* (): Generator<Point> {
		for (const [i, sample] of samples.entries()) {
			const where = `sample ${i}`;
			if (!isObject(sample)) return fail(`${where} is not an object`);
			exact(sample, ["commit", "metrics"], where);
			const commit = sample.commit === undefined ? head : sample.commit;
			if (typeof commit !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit))
				return fail(`${where}'s commit is not a full commit ID`);
			if (!isObject(sample.metrics) || Object.keys(sample.metrics).length === 0)
				return fail(`${where}'s metrics is not a non-empty object`);
			for (const [benchmark, measures] of Object.entries(sample.metrics)) {
				name(benchmark, BENCHMARK_LIMIT, "benchmark");
				if (!isObject(measures) || Object.keys(measures).length === 0)
					return fail(`${where}'s ${benchmark} is not a non-empty object`);
				for (const [measure, metric] of Object.entries(measures)) {
					const what = `${where}'s ${benchmark} ${measure}`;
					const unit = units[measure];
					if (typeof unit !== "string") return fail(`${what} has no unit`);
					if (!isObject(metric)) return fail(`${what} is not an object`);
					exact(metric, ["value", "lower_value", "upper_value"], what);
					const value = number(metric.value, `${what}'s value`);
					const lower = metric.lower_value === undefined ? null : number(metric.lower_value, `${what}'s lower_value`);
					const upper = metric.upper_value === undefined ? null : number(metric.upper_value, `${what}'s upper_value`);
					if ((lower !== null && lower > value) || (upper !== null && upper < value))
						fail(`${what}'s value is outside its bounds`);
					yield { benchmark, measure, unit, sample: i, commit, value, lower, upper };
				}
			}
		}
	};
	let count = 0;
	let size = 0;
	const bound = bounder();
	for (const p of walk()) {
		count++;
		size += bound(p);
	}
	return { count, size, [Symbol.iterator]: walk };
}

/** An artifact as the Actions API lists it. */
interface RestArtifact {
	id: number;
	name: string;
	size_in_bytes: number;
	expired: boolean;
	created_at: string;
}

/** One finished run attempt, as `readRun` reads it. */
export interface Attempt {
	id: number;
	attempt: number;
	/** Its workflow, by ID, which its display name may share with another, and that name. */
	workflow: { id: number; name: string };
	/** The branch its series are kept under, a fork's as `owner:branch`; null when it is not known. */
	branch: string | null;
	sha: string;
	/** When the attempt started, epoch ms. */
	at: number;
}

/** The most characters of a reason a run keeps: some quote names from the artifact, which a peer sizes. */
const ERROR = 1000;

/** Whether an artifact's name marks it as metrics: `kixel-metrics`, or `kixel-metrics-` and a suffix, one per job. */
const isMetrics = (name: string) => name === "kixel-metrics" || name.startsWith("kixel-metrics-");

/**
 * One artifact's `junit.xml`, by artifact, so one job's tests are told from another's: its text, which keeping it reads
 * again for the names of the tests that failed, and every test's outcome by hash.
 */
interface Tests {
	artifact: string;
	text: string;
	outcomes: junit.Outcomes;
}

/** An attempt as its metrics entry keeps it: as `read` takes it, and whether its head is the repository's own. */
export type Read = Attempt & { own: boolean };

/** An attempt's metrics artifacts as the repository's log keeps them: what GitHub served, and what deriving needs. */
export interface Logged extends raw.Entry {
	kind: "metrics";
	context: {
		attempt: Read;
		/** The repository's default branch when the attempt was read, which says whether its series are the default's. */
		defaultBranch: string | null;
		/** The cutoff for retaining test results, recorded with the entry so replay prunes the same rows. */
		tests: number;
	};
	body: {
		/** Each artifact read, by name, with its archive as GitHub served it, in base64. */
		artifacts: { id: number; name: string; zip: string }[];
		/** Why the first artifact not among them could not be read, as when it expired; null when every one was. */
		unreadable: string | null;
	};
}

/**
 * Appends `attempt`'s metrics artifacts to the repository's log, each archive as GitHub served it, which derives what
 * they hold, unless the log holds them already; nothing when it uploaded none. Artifacts belong to a run, not an
 * attempt, so one belongs to the attempt that was running when it was created. One GitHub no longer serves, or that
 * would pass the archives' budget, is kept as why the attempt went unread. Throws on a failure a later read may not
 * meet, such as GitHub answering with an error.
 */
export async function read(reader: Reader, attempt: Read, defaultBranch: string | null): Promise<void> {
	const { repo, client, log, db } = reader;
	const [held] = await log.read<{ since: number | null }>([
		db
			.prepare("SELECT NULL AS since FROM metric_runs WHERE repository_id = ? AND run_id = ? AND attempt = ?")
			.bind(repo.id, attempt.id, attempt.attempt),
	]);
	if (held?.length) return;
	const path = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
	const { items } = await client.all<RestArtifact>(
		`${path}/actions/runs/${attempt.id}/artifacts?per_page=100`,
		"artifacts",
	);
	let ours = items.filter((a) => isMetrics(a.name) && Date.parse(a.created_at) >= attempt.at);
	if (ours.length === 0) return;
	const next = await nextStart(client, path, attempt);
	if (next !== null) ours = ours.filter((a) => Date.parse(a.created_at) < next);
	if (ours.length === 0) return;
	const body: Logged["body"] = { artifacts: [], unreadable: null };
	// A run naming no branch is unread whatever its artifacts hold. One artifact that cannot be read leaves the attempt
	// unread, but the rest that fit are still kept, since GitHub may delete them before the log is read again.
	if (attempt.branch !== null) {
		let archives = ARCHIVES;
		for (const artifact of ours.sort((a, b) => a.name.localeCompare(b.name)))
			try {
				if (artifact.expired) throw new Unreadable(`${artifact.name} expired before it was read`);
				if (artifact.size_in_bytes > archives)
					throw new Unreadable(
						`${artifact.name} is ${artifact.size_in_bytes} bytes, over the ${archives} compressed bytes left to read`,
					);
				const zip = await download(client, `${path}/actions/artifacts/${artifact.id}/zip`, archives, artifact.name);
				archives -= zip.length;
				body.artifacts.push({ id: artifact.id, name: artifact.name, zip: toBase64(zip) });
			} catch (err) {
				if (!(err instanceof Unreadable)) throw err;
				body.unreadable ??= err.message.slice(0, ERROR);
			}
	}
	const { id, attempt: n, workflow, branch, sha, at, own } = attempt;
	const now = Date.now();
	const entry: Logged = {
		kind: "metrics",
		at: now,
		context: {
			attempt: { id, attempt: n, workflow, branch, sha, at, own },
			defaultBranch,
			tests: now - RECENT,
		},
		body,
	};
	await log.write(entry);
}

/**
 * What a metrics entry writes, from it alone, into tables named after `shadow`: its points, a batch at a time ahead of
 * the rest, then its run, the test results of the repository's own attempt in place of any it had, and the prune of
 * what the window no longer keeps as of when it was logged. Every artifact is validated before the first point is
 * written, so an attempt stores all of its points or none.
 */
export async function derive(db: Db, shadow: string, repositoryId: number, entry: Logged): Promise<raw.Derived> {
	const { attempt, defaultBranch } = entry.context;
	let files: { artifact: string; points: Parsed }[] = [];
	let results: Tests[] = [];
	let error: string | null = null;
	try {
		if (attempt.branch === null) throw new Unreadable("its run names no branch of a repository GitHub still has");
		let inflated = FILES;
		let stored = STORED;
		const text = async (archive: Archive, name: string, key: string): Promise<string> => {
			const file = await archive.read(name, inflated);
			inflated -= file.length;
			try {
				return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(file);
			} catch {
				throw new Unreadable(`${key}'s ${name.split("/").pop()} is not UTF-8`);
			}
		};
		for (const artifact of entry.body.artifacts) {
			const archive = unzip(fromBase64(artifact.zip));
			const found = reports(archive.names);
			if (found.length === 0) throw new Unreadable(`${artifact.name} holds no metrics.json or junit.xml`);
			for (const report of found) {
				// Each is keyed as the artifact, then its directory, so one job's or task's results are told from another's.
				const key = report.dir === "" ? artifact.name : `${artifact.name}/${report.dir}`;
				const metrics = report.metrics === null ? null : await text(archive, report.metrics, key);
				const xml = report.junit === null ? null : await text(archive, report.junit, key);
				try {
					if (metrics !== null) {
						const points = parse(metrics, attempt.sha);
						stored -= points.size;
						if (stored < 0)
							throw new Unreadable(`its points and test results take over the ${STORED} bytes an attempt may store`);
						files.push({ artifact: key, points });
					}
					if (xml !== null) {
						const tests = await junit.outcomes(xml);
						stored -= tests.stored(key);
						if (stored < 0)
							throw new Unreadable(`its points and test results take over the ${STORED} bytes an attempt may store`);
						results.push({ artifact: key, text: xml, outcomes: tests });
					}
				} catch (err) {
					// A report below the root is named, since an artifact may hold one per task.
					if (err instanceof Unreadable && report.dir !== "") err.message = `${key}: ${err.message}`;
					throw err;
				}
			}
		}
		if (entry.body.unreadable !== null) throw new Unreadable(entry.body.unreadable);
	} catch (err) {
		if (!(err instanceof Unreadable)) throw err;
		error = err.message.slice(0, ERROR);
		files = [];
		results = [];
	}
	const source: Source = {
		repositoryId,
		attempt,
		branch: attempt.branch ?? "",
		main: attempt.branch !== null && attempt.branch === defaultBranch,
	};
	const statements = stored(db, shadow, source, {
		points: files.reduce((n, file) => n + file.points.count, 0),
		error,
		at: entry.at,
		tests: entry.context.tests,
	});
	// Its tests are written ahead, before the prune, which an attempt older than the window then leaves none of.
	async function* ahead(): AsyncGenerator<Statement[]> {
		if (attempt.own) yield* keepTests(db, shadow, repositoryId, attempt, results);
		yield* batches(db, shadow, source, files);
	}
	if (!attempt.own && files.length === 0) return { statements };
	return { ahead: { [Symbol.asyncIterator]: ahead }, statements };
}

/**
 * The batches that keep each test result `attempt` read into tables named after `shadow`, in place of any it had, in
 * batches of about `WRITE` bytes: each test that failed, by artifact, name, and hash, and the tests each artifact passed, by hash, so a
 * suite that passes costs 8 bytes a test. Every artifact's rows share batches flushed by size, so an attempt's queries
 * follow its bytes however many artifacts it has. Every batch is idempotent and deletes nothing, since an entry's rows
 * are the same each time it derives: a write that stopped partway, or two replays of one entry at once, as the
 * repository's object and its `Runs` object may make, leave the whole attempt.
 */
async function* keepTests(
	db: Db,
	shadow: string,
	repositoryId: number,
	attempt: { id: number; attempt: number; at: number },
	results: Tests[],
): AsyncGenerator<Statement[]> {
	let statements: Statement[] = [];
	let failures: unknown[][] = [];
	let size = 0;
	const take = () => {
		statements.push(
			...chunks(failures).map((part) =>
				db
					.prepare(
						`INSERT INTO ${shadow}test_results (repository_id, run_id, attempt, artifact, test, passed, at, hash)
					SELECT ?1, ?2, ?3, value ->> 0, value ->> 1, value ->> 2, ?4, value ->> 3 FROM json_each(?5) WHERE true
					ON CONFLICT DO NOTHING`,
					)
					.bind(repositoryId, attempt.id, attempt.attempt, attempt.at, part),
			),
		);
		const full = statements;
		statements = [];
		failures = [];
		size = 0;
		return full;
	};
	// In UTF-8 bytes, as `Outcomes.stored` charges them, so `STORED` bounds this attempt's batches.
	const encoder = new TextEncoder();
	for (const { artifact, text, outcomes } of results) {
		const name = encoder.encode(artifact).length;
		// The file is read again for the names of the tests that failed, which its outcomes hold only by hash.
		for await (const batch of junit.reports(text))
			for (const r of batch) {
				const o = outcomes.outcome(r.hash);
				if (!o?.failed) continue;
				failures.push([artifact, r.id, o.passed ? 1 : 0, junit.hex(r.hash)]);
				size += name + encoder.encode(r.id).length + junit.ROW;
				if (size >= WRITE) yield take();
			}
		const passed = outcomes.passed();
		// An artifact that passed nothing still keeps its empty first part, which says it ran.
		const count = Math.max(1, Math.ceil(passed.length / junit.PART));
		for (let part = 0; part < count; part++) {
			const hashes = Array.from(passed.subarray(part * junit.PART, (part + 1) * junit.PART), junit.hex).join("");
			statements.push(
				db
					.prepare(
						`INSERT INTO ${shadow}test_passes (repository_id, run_id, attempt, artifact, hashes, at)
					VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET hashes = excluded.hashes, at = excluded.at`,
					)
					.bind(repositoryId, attempt.id, attempt.attempt, partName(artifact, part), hashes, attempt.at),
			);
			size += name + hashes.length + junit.ROW;
			if (size >= WRITE) yield take();
		}
	}
	if (statements.length > 0 || failures.length > 0) yield take();
}

/** The `artifact` of a passes row: the artifact's name, and its part past the first. */
const partName = (artifact: string, part: number) => (part === 0 ? artifact : `${artifact}\n${part}`);

/** When the attempt after `attempt` started, or null when none has. */
async function nextStart(client: Api, path: string, attempt: Attempt): Promise<number | null> {
	try {
		const next = await client.get<{ run_started_at: string | null; created_at: string }>(
			`${path}/actions/runs/${attempt.id}/attempts/${attempt.attempt + 1}`,
		);
		return Date.parse(next.run_started_at ?? next.created_at);
	} catch (err) {
		if (err instanceof GitHubError && err.status === 404) return null;
		// Another attempt's request, so its failure is no failure of this attempt's own: a plain error, which only retries.
		if (err instanceof GitHubError && err.status >= 500) throw new Error(err.message, { cause: err });
		throw err;
	}
}

/** A download's bytes, such as an artifact's archive, refusing more than `limit`; one gone since it was listed is unreadable. */
export async function download(client: Api, path: string, limit: number, name: string): Promise<Uint8Array> {
	let res: Response;
	try {
		res = await client.download(path);
		// A signed storage URL lasts a minute, so a refusal may only be its expiry: ask for a fresh one once.
		if (res.status === 403) {
			await res.body?.cancel();
			res = await client.download(path);
		}
	} catch (err) {
		if (err instanceof GitHubError && (err.status === 404 || err.status === 410))
			throw new Unreadable(`${name} was deleted before it was read`);
		throw err;
	}
	if (!res.ok) {
		await res.body?.cancel();
		// A refusal that repeats would fail every retry of the repository's reads, so it is the artifact's, unlike a
		// storage outage or throttle, which is neither GitHub's answer for the attempt (a plain error) nor a refusal.
		if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429)
			throw new Unreadable(`${name} was refused by storage with ${res.status}`);
		if (res.status >= 500) throw new Error(`GitHub storage GET for ${path}: ${res.status}`);
		throw new GitHubError(`GitHub storage GET for ${path}: ${res.status}`, res.status);
	}
	const declared = Number(res.headers.get("Content-Length") ?? Number.NaN);
	if (declared > limit) {
		await res.body?.cancel();
		throw new Unreadable(`${name} is ${declared} bytes, over the ${limit} compressed bytes left to read`);
	}
	const chunks: Uint8Array[] = [];
	let length = 0;
	const reader = (res.body ?? new Blob([]).stream()).getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		length += value.length;
		if (length > limit) {
			await reader.cancel();
			throw new Unreadable(`${name} is over the ${limit} compressed bytes left to read`);
		}
		chunks.push(value);
	}
	const out = new Uint8Array(length);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.length;
	}
	return out;
}

/** Where a metrics entry's rows go: its repository, the attempt that measured them, and the branch they are kept under. */
interface Source {
	repositoryId: number;
	attempt: Attempt;
	branch: string;
	/** Whether that branch was the repository's default when the attempt was read. */
	main: boolean;
}

/**
 * The statements that record `source`'s run, how many points it stored or why none, and prune what the window no
 * longer keeps as of `at`, when its entry was logged, so a replay prunes what the first write did.
 */
function stored(
	db: Db,
	shadow: string,
	{ repositoryId, attempt, branch, main }: Source,
	{ points, error, at, tests }: { points: number; error: string | null; at: number; tests: number },
): Statement[] {
	return [
		db
			.prepare(
				`INSERT INTO ${shadow}metric_runs (repository_id, run_id, attempt, branch, workflow_id, workflow, head_sha, at,
				points, error, main)
			VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
			ON CONFLICT (repository_id, run_id, attempt) DO UPDATE SET branch = ?4, workflow_id = ?5, workflow = ?6,
				head_sha = ?7, at = ?8, points = ?9, error = ?10, main = ?11`,
			)
			.bind(
				repositoryId,
				attempt.id,
				attempt.attempt,
				branch,
				attempt.workflow.id,
				attempt.workflow.name,
				attempt.sha,
				attempt.at,
				points,
				error,
				main ? 1 : 0,
			),
		// is shown no further back than `RECENT`, so a peer's pushes cannot grow what is stored without bound. Whether a
		// series or run was the default's is what was true when it was written, so renaming the default branch purges
		// nothing, and a former default's later writes expire.
		db
			.prepare(
				`DELETE FROM ${shadow}metric_points WHERE at < ?2
			AND series_id IN (SELECT id FROM ${shadow}metric_series WHERE repository_id = ?1 AND main = 0)`,
			)
			.bind(repositoryId, at - RECENT),
		db
			.prepare(`DELETE FROM ${shadow}metric_runs WHERE repository_id = ?1 AND at < ?2 AND main = 0`)
			.bind(repositoryId, at - RECENT),
		...["test_results", "test_passes"].map((table) =>
			db.prepare(`DELETE FROM ${shadow}${table} WHERE repository_id = ? AND at < ?`).bind(repositoryId, tests),
		),
		emptied(db, shadow, repositoryId),
	];
}

/**
 * How many bytes of rows one batch written ahead binds, so what it holds is a constant however many points a file
 * has, and an attempt at `STORED` takes a dozen batches.
 */
export const WRITE = 4 << 20;

/**
 * The most bytes an attempt's points and test results may bind, so their writes take at most a dozen batches whatever
 * its files' shape: `FILES` alone admits 30 times as many when long benchmark or suite names repeat in every row. Files
 * at `FILES` with the least JSON a point takes fit.
 */
export const STORED = 12 * WRITE;

/**
/**
 * A series' id: the first 53 bits of its key's SHA-256, so a replay names it as the first write did, whatever other
 * repositories' series the table holds, and only the same series ever takes it again.
 */
async function seriesId(source: Source, point: { benchmark: string; measure: string; unit: string }): Promise<number> {
	const key = [source.repositoryId, source.branch, source.main, point.benchmark, point.measure, point.unit];
	const digest = new DataView(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(key))));
	return (digest.getUint32(0) & 0x1fffff) * 2 ** 32 + digest.getUint32(4);
}

/**
 * The batches that store `files`' points under `source`, with their series, a batch of rows at a time across every
 * file, so the batches follow the bytes stored however many artifacts hold them. Each is idempotent, so a replay cut
 * short writes them again; the points of an attempt whose run is not recorded show on no page. A series a write named
 * before keeps its id, and one whose id another series holds fails loudly.
 */
async function* batches(
	db: Db,
	shadow: string,
	source: Source,
	files: { artifact: string; points: Parsed }[],
): AsyncGenerator<Statement[]> {
	const { repositoryId, attempt, branch, main } = source;
	// Each point names its artifact by its place here, so a long name costs its bytes once a batch, not once a point.
	const artifacts = JSON.stringify(files.map((file) => file.artifact));
	let rows: { key: string; row: unknown[] }[] = [];
	let series = new Map<string, Point>();
	let size = 0;
	const flush = async (): Promise<Statement[]> => {
		const ids = new Map<string, number>();
		const named = await Promise.all(
			[...series].map(async ([key, p]) => {
				const id = await seriesId(source, p);
				ids.set(key, id);
				return [id, p.benchmark, p.measure, p.unit];
			}),
		);
		// By series, which the points' primary key and indexes lead with: in the files' order, each point lands on a random
		// page of every index, which took twice as long. The sort is stable, so a series' points keep their files' order,
		// and splits a batch's statements by id; each statement then orders by the id stored, which a series seeded
		// before ids were hashed kept.
		const sorted = rows.sort((a, b) => (ids.get(a.key) ?? 0) - (ids.get(b.key) ?? 0)).map((r) => r.row);
		const statements = [
			...chunks(named).map((part) =>
				db
					.prepare(
						`INSERT INTO ${shadow}metric_series (id, repository_id, branch, benchmark, measure, unit, main)
					SELECT value ->> 0, ?1, ?2, value ->> 1, value ->> 2, value ->> 3, ?3 FROM json_each(?4) WHERE true
					ON CONFLICT (repository_id, branch, main, benchmark, measure, unit) DO NOTHING`,
					)
					.bind(repositoryId, branch, main ? 1 : 0, part),
			),
			// The points drive the join (CROSS JOIN fixes the order): left to choose, SQLite scans every series of the
			// branch once per point, which took minutes at `FILES`.
			...chunks(sorted).map((part) =>
				db
					.prepare(
						`INSERT INTO ${shadow}metric_points (series_id, run_id, attempt, artifact, sample, commit_sha, at, value,
						lower, upper)
					SELECT s.id, ?3, ?4, json_extract(?7, '$[' || (p.value ->> 8) || ']'), p.value ->> 3, p.value ->> 4, ?5,
						p.value ->> 5, p.value ->> 6, p.value ->> 7
					FROM json_each(?6) p CROSS JOIN ${shadow}metric_series s ON s.repository_id = ?1 AND s.branch = ?2
						AND s.main = ?8 AND s.benchmark = p.value ->> 0 AND s.measure = p.value ->> 1
						AND s.unit = p.value ->> 2
					WHERE true ORDER BY s.id, p.key ON CONFLICT DO NOTHING`,
					)
					.bind(repositoryId, branch, attempt.id, attempt.attempt, attempt.at, part, artifacts, main ? 1 : 0),
			),
		];
		rows = [];
		series = new Map();
		size = 0;
		return statements;
	};
	const bound = bounder();
	for (const [i, { points }] of files.entries())
		for (const p of points) {
			const key = JSON.stringify([p.benchmark, p.measure, p.unit]);
			rows.push({ key, row: [p.benchmark, p.measure, p.unit, p.sample, p.commit, p.value, p.lower, p.upper, i] });
			series.set(key, p);
			size += bound(p);
			if (size >= WRITE) yield await flush();
		}
	if (rows.length > 0) yield await flush();
}

/**
 * The statements that forget what a run's artifacts held, or one attempt's, from tables named after `shadow`, as when
 * GitHub no longer has the run.
 */
export function gone(
	db: Db,
	shadow: string,
	repositoryId: number,
	{ id, attempt }: { id: number; attempt: number | null },
): Statement[] {
	return [
		db
			.prepare(
				`DELETE FROM ${shadow}metric_points WHERE run_id = ?2 AND (?3 IS NULL OR attempt = ?3)
			AND series_id IN (SELECT id FROM ${shadow}metric_series WHERE repository_id = ?1)`,
			)
			.bind(repositoryId, id, attempt),
		...["metric_runs", "test_results", "test_passes"].map((table) =>
			db
				.prepare(
					`DELETE FROM ${shadow}${table} WHERE repository_id = ?1 AND run_id = ?2 AND (?3 IS NULL OR attempt = ?3)`,
				)
				.bind(repositoryId, id, attempt),
		),
		emptied(db, shadow, repositoryId),
	];
}

/** The statement that deletes a repository's series left with no point, from tables named after `shadow`. */
const emptied = (db: Db, shadow: string, repositoryId: number) =>
	db
		.prepare(
			`DELETE FROM ${shadow}metric_series WHERE repository_id = ?
		AND NOT EXISTS (SELECT 1 FROM ${shadow}metric_points p WHERE p.series_id = ${shadow}metric_series.id)`,
		)
		.bind(repositoryId);

/** How far back the metrics pages show a series' history, and the series with a point in it. */
export const RECENT = 30 * 24 * 60 * 60 * 1000;

/** The most of a series' latest points a listing draws, however many it gained since `RECENT`. */
const HISTORY = 200;

/** How many entries, each a series or a folder, one page of the metrics listing shows. */
export const PAGE = 50;

/** How many points one page of a series' history shows. */
export const POINTS = 100;

/** The most named test outcomes shown alongside one page of metrics points. */
const TESTS_SHOWN = 50;

/** The most branches the listing offers, since any push, a fork's included, adds one. */
const BRANCHES = 100;

/** A run attempt that uploaded metrics none of which were stored, the latest of its workflow on its branch. */
export interface UnreadRun {
	repository: string;
	branch: string;
	workflow: string;
	url: string;
	at: number;
	error: string;
}

/** A series as the metrics listing shows it, with its latest point and recent history. */
export interface SeriesRow {
	id: number;
	repository: string;
	repositoryId: number;
	branch: string;
	/** Whether its branch was its repository's default branch when it was written. */
	main: boolean;
	benchmark: string;
	measure: string;
	unit: string;
	points: number;
	latest: { value: number; lower: number | null; upper: number | null; commit: string; url: string; at: number };
	/** Its latest `HISTORY` values since `RECENT`, oldest first. */
	history: number[];
	/**
	 * Whether its workflow's latest run on its branch stored nothing, as the run listed apart says; only while that run
	 * was written with the series' `main`, so the listing it sits in names that run.
	 */
	unread: boolean;
}

/**
 * Newest first, over `metric_points p` and its series `s`: a run's head's samples before the base's it measured beside
 * them, then the later artifact and sample.
 */
const NEWEST = `p.at DESC, p.run_id DESC, p.attempt DESC,
	p.commit_sha = (SELECT h.head_sha FROM metric_runs h WHERE h.repository_id = s.repository_id
		AND h.run_id = p.run_id AND h.attempt = p.attempt) DESC,
	p.artifact DESC, p.sample DESC`;

/**
 * Whether point `p` of series `s` is of an attempt whose run was recorded: an entry's points are written ahead of its
 * run, so a replay still running or cut short shows nothing of it until it finishes, and the last finished one stays
 * shown.
 */
const RECORDED = `EXISTS (SELECT 1 FROM metric_runs h WHERE h.repository_id = s.repository_id AND h.run_id = p.run_id
	AND h.attempt = p.attempt)`;

/** Whether series `s` has a recorded point since `?1`. */
const ACTIVE = `EXISTS (SELECT 1 FROM metric_points p WHERE p.series_id = s.id AND p.at >= ?1 AND ${RECORDED})`;

/**
 * Whether run `m`, since `?1`, is its workflow's latest on its branch and went unread. A later run clears it whether
 * or not its branch was the default for either, so a branch that stops being the default can clear what it left.
 */
const UNREAD = `m.error IS NOT NULL AND m.at >= ?1 AND NOT EXISTS (SELECT 1 FROM metric_runs n
	WHERE n.repository_id = m.repository_id AND n.branch = m.branch AND n.workflow_id = m.workflow_id
	AND (n.at, n.run_id, n.attempt) > (m.at, m.run_id, m.attempt))`;

/** The repositories `person` can read, narrowed to `only` when given. */
const readable = (env: Env, person: number, only: number | null = null) =>
	fanout.repositories(env, person, Access.read, only);

const named = (repo: fanout.Repository) => `${repo.owner}/${repo.name}`;

/** Where series `id` of repository `repositoryId` shows its history. */
export const seriesPath = (repositoryId: number, id: number) => `/factory/series/${id}?repository=${repositoryId}`;

/** The series `ids` of `repo`, in `db`, with a point since `RECENT`, each with its latest point and recent history. */
async function rows(db: Db, repo: fanout.Repository, ids: number[], now: number): Promise<SeriesRow[]> {
	if (ids.length === 0) return [];
	const since = now - RECENT;
	const list = JSON.stringify(ids);
	const [series, history] = await db.batch([
		db
			.prepare(
				`SELECT s.id, s.branch, s.main, s.benchmark, s.measure, s.unit,
					(SELECT count(*) FROM metric_points p WHERE p.series_id = s.id AND p.at >= ?1 AND ${RECORDED}) AS points,
					l.value, l.lower, l.upper, l.commit_sha, l.run_id, l.attempt, l.at,
					m.error IS NOT NULL AND m.main = s.main AS unread
				FROM metric_series s
				JOIN metric_points l ON l.rowid = (SELECT p.rowid FROM metric_points p WHERE p.series_id = s.id AND p.at >= ?1
					AND ${RECORDED} ORDER BY ${NEWEST} LIMIT 1)
				JOIN metric_runs w ON w.repository_id = s.repository_id AND w.run_id = l.run_id AND w.attempt = l.attempt
				LEFT JOIN metric_runs m ON m.rowid = (SELECT n.rowid FROM metric_runs n WHERE n.repository_id = s.repository_id
					AND n.branch = s.branch AND n.workflow_id = w.workflow_id ORDER BY n.at DESC, n.run_id DESC, n.attempt DESC
					LIMIT 1)
				WHERE s.id IN (SELECT value FROM json_each(?2)) AND l.at >= ?1`,
			)
			.bind(since, list),
		db
			.prepare(
				`SELECT series_id, value FROM (SELECT p.series_id, p.value, p.at, p.run_id, p.attempt, p.sample,
					row_number() OVER (PARTITION BY p.series_id ORDER BY ${NEWEST}) AS n
					FROM metric_points p JOIN metric_series s ON s.id = p.series_id
					WHERE p.series_id IN (SELECT value FROM json_each(?2)) AND p.at >= ?1 AND ${RECORDED})
				WHERE n <= ?3 ORDER BY series_id, n DESC`,
			)
			.bind(since, list, HISTORY),
	]);
	const values = new Map<number, number[]>();
	for (const row of (history?.results ?? []) as { series_id: number; value: number }[]) {
		const list = values.get(row.series_id) ?? [];
		list.push(row.value);
		values.set(row.series_id, list);
	}
	type Row = Omit<SeriesRow, "repository" | "latest" | "history" | "unread" | "main"> & {
		main: number;
		value: number;
		lower: number | null;
		upper: number | null;
		commit_sha: string;
		run_id: number;
		attempt: number;
		at: number;
		unread: number;
	};
	const repository = named(repo);
	const byId = new Map(
		((series?.results ?? []) as Row[]).map((row): [number, SeriesRow] => [
			row.id,
			{
				id: row.id,
				repository,
				repositoryId: repo.id,
				branch: row.branch,
				main: row.main === 1,
				benchmark: row.benchmark,
				measure: row.measure,
				unit: row.unit,
				points: row.points,
				latest: {
					value: row.value,
					lower: row.lower,
					upper: row.upper,
					commit: row.commit_sha,
					url: runUrl(repository, row.run_id, row.attempt),
					at: row.at,
				},
				history: values.get(row.id) ?? [],
				unread: row.unread === 1,
			},
		]),
	);
	return ids.flatMap((id) => byId.get(id) ?? []);
}

/** One page of the metrics listing: a repository's series in one folder, or those whose names hold some text. */
export interface Browse {
	/** The repository listed, or null to search every one the person can read. */
	repositoryId: number | null;
	/** The branch whose series it lists, or null for the default branch's. */
	branch: string | null;
	/** The folder listed: a benchmark name's leading part through a `/`, or empty for the top. */
	prefix: string;
	/** Text a series' benchmark or measure holds, in any ASCII case, listing every match flat; empty to list the folder. */
	q: string;
	/** Which page, from 0. */
	page: number;
}

/** A folder of series one level down, by its name's next part through its `/`, and how many series it holds. */
export interface Folder {
	folder: string;
	series: number;
}

/** One page of the listing, its folders first, and how many entries its pages hold together. */
export interface Listing {
	folders: Folder[];
	series: SeriesRow[];
	total: number;
}

/**
 * The series `b` lists in one repository's `db` with a point since `RECENT`, as a common table expression `m`, each
 * with the folder it is in, null for one listed itself.
 */
const LISTED = `m AS (SELECT s.id, s.benchmark, s.measure, s.unit,
		CASE WHEN ?4 = '' AND instr(substr(s.benchmark, length(?3) + 1), '/') > 0
			THEN substr(s.benchmark, length(?3) + 1, instr(substr(s.benchmark, length(?3) + 1), '/')) END AS folder
	FROM metric_series s
	WHERE CASE WHEN ?2 IS NULL THEN s.main = 1 ELSE s.main = 0 AND s.branch = ?2 END
		AND substr(s.benchmark, 1, length(?3)) = ?3
		AND (?4 = '' OR instr(lower(s.benchmark || ' ' || s.measure), lower(?4)) > 0)
		AND ${ACTIVE})`;

/**
 * One page of the listing `b` asks for, of series with a point since `RECENT`: the folders of every repository listed
 * first, merged by name, then each repository's series in turn. A folder's series are counted, never read, so a page
 * reads the history of at most `PAGE` series however many its repositories have.
 */
export async function browse(env: Env, person: number, b: Browse, now: number): Promise<Listing> {
	const list = await readable(env, person, b.repositoryId);
	const bind = (db: Db, sql: string, ...rest: unknown[]) =>
		db.prepare(sql).bind(now - RECENT, b.branch, b.prefix, b.q, ...rest);
	const counted = await fanout.each(env, list, async (db) => {
		const [folders, series] = await db.batch([
			bind(
				db,
				`WITH ${LISTED}
				SELECT folder, count(*) AS series FROM m
				WHERE folder IS NOT NULL GROUP BY folder`,
			),
			bind(db, `WITH ${LISTED} SELECT count(*) AS n FROM m WHERE folder IS NULL`),
		]);
		return {
			folders: (folders?.results ?? []) as unknown as Folder[],
			series: ((series?.results[0] ?? { n: 0 }) as { n: number }).n,
		};
	});
	const byName = new Map<string, Folder>();
	for (const { folders } of counted)
		for (const f of folders) {
			const known = byName.get(f.folder);
			byName.set(f.folder, known ? { ...f, series: known.series + f.series } : f);
		}
	const folders = [...byName.values()].sort((a, b) => (a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0));
	const total = folders.length + counted.reduce((n, c) => n + c.series, 0);
	// The page's window over every repository's series in turn, after the folders.
	const from = b.page * PAGE;
	const to = from + PAGE;
	const shown = folders.slice(from, to);
	const wanted: { repo: fanout.Repository; offset: number; limit: number }[] = [];
	let at = folders.length;
	for (const [i, repo] of list.entries()) {
		const n = counted[i]?.series ?? 0;
		const start = Math.max(from, at);
		const end = Math.min(to, at + n);
		if (start < end) wanted.push({ repo, offset: start - at, limit: end - start });
		at += n;
	}
	const pages = await fanout.each(
		env,
		wanted.map((w) => w.repo),
		async (db, repo) => {
			const { offset, limit } = wanted.find((w) => w.repo === repo) as (typeof wanted)[number];
			const { results } = await bind(
				db,
				`WITH ${LISTED} SELECT id FROM m WHERE folder IS NULL ORDER BY benchmark, measure, unit, id
				LIMIT ?5 OFFSET ?6`,
				limit,
				offset,
			).all<{ id: number }>();
			return rows(
				db,
				repo,
				results.map((row) => row.id),
				now,
			);
		},
	);
	return { folders: shown, series: pages.flat(), total };
}

/** A branch of a repository the listing offers: its series with a point since `RECENT`, and its workflows unread. */
export interface Branch {
	/** Null for the default branch's series, which may span a rename. */
	branch: string | null;
	series: number;
	unread: number;
}

/**
 * The branches of a repository the listing offers, the default always and first, then by name each with a series that
 * has a point since `RECENT` or a workflow whose latest run went unread, `BRANCHES` in all at most; and how many.
 */
export async function branches(
	env: Env,
	person: number,
	repositoryId: number,
	now: number,
): Promise<{ branches: Branch[]; total: number }> {
	const parts = await fanout.each(env, await readable(env, person, repositoryId), async (db) => {
		const { results } = await db
			.prepare(
				`WITH b(branch, series, unread) AS (
						SELECT NULL, 0, 0
						UNION ALL SELECT CASE WHEN s.main = 1 THEN NULL ELSE s.branch END, 1, 0
						FROM metric_series s WHERE ${ACTIVE}
						UNION ALL SELECT CASE WHEN m.main = 1 THEN NULL ELSE m.branch END, 0, 1
						FROM metric_runs m WHERE ${UNREAD}
					)
					SELECT branch, sum(series) AS series, sum(unread) AS unread, count(*) OVER () AS total
					FROM b GROUP BY 1 ORDER BY branch IS NOT NULL, branch LIMIT ?2`,
			)
			.bind(now - RECENT, BRANCHES)
			.all<Branch & { total: number }>();
		return {
			branches: results.map(({ branch, series, unread }) => ({ branch, series, unread })),
			total: results[0]?.total ?? 0,
		};
	});
	// A moved repository's history shares its branches, so each is counted once; one both list past what either read
	// counts twice.
	const merged = new Map<string | null, Branch>();
	for (const b of parts.flatMap((part) => part.branches)) {
		const known = merged.get(b.branch);
		merged.set(b.branch, known ? { ...b, series: known.series + b.series, unread: known.unread + b.unread } : b);
	}
	const read = parts.reduce((n, part) => n + part.branches.length, 0);
	return {
		branches: [...merged.values()]
			.sort((a, b) => (a.branch === null ? -1 : b.branch === null ? 1 : a.branch < b.branch ? -1 : 1))
			.slice(0, BRANCHES),
		total: parts.reduce((n, part) => n + part.total, 0) - (read - merged.size),
	};
}

/**
 * The workflows whose latest metrics since `RECENT` went unread, on one repository's branch, null for its default
 * branch, or on the default branch of every repository the person can read.
 */
export async function unread(
	env: Env,
	person: number,
	where: { repositoryId: number | null; branch: string | null },
	now: number,
): Promise<UnreadRun[]> {
	const parts = await fanout.each(env, await readable(env, person, where.repositoryId), async (db, repo) => {
		const { results } = await db
			.prepare(
				`SELECT m.branch, m.workflow, m.run_id, m.attempt, m.at, m.error FROM metric_runs m
				WHERE CASE WHEN ?2 IS NULL THEN m.main = 1 ELSE m.main = 0 AND m.branch = ?2 END AND ${UNREAD}
				ORDER BY m.branch, m.workflow`,
			)
			.bind(now - RECENT, where.branch)
			.all<{ branch: string; workflow: string; run_id: number; attempt: number; at: number; error: string }>();
		const repository = named(repo);
		return results.map((row) => ({
			repository,
			branch: row.branch,
			workflow: row.workflow,
			url: runUrl(repository, row.run_id, row.attempt),
			at: row.at,
			error: row.error,
		}));
	});
	return parts.flat();
}

/** One repository's metrics at a glance since `RECENT`: what it measures and what went unread. */
export interface Glance {
	repositoryId: number;
	repository: string;
	/** Its series with a recent point, on the default branch and on any other. */
	main: number;
	others: number;
	/** Its workflows whose latest metrics went unread, on the default branch and on any other. */
	unread: number;
	unreadOthers: number;
}

/**
 * Each repository the person can read with metrics since `RECENT`, a series or a workflow unread, by name:
 * counts only, so it reads no history.
 */
export async function glance(env: Env, person: number, now: number): Promise<Glance[]> {
	const all = await fanout.each(env, await readable(env, person), async (db, repo) => {
		const [series, unreadRuns] = await db.batch([
			db
				.prepare(
					`SELECT count(*) AS n, coalesce(sum(s.main), 0) AS main, coalesce(sum(1 - s.main), 0) AS others
					FROM metric_series s WHERE ${ACTIVE}`,
				)
				.bind(now - RECENT),
			db
				.prepare(
					`SELECT count(*) AS n, coalesce(sum(m.main), 0) AS main, coalesce(sum(1 - m.main), 0) AS others
					FROM metric_runs m WHERE ${UNREAD}`,
				)
				.bind(now - RECENT),
		]);
		type Counts = { n: number; main: number; others: number };
		const s = series?.results[0] as Counts;
		const u = unreadRuns?.results[0] as Counts;
		if (s.n === 0 && u.n === 0) return [];
		return [
			{
				repositoryId: repo.id,
				repository: named(repo),
				main: s.main,
				others: s.others,
				unread: u.main,
				unreadOthers: u.others,
			},
		];
	});
	// A moved repository's history shows under its name, as one with it.
	const byName = new Map<string, Glance>();
	for (const g of all.flat()) {
		const known = byName.get(g.repository);
		byName.set(
			g.repository,
			known
				? {
						...known,
						main: known.main + g.main,
						others: known.others + g.others,
						unread: known.unread + g.unread,
						unreadOthers: known.unreadOthers + g.unreadOthers,
					}
				: g,
		);
	}
	return [...byName.values()].sort((a, b) => a.repository.localeCompare(b.repository, "en", { sensitivity: "base" }));
}

/** One series and a page of its points, newest first. */
export interface History {
	id: number;
	repositoryId: number;
	repository: string;
	branch: string;
	main: boolean;
	benchmark: string;
	measure: string;
	unit: string;
	/** How many points it holds over every page. */
	total: number;
	testResults: { test: string; passed: boolean; artifact: string; url: string }[];
	testResultsTotal: number;
	points: {
		value: number;
		lower: number | null;
		upper: number | null;
		commit: string;
		url: string;
		at: number;
		sample: number;
		artifact: string;
	}[];
}

/**
 * One series and page `page` of its points, `POINTS` each, from whichever repository the person can read holds it;
 * null when none does.
 */
export async function history(
	env: Env,
	person: number,
	{ id, repositoryId, page }: { id: number; repositoryId: number | null; page: number },
): Promise<History | null> {
	// A series is numbered by its repository's object alone.
	const list = await readable(env, person, repositoryId);
	const found = await fanout.each(env, list, async (db, repo): Promise<History | null> => {
		const [head, points, tests] = await db.batch([
			db
				.prepare(
					`SELECT s.branch, s.main, s.benchmark, s.measure, s.unit,
						(SELECT count(*) FROM metric_points p WHERE p.series_id = s.id AND ${RECORDED}) AS total
					FROM metric_series s WHERE s.id = ?1`,
				)
				.bind(id),
			db
				.prepare(
					`SELECT p.value, p.lower, p.upper, p.commit_sha, p.run_id, p.attempt, p.at, p.sample, p.artifact
					FROM metric_points p JOIN metric_series s ON s.id = p.series_id
					WHERE p.series_id = ?1 AND ${RECORDED} ORDER BY ${NEWEST} LIMIT ?2 OFFSET ?3`,
				)
				.bind(id, POINTS, page * POINTS),
			db
				.prepare(
					`WITH reports AS (
						SELECT DISTINCT run_id, attempt, artifact FROM (
							SELECT p.run_id, p.attempt, p.artifact FROM metric_points p JOIN metric_series s ON s.id = p.series_id
							WHERE p.series_id = ?1 AND ${RECORDED} ORDER BY ${NEWEST} LIMIT ?2 OFFSET ?3
						)
					)
					SELECT t.run_id, t.attempt, t.artifact, t.test, t.passed, count(*) OVER () AS total
					FROM reports r JOIN test_results t USING (run_id, attempt, artifact)
					WHERE t.repository_id = ?4 ORDER BY t.at DESC, t.run_id DESC, t.attempt DESC, t.artifact, t.test LIMIT ?5`,
				)
				.bind(id, POINTS, page * POINTS, repo.id, TESTS_SHOWN),
		]);
		type Head = Omit<
			History,
			"id" | "repositoryId" | "repository" | "main" | "points" | "testResults" | "testResultsTotal"
		> & { main: number };
		const series = head?.results[0] as Head | undefined;
		if (!series) return null;
		const repository = named(repo);
		const outcomes = (tests?.results ?? []) as {
			run_id: number;
			attempt: number;
			artifact: string;
			test: string;
			passed: number;
			total: number;
		}[];
		return {
			...series,
			testResults: outcomes.map((t) => ({
				test: t.test,
				passed: t.passed === 1,
				artifact: t.artifact,
				url: runUrl(repository, t.run_id, t.attempt),
			})),
			testResultsTotal: outcomes[0]?.total ?? 0,
			id,
			repositoryId: repo.id,
			repository,
			main: series.main === 1,
			points: (
				(points?.results ?? []) as {
					value: number;
					lower: number | null;
					upper: number | null;
					commit_sha: string;
					run_id: number;
					attempt: number;
					at: number;
					sample: number;
					artifact: string;
				}[]
			).map((p) => ({
				value: p.value,
				lower: p.lower,
				upper: p.upper,
				commit: p.commit_sha,
				url: runUrl(repository, p.run_id, p.attempt),
				at: p.at,
				sample: p.sample,
				artifact: p.artifact,
			})),
		};
	});
	return found.find((h) => h !== null) ?? null;
}

const runUrl = (repository: string, id: number, attempt: number) =>
	`${GITHUB}/${repository}/actions/runs/${id}/attempts/${attempt}`;
