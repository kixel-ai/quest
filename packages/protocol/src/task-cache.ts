import { type Infer, parse, s } from "./schema";
import { isPackageUnitName, unitNameSegment } from "./unit-name";

// The wire shapes of Kixel Quest's task result cache: `POST /tasks/lookup` asks which units a run's digests have a
// recorded pass for, answering each hit with a URL to download it from, and `POST /tasks/upload` records one pass. A
// pass is keyed by repository, OS, CPU, task, crate, and the digest `quest test` computes over everything the task reads.

/** The operating systems the cache keys a pass by, as Nix's systems name the ones it runs on. */
const TASK_OSES = ["linux", "darwin", "windows"] as const;

/** The CPUs the cache keys a pass by, as Nix's systems name them. */
const TASK_ARCHES = ["x86_64", "aarch64"] as const;

/** The reports a pass may carry, by the name `quest test --report` gives each copy. */
const TASK_REPORTS = ["junit.xml", "metrics.json"] as const;

/** The most units one lookup names; a run with more sends several. */
export const TASK_LOOKUP_LIMIT = 256;

/** The most units one lookup without a credential names, since each costs a storage request anyone can cause. */
export const TASK_ANONYMOUS_LOOKUP_LIMIT = 64;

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

/** A name that fits the storage key of a pass. */
const taskName = s.string({ max: NAME_LIMIT, pattern: TASK, expected: "a task name" });
const crateName = s.nullable(
	s.refine(s.string({ max: NAME_LIMIT }), (name, at) => {
		if (!isPackageUnitName(name)) at.fail("is not a package name");
	}),
);
const digest = s.string({ pattern: DIGEST, expected: "a hex SHA-256" });

const reading = s.nullable(s.count);
const resources = s.object({
	provenance: s.enum(TASK_PROVENANCES),
	cpuMs: reading,
	peakMemBytes: reading,
	ioReadBytes: reading,
	ioWriteBytes: reading,
});

const result = s.object({
	task: s.text,
	/** The Cargo crate or npm package of a task's run, else null. */
	crate: s.nullable(s.text),
	/** How long the run that recorded it took. */
	seconds: s.count,
	/** The reports it wrote, in base64 so any encoding replays as it was. */
	reports: s.array(
		s.object({ name: s.enum(TASK_REPORTS), base64: s.string({ pattern: BASE64, expected: "base64" }) }),
		{ unique: (report) => report.name },
	),
	/** What the recording run used, present only when its producer opted in to host metrics. */
	resources: s.optional(resources),
});

/** A recorded pass: what `quest test` replays on a hit. */
export type TaskResult = Infer<typeof result>;

const unit = s.object({ task: taskName, crate: crateName, digest });

/** One unit of a run a lookup asks about. */
export type TaskUnit = Infer<typeof unit>;

const repository = s.refine(s.repository, (name, at) => {
	const [owner = "", repo = ""] = name.split("/");
	if (
		owner.length > 39 ||
		!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(owner) ||
		repo === "." ||
		repo === ".." ||
		repo.length > 100
	)
		at.fail("is not a GitHub owner/repo");
});

const scope = s.object({ repository, os: s.enum(TASK_OSES), arch: s.enum(TASK_ARCHES) });

/** Where a run's passes are kept: its repository, as lowercase `owner/repo`, and the system it ran on. */
export type TaskScope = Infer<typeof scope>;

const lookup = s.object({
	...scope.shape,
	/** Required by the queue runner and for a static token's private read. OIDC supplies its signed visibility. */
	visibility: s.optional(s.enum(TASK_VISIBILITIES)),
	units: s.array(unit, { min: 1, max: TASK_LOOKUP_LIMIT }),
});

/** `POST /tasks/lookup`'s body. */
export type TaskLookup = Infer<typeof lookup>;

const hit = s.object({
	seconds: s.count,
	url: s.string({ pattern: /^(?:https?:\/\/|\/tasks\/pass\/[^/?#])/, expected: "an HTTP(S) URL or /tasks/pass/ path" }),
});

/**
 * A lookup's hit: how long the run that recorded the pass took and where to download it. Kixel Quest returns a
 * short-lived presigned URL. Self-hosted servers may also return a root-relative `/tasks/pass/...` path resolved
 * below the configured server base URL. A pass that {@link parseTaskPass} refuses is a miss.
 */
export type TaskHit = Infer<typeof hit>;

const answer = s.object({ results: s.array(s.nullable(hit)) });

/** `POST /tasks/lookup`'s answer: each unit's hit, in the order asked, or null for a miss. */
type TaskLookupAnswer = Infer<typeof answer>;

const cacheEvent = s.object({
	repository,
	authenticated: s.boolean,
	units: s.array(s.object({ task: taskName, seconds: s.nullable(s.count) }), { min: 1, max: TASK_LOOKUP_LIMIT }),
});

/** One completed lookup, with each unit's producer wall seconds on a hit and null on a miss. */
export type TaskCacheEvent = Infer<typeof cacheEvent>;

const upload = s.object({
	...scope.shape,
	visibility: s.enum(TASK_VISIBILITIES),
	digest,
	// Its names are checked as keys only on the wire: a pass on disk keeps any name `quest.toml` allows.
	result: s.object({ ...result.shape, task: taskName, crate: crateName }),
});

/**
 * `POST /tasks/upload`'s body: one pass of a unit, with the repository's visibility as the recording run saw it.
 */
export type TaskUpload = Infer<typeof upload>;

const LABEL = "task cache request";

/** Whether a unit's task and crate names fit the remote cache's storage key. */
export function taskNamesFit({ task, crate }: Pick<TaskUnit, "task" | "crate">): boolean {
	const fits = (name: string) => name.length <= NAME_LIMIT;
	return fits(task) && TASK.test(task) && (crate === null || (fits(crate) && isPackageUnitName(crate)));
}

/** A cache Worker's lookup event, or an error naming its malformed field. */
export const parseTaskCacheEvent = (value: unknown): TaskCacheEvent => parse(cacheEvent, value, LABEL);

/** A lookup body, or an error naming the field it malforms. */
export const parseTaskLookup = (value: unknown): TaskLookup => parse(lookup, value, LABEL);

/** A recorded pass, or an error naming the field it malforms. */
export const parseTaskResult = (value: unknown): TaskResult => parse(result, value, LABEL);

/** An upload body, or an error naming the field it malforms. */
export const parseTaskUpload = (value: unknown): TaskUpload => parse(upload, value, LABEL);

/** A lookup's answer for `units`, or an error naming what it malforms. Which hit URLs get fetched is the caller's call. */
export function parseTaskLookupAnswer(value: unknown, units: readonly TaskUnit[]): TaskLookupAnswer {
	const answers = s.refine(answer, ({ results }, at) => {
		if (results.length !== units.length) at.fail("does not answer each unit", "results");
	});
	return parse(answers, value, LABEL);
}

/** The pass a hit's URL answered for `unit`, or an error naming what it malforms, including a pass for another unit. */
export function parseTaskPass(value: unknown, { task, crate }: TaskUnit): TaskResult {
	const own = s.refine(result, (pass, at) => {
		if (pass.task !== task || pass.crate !== crate) at.fail("is another unit's pass");
	});
	return parse(own, value, LABEL);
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
