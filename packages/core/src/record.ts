import { ARMS, PASSED_REASONS } from "@kixel-ai/quest-protocol/constants";
import { type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";

export { ARMS, type Arm, PASSED_REASONS, type PassedReason } from "@kixel-ai/quest-protocol/constants";

import { breakage, breakageKey } from "./breakage";
import { isCommandName } from "./command";

// The record of one agent session that `quest` sends to Kixel Code, which stores exactly this shape.
// One session is one record: a resend under the same harness and session ID replaces it. A
// host's one sender uploads a session's copies in order, so the latest upload is the newest copy.

/** What a session did for its PRs. */
export const ROLES = [
	"planning",
	"implementing",
	"iterating",
	"reviewing",
	// Only an older quest sends this, from its risk classifier.
	"classifying",
	"advising",
	"auditing",
	"merging",
	"coordinating",
	"breaking",
	// An ad-hoc session outside any quest workflow: total spend counts it, writer-spend and writer-cohort views do not.
	"interactive",
] as const;
export type Role = (typeof ROLES)[number];

/**
 * How a historical `quest break` session ended: it ran a failing reproducer against the PR head, found none, or could
 * not run one (its model or toolchain failed), which counts as neither.
 */
export const BREAKER_VERDICTS = ["reproduced", "clean", "outage"] as const;
export type BreakerVerdict = (typeof BREAKER_VERDICTS)[number];

/**
 * What a session waited on, timed by the tool that waited: queued in `quest gate`, running a gated command, waiting
 * in `quest wait` for PR activity, which `until` names, or for the merge queue to merge or drop the PR, and waiting
 * on a person's answer to a blocking question.
 */
export const WAIT_KINDS = ["gate-queue", "gate-run", "pull", "merge-queue", "person"] as const;
type WaitKind = (typeof WAIT_KINDS)[number];

const interval = s.object({ start: s.stored, end: s.stored });

/** A measured interval, with ISO 8601 UTC endpoints. */
type SessionInterval = Infer<typeof interval>;

const sessionWait = s.object({
	kind: s.enum(WAIT_KINDS),
	...interval.shape,
	/** For a `pull` or `merge-queue` wait, the first activity `quest wait` printed, as `checks:passed`; null on timeout. */
	until: s.nullable(s.text),
});

/** One timed wait. */
export type SessionWait = Infer<typeof sessionWait>;

/** Program names as `isCommandName` checks, so no record carries a command's arguments. */
const command = s.refine(s.text, (value, at) => {
	if (!isCommandName(value)) at.fail("is not program names alone");
});

const gatedRun = s.object({
	/** The programs it ran, as `isCommandName` checks: no arguments. */
	command,
	/** When it asked to be admitted. */
	start: s.instant,
	/** When it was admitted; null for a run that ended while queued. */
	admitted: s.nullable(s.instant),
	end: s.instant,
	/** The CPU milliseconds its command used; null where the gate ran it outside a systemd scope. */
	cpu: s.nullable(s.count),
});

/** One outermost `quest gate` run, its instants ISO 8601 UTC. */
export type GatedRun = Infer<typeof gatedRun>;

const shellCall = s.object({
	/** The programs it ran, as `isCommandName` checks: no arguments. */
	command,
	start: s.stored,
	/** When it returned, or for one the harness ran in the background, when it was first seen finished. */
	end: s.stored,
	/** The tool's reported exit status, only sent with host metrics consent. */
	exit: s.optional(s.nullable(s.integer())),
});

const shellGroup = s.object({
	/** The session's calls in it, oldest first. */
	calls: s.array(s.refine(shellCall, s.ordered), { min: 1 }),
	/** Null where the cgroup held more than the session, as a terminal's may, or none counts it, as on macOS. */
	cpu: s.nullable(s.count),
	/** Whether calls of other sessions in its cgroup ran in it too, sharing its CPU. */
	shared: s.boolean,
	/** A hash of the cgroup path and group start, absent before groups had an identity. */
	groupId: s.optional(s.sha256),
});

/** A token-max unpriced-reason code's format: stable snake_case. */
export const UNPRICED_CODE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;

/** A token-max catalog revision's format: sixteen lowercase hex digits. */
export const CATALOG_REVISION = /^[0-9a-f]{16}$/;

const modelSpend = s.object({
	model: s.nullable(s.text),
	effort: s.nullable(s.text),
	input: s.whole,
	cacheWrite: s.whole,
	cacheRead: s.whole,
	output: s.whole,
	cost: s.count,
	/** False when the cost is a lower bound: a request went unpriced or a transcript line was unreadable. */
	complete: s.boolean,
	/** Distinct token-max pricing gaps in first-seen order. New catalogs may introduce new codes. */
	unpricedCodes: s.optional(
		s.array(s.string({ pattern: UNPRICED_CODE, expected: "a snake_case code" }), { unique: (code) => code }),
	),
});

const routedModel = s.object({ harness: s.text, model: s.text, effort: s.text });

/** One harness running one model at one effort, as `quest`'s ranked lists name an entry. */
type RoutedModel = Infer<typeof routedModel>;

const entryKey = (e: RoutedModel) => `${e.harness}\0${e.model}\0${e.effort}`;

const experimentId = s.refine(s.text, (id, at) => {
	if (id === "prototype" || id in Object.prototype) at.fail("is not an experiment ID");
});

const routingFields = s.object({
	/** A writer's quest size, or the review level whose ladder seated a reviewer. */
	size: s.size,
	picked: routedModel,
	/** Null when the session runs no arm. */
	arm: s.nullable(s.enum(ARMS)),
	/**
	 * The A/B cohort its arm belongs to, as `m-writer-effort`; null exactly when `arm` is, except in a record Kixel Quest
	 * kept before cohorts were sent, which may hold an arm without one.
	 */
	cohort: s.nullable(s.text),
	/** Concurrent assignments keyed by experiment ID, including IDs unknown to this server. */
	experiments: s.optional(s.record(experimentId, s.text)),
	passed: s.array(s.object({ ...routedModel.shape, reason: s.enum(PASSED_REASONS) }), { unique: entryKey }),
	/**
	 * Legacy pre-start `quest advise --quest` A/B draw sent by pre-2026-12-15 builds: true advised, false control.
	 * Retained in ingest validation for mixed-version compatibility; omitted by current CLIs.
	 */
	planAdvice: s.optional(s.boolean),
});

/**
 * What `quest` routed a session for: the size whose list ranked its entry, for the record's role, the entry it ran, its
 * writer A/B arm and that A/B's cohort, and each entry ranked above it that it passed over, in rank order, with why.
 */
export type Routing = Infer<typeof routingFields>;

const routing = s.refine(routingFields, ({ arm, cohort, picked, passed }, at) => {
	if ((arm === null) !== (cohort === null)) at.fail("holds an arm or a cohort alone");
	const ran = passed.findIndex((each) => entryKey(each) === entryKey(picked));
	if (ran >= 0) at.fail("is the entry it ran", "passed", ran);
});

const gated = s.refine(gatedRun, ({ start, admitted, end, cpu }, at) => {
	const began = Date.parse(admitted ?? start);
	if (began < Date.parse(start) || Date.parse(end) < began) at.fail("has instants out of order");
	if (admitted === null && cpu !== null) at.fail("used CPU though it never started");
});

const reachedBranch = s.refine(
	s.object({
		name: s.text,
		/** When the session first and last saw it checked out. */
		first: s.stored,
		last: s.stored,
		/** The repository its checkout pushes to, whose PRs alone it can head. A checkout of several names it once for each. */
		headRepository: s.repository,
		/** The PR the session recorded taking on it, which it then heads alone, else null. */
		pull: s.nullable(s.pull),
	}),
	({ first, last }, at) => {
		if (Date.parse(last) < Date.parse(first)) at.fail("was last seen before it was first");
	},
);

const recordFields = s.object({
	/** `claude`, `codex`, or `agy`, the CLI that ran the session. */
	harness: s.text,
	/**
	 * The harness's own session ID; a Claude sub-agent's is its agent ID. Null when its transcript names none.
	 * Uploads require an ID since the store replaces a record by its ID.
	 */
	session: s.nullable(s.text),
	/** The session that spawned it, or null. */
	parent: s.nullable(s.text),
	/** Claude transcript ID shared across resumes, null or absent when unknown. Forks can share it too. */
	resumeLineage: s.optional(s.nullable(s.text)),
	/** The base repository as lowercase `owner/repo`. */
	repository: s.repository,
	/** Its PR's head branch, else the branch it last named, so a session before its PR opens joins it later. */
	branch: s.nullable(s.text),
	/** The quest file its branch claims, as `quest/m0/foo.md`. */
	quest: s.nullable(s.string({ pattern: /^quest\/.+\.md$/, expected: "a quest path" })),
	/**
	 * The PRs it worked on: its own, else its parent's, else, for a coordinator, every PR its sub-agents worked on.
	 * Its cost counts equally toward each, so a PR's cost is the sum of each record's cost over its PR count.
	 */
	pulls: s.array(s.pull, { unique: (number) => number }),
	/**
	 * The branches it reached, which the server matches to PRs when `pulls` names none; absent from a sender that matched
	 * them itself, whose `branch` stands in for them.
	 */
	reachedBranches: s.optional(s.array(reachedBranch)),
	role: s.enum(ROLES),
	/** Whether a review or `quest records route --role` set `role`. False lets the server infer it; absent reads as true. */
	roleExplicit: s.optional(s.boolean),
	models: s.array(modelSpend),
	/** Digest of the token-max catalog and pricing rules used for this session. */
	catalogRevision: s.optional(s.string({ pattern: CATALOG_REVISION, expected: "a catalog revision" })),
	cost: s.count,
	complete: s.boolean,
	/** Its first and last request, ISO 8601 UTC. */
	start: s.stored,
	end: s.stored,
	/** Its timed waits, oldest first; null when they could not be read, as for a session on another host. */
	waits: s.nullable(
		s.array(
			s.refine(sessionWait, (wait, at) => {
				s.ordered(wait, at);
				if (wait.until !== null && wait.kind !== "pull" && wait.kind !== "merge-queue")
					at.fail(`is set on a ${wait.kind} wait`, "until");
			}),
		),
	),
	/** Completed turn intervals, absent when no complete boundary pair was recorded. */
	turns: s.optional(s.array(s.refine(interval, s.ordered))),
	/** Idle Codex write_stdin responses and their input tokens, including cache reads once. */
	emptyPolls: s.optional(
		s.refine(s.object({ turns: s.whole, tokens: s.whole }), ({ turns, tokens }, at) => {
			if (!turns && tokens) at.fail("holds tokens without polls");
		}),
	),
	/** Its outermost `quest gate` runs, oldest first; null for a session on another host. */
	gated: s.nullable(s.array(gated)),
	/**
	 * Its shell calls, grouped where they overlapped, from the groups that started since the window's start, oldest
	 * first; null for a session on another host.
	 */
	shell: s.nullable(s.array(shellGroup)),
	/** Always null: no sender classifies its time any longer. */
	split: s.literal(null),
	/** What `quest` routed it for; null for a session `quest` did not route, as one a person opened. */
	routing: s.nullable(routing),
	/**
	 * The version of the `quest` whose rules it ran under, as its stop hook queued it, else `unknown`. The parser
	 * reads one without it, from a sender older than the field, as `unknown`; the legacy Worker is sent none.
	 */
	rulesVersion: s.default(s.text, "unknown"),
	/** A `breaking` session's outcome; null or absent for any other role, or one that ended before it had one. */
	breakerVerdict: s.optional(s.nullable(s.enum(BREAKER_VERDICTS))),
});

/** One agent session, as `quest` sends it. */
export type SessionRecord = Infer<typeof recordFields>;

const record = s.refine(recordFields, (session, at) => {
	s.ordered(session, at);
	for (const kind of ["input", "cacheWrite", "cacheRead", "output"] as const)
		if (!Number.isSafeInteger(session.models.reduce((sum, model) => sum + model[kind], 0)))
			at.fail(`holds more ${kind} tokens than can be stored`, "models");
	if ((session.breakerVerdict ?? null) !== null && session.role !== "breaking")
		at.fail(`is set on role ${session.role}`, "breakerVerdict");
});

const LABEL = "session record";

/**
 * `value` as a record, failing on any missing, extra, or ill-typed field, so a store never keeps one in part; older
 * senders omit optional fields and rulesVersion. Only a `breaking` session carries a verdict.
 */
export const parseRecord = (value: unknown): SessionRecord => parse(record, value, LABEL);

/**
 * A routing decision, failing on an entry passed over twice, the one it ran among those it passed over, or an arm
 * without its cohort or a cohort without an arm.
 */
export const parseRouting = (value: unknown): Routing => parse(routing, value, "routing");

/**
 * A session's measured time and CPU in milliseconds. Null means no measurement. Time between its turns that no wait
 * covers is idle, as while nobody prompts it; time before its first turn or after its last is unknown, as is its turns'
 * own when its waits could not be read, since they may hold some.
 */
export function sessionTiming(record: Pick<SessionRecord, "start" | "end" | "turns" | "waits" | "gated" | "shell">) {
	const waits = record.waits ?? [];
	const turns = record.turns ?? [];
	const intervals = [...turns, ...waits];
	const start = intervals.reduce((at, i) => Math.min(at, Date.parse(i.start)), Date.parse(record.start));
	const end = intervals.reduce((at, i) => Math.max(at, Date.parse(i.end)), Date.parse(record.end));
	const covered = unionDuration(intervals);
	const starts = turns.map((turn) => turn.start).sort();
	const ends = turns.map((turn) => turn.end).sort();
	const idle = turns.length ? unionDuration([...intervals, { start: starts[0]!, end: ends.at(-1)! }]) - covered : null;
	const waiting = unionDuration(waits);
	const samples = [
		...(record.gated ?? []).map((run) => run.cpu),
		...(record.shell ?? []).filter((group) => !group.shared).map((group) => group.cpu),
	].filter((cpu) => cpu !== null);
	const byKind = Object.fromEntries(
		WAIT_KINDS.flatMap((kind) => {
			const matching = waits.filter((wait) => wait.kind === kind);
			return matching.length ? [[kind, unionDuration(matching)]] : [];
		}),
	) as Partial<Record<WaitKind, number>>;
	const measured = record.waits !== null;
	return {
		active: turns.length && measured ? covered - waiting : null,
		waiting: record.waits === null ? null : waiting,
		idle,
		unknown: end - start - (measured ? covered : 0) - (idle ?? 0),
		cpu: samples.length ? samples.reduce((sum, ms) => sum + ms, 0) : null,
		byKind,
	};
}

/** Duration of a union, including when intervals overlap, are nested, or touch. */
function unionDuration(intervals: SessionInterval[]): number {
	const sorted = intervals.map(({ start, end }) => [Date.parse(start), Date.parse(end)] as const);
	sorted.sort(([a], [b]) => a - b);
	let total = 0;
	let end = -Infinity;
	for (const [start, until] of sorted) {
		total += Math.max(0, until - Math.max(start, end));
		end = Math.max(end, until);
	}
	return total;
}

const workerUpload = s.object({
	records: s.array(
		s.refine(record, ({ session }, at) => {
			if (session === null) at.fail("names no session");
		}),
		{ unique: (each) => `${each.harness}\0${each.session}` },
	),
	breakages: s.array(breakage, { unique: breakageKey }),
});

/** An upload as the legacy Worker takes it, which predates repository IDs. */
type WorkerUpload = Infer<typeof workerUpload>;

const uploadFields = s.object({ repositoryId: s.ordinal, ...workerUpload.shape });

/**
 * The body of a record upload: sessions' records, and the breakages the uploading host knows of, all in the one
 * repository whose GitHub ID it carries, as the sender resolved its name, so a name another repository takes before
 * the upload arrives never moves them.
 */
export type RecordUpload = Infer<typeof uploadFields>;

const upload = s.refine(uploadFields, ({ records, breakages }, at) => {
	if (new Set([...records, ...breakages].map((each) => each.repository)).size > 1)
		at.fail("names more than one repository");
});

/**
 * An upload's body, failing whole on any malformed record, one naming no session, a session or breakage sent twice, or
 * records and breakages naming more than one repository.
 */
export const parseUpload = (value: unknown): RecordUpload => parse(upload, value, "record upload");

/** {@link parseUpload} for the legacy Worker's body, which names no repository ID. */
export const parseWorkerUpload = (value: unknown): WorkerUpload => parse(workerUpload, value, "record upload");

// A heartbeat is posted every 45 to 60 minutes, so a host that stopped sending shows, which a missing record
// alone cannot.

const endedSession = s.object({
	/** Its base repository as lowercase `owner/repo`. */
	repository: s.repository,
	harness: s.text,
	session: s.text,
});

/** One session a host saw end. */
export type EndedSession = Infer<typeof endedSession>;

const heartbeat = s.object({
	ended: s.array(endedSession, { unique: (each) => `${each.harness}\0${each.session}` }),
});

/**
 * A heartbeat's body: every session the host saw end since its last heartbeat, each named once the sender found its
 * repository served, before its record is built or sent, so one the store never receives is a record lost.
 */
export type Heartbeat = Infer<typeof heartbeat>;

/** A heartbeat's body, failing whole on a malformed session or one named twice. */
export const parseHeartbeat = (value: unknown): Heartbeat => parse(heartbeat, value, "heartbeat");
