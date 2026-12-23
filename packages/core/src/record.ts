import { parser } from "@kixel-ai/quest-protocol/parse";
import { type BreakageRecord, breakageKey, parseBreakage } from "./breakage";
import { isCommandName } from "./command";
import { SIZES, type Size, storedSize } from "./doc";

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
export type WaitKind = (typeof WAIT_KINDS)[number];

/** A measured interval, with ISO 8601 UTC endpoints. */
export interface SessionInterval {
	start: string;
	end: string;
}

/** One timed wait. */
export interface SessionWait extends SessionInterval {
	kind: WaitKind;
	/** For a `pull` or `merge-queue` wait, the first activity `quest wait` printed, as `checks:passed`; null on timeout. */
	until: string | null;
}

/** One outermost `quest gate` run, its instants ISO 8601 UTC. */
export interface GatedRun {
	/** The programs it ran, as `commandName` keeps them: no arguments. */
	command: string;
	/** When it asked to be admitted. */
	start: string;
	/** When it was admitted; null for a run that ended while queued. */
	admitted: string | null;
	end: string;
	/** The CPU milliseconds its command used; null where the gate ran it outside a systemd scope. */
	cpu: number | null;
}

/** One shell call a session's harness ran, its instants ISO 8601 UTC. */
export interface ShellCall {
	/** The programs it ran, as `commandName` keeps them: no arguments. */
	command: string;
	start: string;
	/** When it returned, or for one the harness ran in the background, when it was first seen finished. */
	end: string;
	/** The tool's reported exit status, only sent with host metrics consent. */
	exit?: number | null;
}

/**
 * Shell calls that overlapped in one cgroup, and the CPU milliseconds it used from the first one's start to the
 * last one's end: what ran outside `quest gate`, and the harness itself meanwhile. A group shared by sessions in
 * one cgroup, as a sub-agent's with its parent's, is in each of their records, listing only that session's calls.
 */
export interface ShellGroup {
	/** The session's calls in it, oldest first. */
	calls: ShellCall[];
	/** Null where the cgroup held more than the session, as a terminal's may, or none counts it, as on macOS. */
	cpu: number | null;
	/** Whether calls of other sessions in its cgroup ran in it too, sharing its CPU. */
	shared: boolean;
	/** A hash of the cgroup path and group start, absent before groups had an identity. */
	groupId?: string;
}

/** A token-max unpriced-reason code's format: stable snake_case. */
export const UNPRICED_CODE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;

/** A token-max catalog revision's format: sixteen lowercase hex digits. */
export const CATALOG_REVISION = /^[0-9a-f]{16}$/;

/** One model and effort's tokens in a session, and their cost at API list price in USD. */
export interface ModelSpend {
	model: string | null;
	effort: string | null;
	input: number;
	cacheWrite: number;
	cacheRead: number;
	output: number;
	cost: number;
	/** False when the cost is a lower bound: a request went unpriced or a transcript line was unreadable. */
	complete: boolean;
	/** Distinct token-max pricing gaps in first-seen order. New catalogs may introduce new codes. */
	unpricedCodes?: string[];
}

/** One harness running one model at one effort, as `quest`'s ranked lists name an entry. */
export interface RoutedModel {
	harness: string;
	model: string;
	effort: string;
}

/** Why `quest` passed over a ranked entry: its CLI is not installed, it is logged out, or it is at its usage limit. */
export const PASSED_REASONS = ["missing", "logged-out", "limited"] as const;
export type PassedReason = (typeof PASSED_REASONS)[number];

/** A writer A/B arm: A runs the size's own first writer, B the alternative. */
export const ARMS = ["A", "B"] as const;
export type Arm = (typeof ARMS)[number];

/**
 * What `quest` routed a session for: the size whose list ranked its entry, for the record's role, the entry it ran, its
 * writer A/B arm and that A/B's cohort, and each entry ranked above it that it passed over, in rank order, with why.
 */
export interface Routing {
	/** A writer's quest size, or the review level whose ladder seated a reviewer. */
	size: Size;
	picked: RoutedModel;
	/** Null when the session runs no arm. */
	arm: Arm | null;
	/**
	 * The A/B cohort its arm belongs to, as `m-writer-effort`; null exactly when `arm` is, except in a record Kixel Quest
	 * kept before cohorts were sent, which may hold an arm without one.
	 */
	cohort: string | null;
	/** Concurrent assignments keyed by experiment ID, including IDs unknown to this server. */
	experiments?: Record<string, string>;
	passed: (RoutedModel & { reason: PassedReason })[];
	/**
	 * Legacy pre-start `quest advise --quest` A/B draw sent by pre-2026-12-15 builds: true advised, false control.
	 * Retained in ingest validation for mixed-version compatibility; omitted by current CLIs.
	 */
	planAdvice?: boolean;
}

/** One agent session, as `quest` sends it. */
export interface SessionRecord {
	/** `claude`, `codex`, or `agy`, the CLI that ran the session. */
	harness: string;
	/**
	 * The harness's own session ID; a Claude sub-agent's is its agent ID. Null when its transcript names none.
	 * Uploads require an ID since the store replaces a record by its ID.
	 */
	session: string | null;
	/** The session that spawned it, or null. */
	parent: string | null;
	/** The base repository as lowercase `owner/repo`. */
	repository: string;
	/** Its PR's head branch, else the branch it last named, so a session before its PR opens joins it later. */
	branch: string | null;
	/** The quest file its branch claims, as `quest/m0/foo.md`. */
	quest: string | null;
	/**
	 * The PRs it worked on: its own, else its parent's, else, for a coordinator, every PR its sub-agents worked on.
	 * Its cost counts equally toward each, so a PR's cost is the sum of each record's cost over its PR count.
	 */
	pulls: number[];
	role: Role;
	models: ModelSpend[];
	/** Digest of the token-max catalog and pricing rules used for this session. */
	catalogRevision?: string;
	cost: number;
	complete: boolean;
	/** Its first and last request, ISO 8601 UTC. */
	start: string;
	end: string;
	/** Its timed waits, oldest first; null when they could not be read, as for a session on another host. */
	waits: SessionWait[] | null;
	/** Completed turn intervals, absent when no complete boundary pair was recorded. */
	turns?: SessionInterval[];
	/** Idle Codex write_stdin responses and their input tokens, including cache reads once. */
	emptyPolls?: { turns: number; tokens: number };
	/** Its outermost `quest gate` runs, oldest first; null for a session on another host. */
	gated: GatedRun[] | null;
	/**
	 * Its shell calls, grouped where they overlapped, from the groups that started since the window's start, oldest
	 * first; null for a session on another host.
	 */
	shell: ShellGroup[] | null;
	/** Always null: no sender classifies its time any longer. */
	split: null;
	/** What `quest` routed it for; null for a session `quest` did not route, as one a person opened. */
	routing: Routing | null;
	/**
	 * The version of the `quest` whose rules it ran under, as its stop hook queued it, else `unknown`. The parser
	 * reads one without it, from a sender older than the field, as `unknown`; the legacy Worker is sent none.
	 */
	rulesVersion: string;
	/** A `breaking` session's outcome; null or absent for any other role, or one that ended before it had one. */
	breakerVerdict?: BreakerVerdict | null;
}

/**
 * The body of a record upload: sessions' records, and the breakages the uploading host knows of, all in the one
 * repository whose GitHub ID it carries, as the sender resolved its name, so a name another repository takes before
 * the upload arrives never moves them.
 */
export interface RecordUpload {
	repositoryId: number;
	records: SessionRecord[];
	breakages: BreakageRecord[];
}

/** An upload as the legacy Worker takes it, which predates repository IDs. */
export type WorkerUpload = Omit<RecordUpload, "repositoryId">;

const {
	fail,
	isObject,
	text,
	maybe,
	count,
	whole,
	flag,
	instant,
	oneOf,
	exact,
	pull,
	repository: ownerRepo,
} = parser("session record");

/**
 * `value` as a record, failing on any missing, extra, or ill-typed field, so a store never keeps one in part; older
 * senders omit optional fields and rulesVersion. Only a `breaking` session carries a verdict.
 */
export function parseRecord(value: unknown): SessionRecord {
	if (!isObject(value)) return fail("not an object");
	const keys = [
		"harness",
		"session",
		"parent",
		"repository",
		"branch",
		"quest",
		"pulls",
		"role",
		"models",
		"catalogRevision",
		"cost",
		"complete",
		"start",
		"end",
		"waits",
		"turns",
		"emptyPolls",
		"gated",
		"shell",
		"split",
		"routing",
		"rulesVersion",
		"breakerVerdict",
	];
	exact(value, keys, "the record");
	const pulls = Array.isArray(value.pulls) ? value.pulls : fail("pulls");
	const models = Array.isArray(value.models) ? value.models : fail("models");
	const waits = value.waits === null ? null : Array.isArray(value.waits) ? value.waits : fail("waits");
	const gated = value.gated === null ? null : Array.isArray(value.gated) ? value.gated : fail("gated");
	const shell = value.shell === null ? null : Array.isArray(value.shell) ? value.shell : fail("shell");
	const repository = ownerRepo(value.repository, "repository");
	const quest = maybe(value.quest, "quest");
	if (quest !== null && !/^quest\/.+\.md$/.test(quest)) fail("quest is not a quest path");
	const revision = value.catalogRevision;
	if (revision !== undefined && (typeof revision !== "string" || !CATALOG_REVISION.test(revision)))
		return fail("catalogRevision");
	const record: SessionRecord = {
		...(revision === undefined ? {} : { catalogRevision: revision }),
		harness: text(value.harness, "harness"),
		session: maybe(value.session, "session"),
		parent: maybe(value.parent, "parent"),
		repository,
		branch: maybe(value.branch, "branch"),
		quest,
		pulls: pulls.map((n) => pull(n, "a PR number")),
		role: oneOf(value.role, ROLES, "role"),
		models: models.map((m: unknown) => {
			if (!isObject(m)) return fail("a model");
			exact(
				m,
				["model", "effort", "input", "cacheWrite", "cacheRead", "output", "cost", "complete", "unpricedCodes"],
				"a model",
			);
			const codes = m.unpricedCodes;
			if (
				codes !== undefined &&
				(!Array.isArray(codes) ||
					!codes.every((code: unknown) => typeof code === "string" && UNPRICED_CODE.test(code)) ||
					new Set(codes).size !== codes.length)
			)
				return fail("unpricedCodes");
			return {
				...(codes === undefined ? {} : { unpricedCodes: codes }),
				model: maybe(m.model, "a model name"),
				effort: maybe(m.effort, "an effort"),
				input: count(m.input, "input tokens"),
				cacheWrite: count(m.cacheWrite, "cache write tokens"),
				cacheRead: count(m.cacheRead, "cache read tokens"),
				output: count(m.output, "output tokens"),
				cost: count(m.cost, "a model's cost"),
				complete: flag(m.complete, "a model's completeness"),
			};
		}),
		cost: count(value.cost, "cost"),
		complete: flag(value.complete, "completeness"),
		start: instant(value.start, "start"),
		end: instant(value.end, "end"),
		waits:
			waits?.map((w: unknown) => {
				if (!isObject(w)) return fail("a wait");
				exact(w, ["kind", "start", "end", "until"], "a wait");
				const wait: SessionWait = {
					kind: oneOf(w.kind, WAIT_KINDS, "a wait's kind"),
					start: instant(w.start, "a wait's start"),
					end: instant(w.end, "a wait's end"),
					until: maybe(w.until, "a wait's until"),
				};
				if (Date.parse(wait.end) < Date.parse(wait.start)) fail("a wait ends before it starts");
				if (wait.until !== null && wait.kind !== "pull" && wait.kind !== "merge-queue")
					fail(`a ${wait.kind} wait names what ended it`);
				return wait;
			}) ?? null,
		gated: gated?.map(parseGated) ?? null,
		...(value.turns === undefined ? {} : { turns: parseTurns(value.turns) }),
		...(value.emptyPolls === undefined ? {} : { emptyPolls: parseEmptyPolls(value.emptyPolls) }),
		shell: shell?.map(parseGroup) ?? null,
		split: value.split === null ? null : fail("a split"),
		routing: value.routing === null ? null : parseRouting(value.routing),
		rulesVersion: value.rulesVersion === undefined ? "unknown" : text(value.rulesVersion, "rules version"),
		...(value.breakerVerdict === undefined
			? {}
			: {
					breakerVerdict:
						value.breakerVerdict === null ? null : oneOf(value.breakerVerdict, BREAKER_VERDICTS, "breaker verdict"),
				}),
	};
	if ((record.breakerVerdict ?? null) !== null && record.role !== "breaking")
		fail(`a breaker verdict on role ${record.role}`);
	if (new Set(record.pulls).size !== record.pulls.length) fail("a PR listed twice");
	if (Date.parse(record.end) < Date.parse(record.start)) fail("it ends before it starts");
	return record;
}

function parseEmptyPolls(value: unknown): { turns: number; tokens: number } {
	if (!isObject(value)) return fail("empty polls");
	exact(value, ["turns", "tokens"], "empty polls");
	const turns = whole(value.turns, "empty poll turns");
	const tokens = whole(value.tokens, "empty poll tokens");
	if (!turns && tokens) fail("empty poll tokens without polls");
	return { turns, tokens };
}

function parseTurns(value: unknown): SessionInterval[] {
	if (!Array.isArray(value)) return fail("turns");
	return value.map((t) => {
		if (!isObject(t)) return fail("a turn");
		exact(t, ["start", "end"], "a turn");
		const start = instant(t.start, "a turn's start");
		const end = instant(t.end, "a turn's end");
		if (Date.parse(end) < Date.parse(start)) fail("a turn ends before it starts");
		return { start, end };
	});
}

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

/** One ranked entry's harness, model, and effort, its object holding only those and `extra`. */
function routed(value: Record<string, unknown>, what: string, extra: string[]): RoutedModel {
	exact(value, ["harness", "model", "effort", ...extra], what);
	return {
		harness: text(value.harness, `${what}'s harness`),
		model: text(value.model, `${what}'s model`),
		effort: text(value.effort, `${what}'s effort`),
	};
}

/**
 * A routing decision, with `planAdvice` only where given, failing on an entry passed over twice, the one it ran among those it passed over, or an arm
 * without its cohort or a cohort without an arm.
 */
export function parseRouting(value: unknown): Routing {
	if (!isObject(value)) return fail("the routing");
	exact(value, ["size", "picked", "arm", "cohort", "passed", "planAdvice", "experiments"], "the routing");
	if (!Array.isArray(value.passed)) return fail("the routing's passed entries");
	const picked = isObject(value.picked) ? value.picked : fail("the routed entry");
	const routing: Routing = {
		size: oneOf(storedSize(value.size), SIZES, "the routing's size"),
		picked: routed(picked, "the routed entry", []),
		arm: value.arm === null ? null : oneOf(value.arm, ARMS, "the routing's arm"),
		cohort: maybe(value.cohort, "the routing's cohort"),
		passed: value.passed.map((p: unknown) => {
			if (!isObject(p)) return fail("a passed entry");
			const reason = oneOf(p.reason, PASSED_REASONS, "a passed entry's reason");
			return { ...routed(p, "a passed entry", ["reason"]), reason };
		}),
		...(value.planAdvice === undefined ? {} : { planAdvice: flag(value.planAdvice, "the routing's plan advice") }),
	};
	if (value.experiments !== undefined) {
		if (!isObject(value.experiments)) return fail("the routing's experiments");
		routing.experiments = {};
		for (const [id, arm] of Object.entries(value.experiments)) {
			if (!id || id === "prototype" || id in Object.prototype) return fail("the routing's experiment ID");
			routing.experiments[id] = text(arm, "the routing's experiment arm");
		}
	}
	if ((routing.arm === null) !== (routing.cohort === null)) fail("the routing's arm and cohort go together");
	const key = (e: RoutedModel) => `${e.harness}\0${e.model}\0${e.effort}`;
	const passed = new Set(routing.passed.map(key));
	if (passed.size !== routing.passed.length) fail("the routing passes over an entry twice");
	if (passed.has(key(routing.picked))) fail("the routing passes over the entry it ran");
	return routing;
}

/** Program names as `commandName` keeps them, so no record carries a command's arguments. */
function command(value: unknown, field: string): string {
	const name = text(value, field);
	return isCommandName(name) ? name : fail(`${field} is not program names alone`);
}

/** CPU milliseconds, or null. */
const cpu = (value: unknown, field: string): number | null => (value === null ? null : count(value, field));

/** A gated run, failing on an admission outside its run. */
export function parseGated(value: unknown): GatedRun {
	if (!isObject(value)) return fail("a gated run");
	exact(value, ["command", "start", "admitted", "end", "cpu"], "a gated run");
	const run: GatedRun = {
		command: command(value.command, "a gated command"),
		start: instant(value.start, "a gated run's start"),
		admitted: value.admitted === null ? null : instant(value.admitted, "a gated run's admission"),
		end: instant(value.end, "a gated run's end"),
		cpu: cpu(value.cpu, "a gated run's CPU"),
	};
	const [start, end] = [Date.parse(run.start), Date.parse(run.end)];
	const admitted = run.admitted === null ? start : Date.parse(run.admitted);
	if (admitted < start || end < admitted) fail("a gated run's instants are out of order");
	if (run.admitted === null && run.cpu !== null) fail("a gated run that never started used CPU");
	return run;
}

/** A shell group, failing on one without calls or a call that ends before it starts. */
function parseGroup(value: unknown): ShellGroup {
	if (!isObject(value)) return fail("a shell group");
	exact(value, ["calls", "cpu", "shared", "groupId"], "a shell group");
	if (!Array.isArray(value.calls) || value.calls.length === 0) return fail("a shell group's calls");
	const groupId = value.groupId;
	if (groupId !== undefined && (typeof groupId !== "string" || !/^[0-9a-f]{64}$/.test(groupId)))
		return fail("a shell group's ID is not a lowercase SHA-256 hash");
	return {
		...(groupId === undefined ? {} : { groupId }),
		calls: value.calls.map((c: unknown) => {
			if (!isObject(c)) return fail("a shell call");
			exact(c, ["command", "start", "end", "exit"], "a shell call");
			const exit = c.exit;
			if (exit !== undefined && exit !== null && (typeof exit !== "number" || !Number.isSafeInteger(exit)))
				return fail("a shell call's exit status is not an integer");
			const call: ShellCall = {
				command: command(c.command, "a shell command"),
				start: instant(c.start, "a shell call's start"),
				end: instant(c.end, "a shell call's end"),
				...(exit === undefined ? {} : { exit }),
			};
			if (Date.parse(call.end) < Date.parse(call.start)) fail("a shell call ends before it starts");
			return call;
		}),
		cpu: cpu(value.cpu, "a shell group's CPU"),
		shared: flag(value.shared, "whether a shell group is shared"),
	};
}

/**
 * An upload's body, failing whole on any malformed record, one naming no session, a session or breakage sent twice, or
 * records and breakages naming more than one repository.
 */
export function parseUpload(value: unknown): RecordUpload {
	if (!isObject(value)) return fail("the upload is not an object");
	exact(value, ["repositoryId", "records", "breakages"], "the upload");
	const repositoryId = pull(value.repositoryId, "the upload's repository ID");
	const upload = parseWorkerUpload({ records: value.records, breakages: value.breakages });
	const named = new Set([...upload.records, ...upload.breakages].map((each) => each.repository));
	if (named.size > 1) fail("the upload names more than one repository");
	return { repositoryId, ...upload };
}

/** {@link parseUpload} for the legacy Worker's body, which names no repository ID. */
export function parseWorkerUpload(value: unknown): WorkerUpload {
	if (!isObject(value)) return fail("the upload is not an object");
	exact(value, ["records", "breakages"], "the upload");
	if (!Array.isArray(value.records)) return fail("the upload has no record list");
	if (!Array.isArray(value.breakages)) return fail("the upload has no breakage list");
	const breakages = value.breakages.map(parseBreakage);
	if (new Set(breakages.map(breakageKey)).size !== breakages.length) fail("the upload holds a breakage twice");
	const records = value.records.map(parseRecord);
	if (records.some((r) => r.session === null)) fail("an uploaded record names no session");
	const ids = new Set(records.map((r) => `${r.harness}\0${r.session}`));
	if (ids.size !== records.length) fail("the upload holds a session twice");
	return { records, breakages };
}

// A heartbeat is posted every 45 to 60 minutes, so a host that stopped sending shows, which a missing record
// alone cannot.

/** One session a host saw end. */
export interface EndedSession {
	/** Its base repository as lowercase `owner/repo`. */
	repository: string;
	harness: string;
	session: string;
}

/**
 * A heartbeat's body: every session the host saw end since its last heartbeat, each named once the sender found its
 * repository served, before its record is built or sent, so one the store never receives is a record lost.
 */
export interface Heartbeat {
	ended: EndedSession[];
}

const beat = parser("heartbeat");

/** A heartbeat's body, failing whole on a malformed session or one named twice. */
export function parseHeartbeat(value: unknown): Heartbeat {
	if (!beat.isObject(value)) return beat.fail("not an object");
	beat.exact(value, ["ended"], "the heartbeat");
	if (!Array.isArray(value.ended)) return beat.fail("the ended sessions");
	const ended = value.ended.map((e: unknown): EndedSession => {
		if (!beat.isObject(e)) return beat.fail("an ended session");
		beat.exact(e, ["repository", "harness", "session"], "an ended session");
		return {
			repository: beat.repository(e.repository, "an ended session's repository"),
			harness: beat.text(e.harness, "an ended session's harness"),
			session: beat.text(e.session, "an ended session's ID"),
		};
	});
	if (new Set(ended.map((e) => `${e.harness}\0${e.session}`)).size !== ended.length) beat.fail("a session named twice");
	return { ended };
}
