import { parser } from "./parse";
import { isPackageUnitName, unitNameSegment } from "./unit-name";

// The wire shapes of Kixel Quest's task result cache: `POST /tasks/lookup` asks which units a run's digests have a
// recorded pass for, answering each hit with a URL to download it from, and `POST /tasks/upload` records one pass. A
// pass is keyed by repository, OS, CPU, task, crate, and the digest `quest test` computes over everything the task reads.

/** The operating systems the cache keys a pass by, as Nix's systems name them. */
export const TASK_OSES = ["linux", "darwin"] as const;
export type TaskOs = (typeof TASK_OSES)[number];

/** The CPUs the cache keys a pass by, as Nix's systems name them. */
export const TASK_ARCHES = ["x86_64", "aarch64"] as const;
export type TaskArch = (typeof TASK_ARCHES)[number];

/** The reports a pass may carry, by the name `quest test --report` gives each copy. */
export const TASK_REPORTS = ["junit.xml", "metrics.json"] as const;

/** The most units one lookup names; a run with more sends several. */
export const TASK_LOOKUP_LIMIT = 256;

/** Enough for a batch of TASK_LOOKUP_LIMIT units with maximum-length names. */
export const TASK_LOOKUP_BODY_LIMIT = 256 * 1024;

/** The visibility server's receiver for completed remote cache lookups. */
export const TASK_CACHE_EVENTS_PATH = "/ingest/task-cache";

/** Enough for an event with TASK_LOOKUP_LIMIT units and maximum-length names. */
export const TASK_CACHE_EVENTS_LIMIT = 64 * 1024;

/** The largest upload body, in bytes: a pass and its reports in base64. A producer skips uploading a larger pass. */
export const TASK_UPLOAD_LIMIT = 16 * 1024 * 1024;

/** A repository's visibility, which says which bucket holds its passes. */
export const TASK_VISIBILITIES = ["public", "private"] as const;
export type TaskVisibility = (typeof TASK_VISIBILITIES)[number];

/**
 * The longest task or crate name the cache keys a pass by. A producer treats a longer one as uncacheable remotely;
 * a pass on disk keeps any name `quest.toml` allows.
 */
const NAME_LIMIT = 200;

/** A task name, as `quest.toml` allows one. */
const TASK = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
/** `quest test`'s digest: a hex SHA-256. */
export const DIGEST = /^[0-9a-f]{64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Where the run that measured a pass's resources ran, as the host holding the pass sees it. */
export const TASK_PROVENANCES = ["local", "remote"] as const;
export type TaskProvenance = (typeof TASK_PROVENANCES)[number];

/**
 * What the run that recorded a pass used, from a producer that opted in to host metrics: the baseline a later hit
 * saves. A reading the producer's gate could not take is null.
 */
export interface TaskResources {
	provenance: TaskProvenance;
	cpuMs: number | null;
	peakMemBytes: number | null;
	ioReadBytes: number | null;
	ioWriteBytes: number | null;
}

/** A recorded pass: what `quest test` replays on a hit. */
export interface TaskResult {
	task: string;
	/** The Cargo crate or npm package of a task's run, else null. */
	crate: string | null;
	/** How long the run that recorded it took. */
	seconds: number;
	/** The reports it wrote, in base64 so any encoding replays as it was. */
	reports: { name: string; base64: string }[];
	/** What the recording run used, present only when its producer opted in to host metrics. */
	resources?: TaskResources;
}

/** One unit of a run a lookup asks about. */
export interface TaskUnit {
	task: string;
	crate: string | null;
	digest: string;
}

/** Where a run's passes are kept: its repository, as lowercase `owner/repo`, and the system it ran on. */
export interface TaskScope {
	repository: string;
	os: TaskOs;
	arch: TaskArch;
}

/** `POST /tasks/lookup`'s body. */
export interface TaskLookup extends TaskScope {
	/** Required by the queue runner and for a static token's private read. OIDC supplies its signed visibility. */
	visibility?: TaskVisibility;
	units: TaskUnit[];
}

/**
 * A lookup's hit: how long the run that recorded the pass took, and a presigned URL, good for a few minutes, that
 * `GET`s the pass itself from storage. A pass the URL answers that {@link parseTaskPass} refuses is a miss.
 */
export interface TaskHit {
	seconds: number;
	url: string;
}

/** `POST /tasks/lookup`'s answer: each unit's hit, in the order asked, or null for a miss. */
export interface TaskLookupAnswer {
	results: (TaskHit | null)[];
}

/** One completed lookup, with each unit's producer wall seconds on a hit and null on a miss. */
export interface TaskCacheEvent {
	repository: string;
	authenticated: boolean;
	units: { task: string; seconds: number | null }[];
}

/**
 * `POST /tasks/upload`'s body: one pass of a unit, with the repository's visibility as the recording run saw it.
 */
export interface TaskUpload extends TaskScope {
	visibility: TaskVisibility;
	digest: string;
	result: TaskResult;
}

const wire = parser("task cache request");

function repositoryOf(value: unknown): string {
	const { fail, repository } = wire;
	const name = repository(value, "repository");
	const [owner = "", repo = ""] = name.split("/");
	if (
		owner.length > 39 ||
		!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(owner) ||
		repo === "." ||
		repo === ".." ||
		repo.length > 100
	) {
		fail("repository is not a GitHub owner/repo");
	}
	return name;
}

function scope(value: Record<string, unknown>): TaskScope {
	return {
		repository: repositoryOf(value.repository),
		os: wire.oneOf(value.os, TASK_OSES, "os"),
		arch: wire.oneOf(value.arch, TASK_ARCHES, "arch"),
	};
}

const fitsTask = (value: unknown): value is string =>
	typeof value === "string" && value.length <= NAME_LIMIT && TASK.test(value);

const fitsCrate = (value: unknown): value is string | null =>
	value === null || (typeof value === "string" && value.length <= NAME_LIMIT && isPackageUnitName(value));

/** Whether a unit's task and crate names fit the remote cache's storage key. */
export function taskNamesFit({ task, crate }: Pick<TaskUnit, "task" | "crate">): boolean {
	return fitsTask(task) && fitsCrate(crate);
}

/** A name that is short and matches the pattern for its part of a storage key. */
const named = (value: unknown, pattern: RegExp, field: string): string =>
	typeof value === "string" && value.length <= NAME_LIMIT && pattern.test(value) ? value : wire.fail(field);

function crateOf(value: unknown, field: string): string | null {
	return fitsCrate(value) ? value : wire.fail(field);
}

function lookupUnits<T>(value: unknown, parse: (unit: Record<string, unknown>) => T): T[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > TASK_LOOKUP_LIMIT)
		return wire.fail(`units is not a list of 1 to ${TASK_LOOKUP_LIMIT} units`);
	return (value as unknown[]).map((unit) => {
		if (!wire.isObject(unit)) return wire.fail("a unit is not an object");
		return parse(unit);
	});
}

/** A cache Worker's lookup event, or an error naming its malformed field. */
export function parseTaskCacheEvent(value: unknown): TaskCacheEvent {
	const { fail, isObject, exact, count } = wire;
	if (!isObject(value)) return fail("not an object");
	exact(value, ["repository", "authenticated", "units"], "the lookup event");
	if (typeof value.authenticated !== "boolean") return fail("authenticated is not a boolean");
	return {
		repository: repositoryOf(value.repository),
		authenticated: value.authenticated,
		units: lookupUnits(value.units, (unit) => {
			exact(unit, ["task", "seconds"], "a unit");
			return {
				task: named(unit.task, TASK, "a unit's task"),
				seconds: unit.seconds === null ? null : count(unit.seconds, "a unit's seconds is not a duration"),
			};
		}),
	};
}

/** A lookup body, or an error naming the field it malforms. */
export function parseTaskLookup(value: unknown): TaskLookup {
	const { fail, isObject, exact } = wire;
	if (!isObject(value)) return fail("not an object");
	exact(value, ["repository", "os", "arch", "units", "visibility"], "the lookup");
	const units = lookupUnits(value.units, (unit): TaskUnit => {
		exact(unit, ["task", "crate", "digest"], "a unit");
		return {
			task: named(unit.task, TASK, "a unit's task"),
			crate: crateOf(unit.crate, "a unit's crate"),
			digest: named(unit.digest, DIGEST, "a unit's digest"),
		};
	});
	return {
		...scope(value),
		units,
		...(value.visibility === undefined
			? {}
			: { visibility: wire.oneOf(value.visibility, TASK_VISIBILITIES, "visibility") }),
	};
}

/** A recorded pass, or an error naming the field it malforms. Its names are checked as keys only on the wire. */
export function parseTaskResult(value: unknown): TaskResult {
	const { fail, isObject, exact } = wire;
	if (!isObject(value)) return fail("result is not an object");
	exact(value, ["task", "crate", "seconds", "reports", "resources"], "the result");
	const seconds = wire.count(value.seconds, "the result's seconds is not a duration");
	if (!Array.isArray(value.reports)) return fail("the result's reports is not a list");
	const reports = value.reports.map((report) => {
		if (!isObject(report)) return fail("a report is not an object");
		exact(report, ["name", "base64"], "a report");
		const name = wire.oneOf(report.name, TASK_REPORTS, "a report's name");
		if (typeof report.base64 !== "string" || !BASE64.test(report.base64)) fail("a report's base64");
		return { name, base64: report.base64 as string };
	});
	if (new Set(reports.map((report) => report.name)).size !== reports.length) fail("a report is named twice");
	return {
		task: wire.text(value.task, "the result's task"),
		crate: wire.maybe(value.crate, "the result's crate"),
		seconds,
		reports,
		...(value.resources === undefined ? {} : { resources: parseResources(value.resources) }),
	};
}

function parseResources(value: unknown): TaskResources {
	const { fail, isObject, exact, count, oneOf } = wire;
	if (!isObject(value)) return fail("the result's resources is not an object");
	const fields = ["cpuMs", "peakMemBytes", "ioReadBytes", "ioWriteBytes"] as const;
	exact(value, ["provenance", ...fields], "the result's resources");
	const reading = (field: (typeof fields)[number]) =>
		value[field] === null ? null : count(value[field], `the result's resources ${field}`);
	return {
		provenance: oneOf(value.provenance, TASK_PROVENANCES, "the result's resources provenance"),
		cpuMs: reading("cpuMs"),
		peakMemBytes: reading("peakMemBytes"),
		ioReadBytes: reading("ioReadBytes"),
		ioWriteBytes: reading("ioWriteBytes"),
	};
}

/** An upload body, or an error naming the field it malforms. */
export function parseTaskUpload(value: unknown): TaskUpload {
	const { fail, isObject, exact } = wire;
	if (!isObject(value)) return fail("not an object");
	exact(value, ["repository", "os", "arch", "visibility", "digest", "result"], "the upload");
	const result = parseTaskResult(value.result);
	named(result.task, TASK, "the result's task");
	crateOf(result.crate, "the result's crate");
	return {
		...scope(value),
		visibility: wire.oneOf(value.visibility, TASK_VISIBILITIES, "visibility"),
		digest: named(value.digest, DIGEST, "digest"),
		result,
	};
}

/** A lookup's answer for `units`, or an error naming what it malforms. Which hit URLs get fetched is the caller's call. */
export function parseTaskLookupAnswer(value: unknown, units: readonly TaskUnit[]): TaskLookupAnswer {
	const { fail, isObject, exact } = wire;
	if (!isObject(value)) return fail("the answer is not an object");
	exact(value, ["results"], "the answer");
	if (!Array.isArray(value.results) || value.results.length !== units.length)
		fail("results does not answer each unit");
	const results = (value.results as unknown[]).map((hit, index): TaskHit | null => {
		if (hit === null) return null;
		if (!isObject(hit)) return fail(`results[${index}] is not an object`);
		exact(hit, ["seconds", "url"], `results[${index}]`);
		if (typeof hit.url !== "string" || !/^https?:\/\//.test(hit.url)) fail(`results[${index}]'s url`);
		return { seconds: wire.count(hit.seconds, `results[${index}]'s seconds`), url: hit.url as string };
	});
	return { results };
}

/** The pass a hit's URL answered for `unit`, or an error naming what it malforms, including a pass for another unit. */
export function parseTaskPass(value: unknown, unit: TaskUnit): TaskResult {
	const result = parseTaskResult(value);
	if (result.task !== unit.task || result.crate !== unit.crate) wire.fail("the pass is another unit's");
	return result;
}

/** The storage origin Kixel Quest's task cache keeps passes at, whose presigned URLs a hit names. */
export const TASK_STORAGE = "https://s3.us-east-005.backblazeb2.com";

/** The path one unit's pass lives at in `visibility`'s bucket, below {@link TASK_STORAGE}. */
export function taskObjectPath(visibility: TaskVisibility, scope: TaskScope, unit: TaskUnit): string {
	// Keep the key's percent escapes literal when S3 decodes the request URL.
	const segment = encodeURIComponent(unitNameSegment(unit.crate ?? "-"));
	return `/tasks-${visibility}/${scope.repository}/${scope.os}/${scope.arch}/${unit.task}/${segment}/${unit.digest}.json`;
}

/** The protected branches whose reviewed runs may record passes. */
const TRUSTED_BRANCHES = new Set(["refs/heads/main", "refs/heads/nightly", "refs/heads/stable"]);
/** Their merge queue candidates, which hold only reviewed picks and run only on push. */
const TRUSTED_CANDIDATES = new Set([
	"refs/heads/quest-queue/main/candidate",
	"refs/heads/quest-queue/nightly/candidate",
	"refs/heads/quest-queue/stable/candidate",
]);

/**
 * Whether an Actions run may record passes or read private ones: a protected push or schedule on main, nightly, or
 * stable, or a protected push to one's `quest-queue/<branch>/candidate`.
 */
export function taskCacheTrusted(run: { ref: string; protected: boolean; event: string }): boolean {
	if (!run.protected) return false;
	if (run.event === "push") return TRUSTED_BRANCHES.has(run.ref) || TRUSTED_CANDIDATES.has(run.ref);
	return run.event === "schedule" && TRUSTED_BRANCHES.has(run.ref);
}
