import {
	ARMS,
	type BreakageRecord,
	breakageKey,
	parseBreakage,
	parseRouting,
	ROLES,
	type Role,
	type Routing,
} from "@kixel-ai/quest-core/core";

// What `quest` sends Kixel Quest: each agent session's record and each breakage, strictly parsed so the store never
// keeps one in part. `quest` writes these shapes, so a change here is a wire change: update both ends together.

/** Checks that throw `malformed <what>: <field>` on any missing, extra, or ill-typed field. */
function parser(what: string) {
	const fail = (field: string): never => {
		throw new Error(`malformed ${what}: ${field}`);
	};
	const isObject = (value: unknown): value is Record<string, unknown> =>
		typeof value === "object" && value !== null && !Array.isArray(value);
	const text = (value: unknown, field: string): string =>
		typeof value === "string" && value !== "" ? value : fail(field);
	const maybe = (value: unknown, field: string): string | null => (value === null ? null : text(value, field));
	const count = (value: unknown, field: string): number =>
		typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fail(field);
	const flag = (value: unknown, field: string): boolean => (typeof value === "boolean" ? value : fail(field));
	const instant = (value: unknown, field: string): string => {
		const at = text(value, field);
		const match = /^(\d{4})-(\d\d)-(\d\d)T\d\d:\d\d:\d\d(\.\d+)?Z$/.exec(at);
		if (!match || Number.isNaN(Date.parse(at))) return fail(field);
		const date = new Date(0);
		date.setUTCFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
		const valid = date.getUTCMonth() === Number(match[2]) - 1 && date.getUTCDate() === Number(match[3]);
		return valid ? at : fail(field);
	};
	const oneOf = <T extends string>(value: unknown, options: readonly T[], field: string): T =>
		options.includes(value as T) ? (value as T) : fail(field);
	const exact = (value: Record<string, unknown>, keys: string[], field: string) => {
		const extra = Object.keys(value).find((key) => !keys.includes(key));
		if (extra !== undefined) fail(`${field} has an unknown field ${extra}`);
	};
	const pull = (value: unknown, field: string): number =>
		Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : fail(field);
	const repository = (value: unknown, field: string): string => {
		const name = text(value, field);
		return /^[a-z\d._-]+\/[a-z\d._-]+$/.test(name) ? name : fail(`${field} is not a lowercase owner/repo`);
	};
	return { fail, isObject, text, maybe, count, flag, instant, oneOf, exact, pull, repository };
}

// A breakage, as `quest` and the index's own reads of merged PRs send it: the shape and parser are Quest's.
export {
	type BreakageRecord,
	breakageKey,
	type Culprit,
	FINDERS,
	type Finder,
	parseBreakage,
	type Seat,
} from "@kixel-ai/quest-core/core";

// What a session record keeps of a command it ran: each program's name and, where it takes one, its subcommand, such
// as `cd; cargo build; tail`. The sender keeps arguments on the host, since a command line can carry a secret, and
// this check refuses a record that carries one anyway: a program is a plain short name, and a subcommand only one of
// the fixed `VERBS` of a program that takes one. Keep these lists equal to the sender's.

/** The longest name a record keeps, in characters. */
const COMMAND_LIMIT = 200;

/** A program's name: a path's last part, short and of plain characters, or `?` for one written otherwise. */
const PROGRAM = /^(?:[A-Za-z0-9._+][A-Za-z0-9._+-]{0,31}|\?)$/;

/** The subcommands a record keeps, a fixed list rather than any word's shape, so no data read as one is stored. */
const VERBS = new Set(
	`add all api apply audit auth bench blame branch build check checkout cherry-pick ci clean clippy clone commit
	compose config coverage create daemon delete deploy describe dev develop diff disable doc enable eval exec fetch
	flake fmt format gate gc generate get grep init install issue lint lock log logs merge metadata mod mv nextest
	outdated pr ps publish pull push rebase release remove repo reset restart restore rev-parse review rm run search serve
	shell show start stash status stop switch sync tag test tidy tree typecheck uninstall update upgrade usage vet
	watch workflow worktree x`.split(/\s+/),
);

/** Programs whose first argument names what they do, kept as its subcommand; any other program's is data. */
const SUBCOMMANDS = new Set([
	"apt",
	"brew",
	"bun",
	"bunx",
	"cargo",
	"deno",
	"dnf",
	"docker",
	"gh",
	"git",
	"go",
	"just",
	"kubectl",
	"make",
	"nix",
	"npm",
	"npx",
	"pnpm",
	"podman",
	"quest",
	"rustup",
	"systemctl",
	"uv",
	"yarn",
]);

/** Whether `name` is program names alone: each `; `-separated part a program and, where it takes one, a subcommand. */
function isCommandName(name: string): boolean {
	return (
		name.length > 0 &&
		name.length <= COMMAND_LIMIT &&
		name.split("; ").every((part) => {
			const [program = "", sub, ...rest] = part.split(" ");
			return (
				rest.length === 0 &&
				PROGRAM.test(program) &&
				(sub === undefined || (SUBCOMMANDS.has(program) && VERBS.has(sub)))
			);
		})
	);
}

/**
 * What a session waited on, timed by the tool that waited: queued in `quest gate`, running a gated command, waiting
 * in `quest wait` for PR activity, which `until` names, or for the merge queue to merge or drop the PR, and waiting
 * on a person's answer to a blocking question.
 */
export const WAIT_KINDS = ["gate-queue", "gate-run", "pull", "merge-queue", "person"] as const;
export type WaitKind = (typeof WAIT_KINDS)[number];

/** One timed wait, its instants ISO 8601 UTC. */
export interface SessionWait {
	kind: WaitKind;
	start: string;
	end: string;
	/** For a `pull` or `merge-queue` wait, the first activity `quest wait` printed, as `checks:passed`; null on timeout. */
	until: string | null;
}

/** One outermost `quest gate` run, its instants ISO 8601 UTC. */
export interface GatedRun {
	/** The programs it ran: no arguments. */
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
	/** The programs it ran: no arguments. */
	command: string;
	start: string;
	/** When it returned, or for one the harness ran in the background, when it was first seen finished. */
	end: string;
	/**
	 * Its exit status; null where the harness reported none, as for a call it refused, killed, or ran in the
	 * background. Absent from a sender older than the field, which then sends it for none of its calls.
	 */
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
}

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
}

/** One tool a session asked to run, by the harness's name for it, such as `Bash`: how often, and how often refused. */
export interface ToolRequests {
	tool: string;
	requests: number;
	/** The requests a permission check, a hook, or a person refused, so they never ran: each counted once. */
	refused: number;
}

/** One agent session, as `quest` sends it. */
export interface SessionRecord {
	/** `claude` or `codex`. */
	harness: string;
	/**
	 * The harness's own session ID; a Claude sub-agent's is its agent ID. Null when its transcript names none, which
	 * `quest usage` still reports but no upload carries, since the store replaces a record by its ID.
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
	cost: number;
	complete: boolean;
	/** Its first and last request, ISO 8601 UTC. */
	start: string;
	end: string;
	/** Its timed waits, oldest first; null when they could not be read, as for a session on another host. */
	waits: SessionWait[] | null;
	/** Its outermost `quest gate` runs, oldest first; null for a session on another host. */
	gated: GatedRun[] | null;
	/**
	 * Its shell calls, grouped where they overlapped, from the groups that started since the window's start, oldest
	 * first; null for a session on another host.
	 */
	shell: ShellGroup[] | null;
	/** Each tool it asked to run, once each; absent from a sender older than the field. */
	tools?: ToolRequests[];
	/**
	 * What `quest` routed it for; null for a session it did not start, as one a person opened, and absent from a
	 * sender older than the field.
	 */
	routing?: Routing | null;
}

/** The body of a record upload: sessions' records, and the breakages the uploading host knows of. */
export interface RecordUpload {
	records: SessionRecord[];
	breakages: BreakageRecord[];
}

const record = parser("session record");

/**
 * Where an upload is read from: `sent` by its sender now, or `stored` in the posts log, which keeps what older Workers
 * accepted.
 */
export type From = "sent" | "stored";

/**
 * A routing as the posts log holds it. Workers before cohorts were sent kept routings without `cohort`, so one lacking
 * it reads as null with its arm kept, and the history they kept stays readable; a sent upload still needs it.
 */
function storedRouting(value: unknown): Routing {
	if (!record.isObject(value) || "cohort" in value) return parseRouting(value);
	const { arm, ...rest } = value;
	return {
		...parseRouting({ ...rest, arm: null, cohort: null }),
		arm: arm === null ? null : record.oneOf(arm, ARMS, "the routing's arm"),
	};
}

/** `value` as a record, failing on any missing, extra, or ill-typed field, so a store never keeps one in part. */
function parseRecord(value: unknown, from: From): SessionRecord {
	const { fail, isObject, text, maybe, count, flag, instant, oneOf, exact, pull } = record;
	if (!isObject(value)) return fail("not an object");
	const routing = from === "stored" ? storedRouting : parseRouting;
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
		"cost",
		"complete",
		"start",
		"end",
		"waits",
		"gated",
		"shell",
		"split", // Older clients and logs still carry this field.
		"tools",
		"routing",
	];
	exact(value, keys, "the record");
	const pulls = Array.isArray(value.pulls) ? value.pulls : fail("pulls");
	const models = Array.isArray(value.models) ? value.models : fail("models");
	const waits = value.waits === null ? null : Array.isArray(value.waits) ? value.waits : fail("waits");
	const gated = value.gated === null ? null : Array.isArray(value.gated) ? value.gated : fail("gated");
	const shell = value.shell === null ? null : Array.isArray(value.shell) ? value.shell : fail("shell");
	const repository = record.repository(value.repository, "repository");
	const quest = maybe(value.quest, "quest");
	if (quest !== null && !/^quest\/.+\.md$/.test(quest)) fail("quest is not a quest path");
	const parsed: SessionRecord = {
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
			exact(m, ["model", "effort", "input", "cacheWrite", "cacheRead", "output", "cost", "complete"], "a model");
			return {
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
		shell: shell?.map(parseGroup) ?? null,
		...(value.tools === undefined ? {} : { tools: parseTools(value.tools) }),
		...(value.routing === undefined ? {} : { routing: value.routing === null ? null : routing(value.routing) }),
	};
	const calls = parsed.shell?.flatMap((g) => g.calls) ?? [];
	if (calls.some((c) => c.exit === undefined) && calls.some((c) => c.exit !== undefined))
		fail("some shell calls carry an exit status and others lack the field");
	if (new Set(parsed.pulls).size !== parsed.pulls.length) fail("a PR listed twice");
	if (Date.parse(parsed.end) < Date.parse(parsed.start)) fail("it ends before it starts");
	return parsed;
}

/** Program names alone, so no record carries a command's arguments. */
function command(value: unknown, field: string): string {
	const name = record.text(value, field);
	return isCommandName(name) ? name : record.fail(`${field} is not program names alone`);
}

/** CPU milliseconds, or null. */
const cpu = (value: unknown, field: string): number | null => (value === null ? null : record.count(value, field));

/** A gated run, failing on an admission outside its run. */
function parseGated(value: unknown): GatedRun {
	const { fail, isObject, instant, exact } = record;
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
	const { fail, isObject, flag, instant, exact } = record;
	if (!isObject(value)) return fail("a shell group");
	exact(value, ["calls", "cpu", "shared"], "a shell group");
	if (!Array.isArray(value.calls) || value.calls.length === 0) return fail("a shell group's calls");
	return {
		calls: value.calls.map((c: unknown) => {
			if (!isObject(c)) return fail("a shell call");
			exact(c, ["command", "start", "end", "exit"], "a shell call");
			const call: ShellCall = {
				command: command(c.command, "a shell command"),
				start: instant(c.start, "a shell call's start"),
				end: instant(c.end, "a shell call's end"),
				...(c.exit === undefined ? {} : { exit: c.exit === null ? null : integer(c.exit, "a shell call's exit") }),
			};
			if (Date.parse(call.end) < Date.parse(call.start)) fail("a shell call ends before it starts");
			return call;
		}),
		cpu: cpu(value.cpu, "a shell group's CPU"),
		shared: flag(value.shared, "whether a shell group is shared"),
	};
}

/** A whole number, which an exit status may be below zero, as some harnesses report a signal. */
const integer = (value: unknown, field: string): number =>
	Number.isSafeInteger(value) ? (value as number) : record.fail(`${field} is not a whole number`);

/** A tool's name as a harness and its MCP servers give it: no data a tool call carries. */
const TOOL = /^[A-Za-z0-9_.:-]{1,128}$/;

/** Each tool's requests, failing on a tool named twice or more refusals than requests. */
function parseTools(value: unknown): ToolRequests[] {
	const { fail, isObject, text, exact } = record;
	if (!Array.isArray(value)) return fail("tools");
	const tools = value.map((t: unknown): ToolRequests => {
		if (!isObject(t)) return fail("a tool");
		exact(t, ["tool", "requests", "refused"], "a tool");
		const name = text(t.tool, "a tool's name");
		if (!TOOL.test(name)) fail("a tool's name is not a tool name");
		const requests = integer(t.requests, "a tool's requests");
		const refused = integer(t.refused, "a tool's refusals");
		if (refused < 0 || refused > requests) fail("a tool's refusals are not some of its requests");
		return { tool: name, requests, refused };
	});
	if (new Set(tools.map((t) => t.tool)).size !== tools.length) fail("a tool listed twice");
	return tools;
}

/**
 * An upload's body as read `from` its sender or the posts log, failing whole on any malformed record, one naming no
 * session, or a session or breakage sent twice.
 */
export function parseUpload(value: unknown, from: From): RecordUpload {
	const { fail, isObject, exact } = record;
	if (!isObject(value)) return fail("the upload is not an object");
	exact(value, ["records", "breakages"], "the upload");
	if (!Array.isArray(value.records)) return fail("the upload has no record list");
	if (!Array.isArray(value.breakages)) return fail("the upload has no breakage list");
	const breakages = value.breakages.map(parseBreakage);
	if (new Set(breakages.map(breakageKey)).size !== breakages.length) fail("the upload holds a breakage twice");
	const records = value.records.map((r) => parseRecord(r, from));
	if (records.some((r) => r.session === null)) fail("an uploaded record names no session");
	const ids = new Set(records.map((r) => `${r.harness}\0${r.session}`));
	if (ids.size !== records.length) fail("the upload holds a session twice");
	return { records, breakages };
}
