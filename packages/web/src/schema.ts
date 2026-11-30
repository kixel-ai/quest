import { SIZES, type Size, TIERS, type Tier } from "@kixel-ai/quest-core/core";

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

// A breakage: what a merged PR broke. It comes from a later PR naming the culprit under `## Caused by`, or from an
// incident a deploy or alert reports. Reverts and red default-branch runs are left to the store, which reads them from
// the forge itself.

/** Who or what found a breakage, cheapest first: a person or customer finding it costs more than a check. */
export const FINDERS = ["check", "reviewer", "queue", "canary", "person", "customer"] as const;
export type Finder = (typeof FINDERS)[number];

/** One writer or reviewer seat as the culprit's PR body records it. */
export interface Seat {
	harness: string;
	model: string;
	effort: string;
}

/** The PR that caused a breakage, with what its body records of how it was made and checked. */
export interface Culprit {
	number: number;
	/** When it merged, ISO 8601 UTC; null when it never did, as a closed PR whose commits landed elsewhere. */
	merged: string | null;
	/** Its risk tier, from its `## Review` record; null when it records none or one this version cannot read. */
	tier: Tier | null;
	/** Its size, from its `## Models` record. */
	size: Size | null;
	/** The writers its `Implementer:` lines name. */
	writers: Seat[];
	/** The local reviewers its `## Review` record names, the guardrail it passed. */
	reviewers: Seat[];
}

/**
 * One breakage. One naming an incident is keyed by its repository and that ID, else by its repository, culprit, and
 * fix, so a resend replaces it. An open incident closes when it is reported again with its culprit, or when a merged
 * fix's `## Caused by` names it: the fix's record, holding culprit, fix, and incident, then replaces it. A store
 * replacing an incident keeps its earlier `at`, and its finder when the fix names none, since the fix opened later.
 */
export interface BreakageRecord {
	/** The culprit's repository as lowercase `owner/repo`. */
	repository: string;
	/** Null only for an incident whose culprit is not known yet. */
	culprit: Culprit | null;
	/** The PR naming the culprit under `## Caused by`, or null for an incident a fix has not closed. */
	fix: number | null;
	/** The ID its reporter gave an incident, such as the alert's URL, or null for a fix naming no incident. */
	incident: string | null;
	/** Null when the fix's `## Caused by` line does not say. */
	found: Finder | null;
	/** When it was found, ISO 8601 UTC: the incident's report, else the fix PR's opening. */
	at: string;
}

const breakage = parser("breakage record");

const seat = (value: unknown): Seat => {
	if (!breakage.isObject(value)) return breakage.fail("a seat");
	breakage.exact(value, ["harness", "model", "effort"], "a seat");
	return {
		harness: breakage.text(value.harness, "a seat's harness"),
		model: breakage.text(value.model, "a seat's model"),
		effort: breakage.text(value.effort, "a seat's effort"),
	};
};

const seats = (value: unknown, what: string): Seat[] => (Array.isArray(value) ? value.map(seat) : breakage.fail(what));

function culprit(value: unknown): Culprit {
	const { fail, isObject, instant, oneOf, exact, pull } = breakage;
	if (!isObject(value)) return fail("the culprit");
	exact(value, ["number", "merged", "tier", "size", "writers", "reviewers"], "the culprit");
	return {
		number: pull(value.number, "the culprit's number"),
		merged: value.merged === null ? null : instant(value.merged, "the culprit's merge"),
		tier: value.tier === null ? null : oneOf(value.tier, TIERS, "the culprit's tier"),
		size: value.size === null ? null : oneOf(value.size, SIZES, "the culprit's size"),
		writers: seats(value.writers, "the culprit's writers"),
		reviewers: seats(value.reviewers, "the culprit's reviewers"),
	};
}

/** `value` as a breakage, failing on any missing, extra, or ill-typed field, or one naming neither fix nor incident. */
function parseBreakage(value: unknown): BreakageRecord {
	const { fail, isObject, maybe, instant, oneOf, exact, pull, repository } = breakage;
	if (!isObject(value)) return fail("not an object");
	exact(value, ["repository", "culprit", "fix", "incident", "found", "at"], "the breakage");
	const incident = maybe(value.incident, "the incident");
	if (incident !== null && /[\r\n]/.test(incident)) fail("the incident spans lines");
	const record: BreakageRecord = {
		repository: repository(value.repository, "repository"),
		culprit: value.culprit === null ? null : culprit(value.culprit),
		fix: value.fix === null ? null : pull(value.fix, "the fix"),
		incident,
		found: value.found === null ? null : oneOf(value.found, FINDERS, "how it was found"),
		at: instant(value.at, "when it was found"),
	};
	if (record.fix === null && record.incident === null) fail("it names neither a fix nor an incident");
	if (record.fix !== null && record.culprit === null) fail("a fix names no culprit");
	if (record.fix !== null && record.fix === record.culprit?.number) fail("a PR fixes itself");
	return record;
}

/** The identity a store replaces a breakage by. */
const breakageKey = (b: BreakageRecord): string =>
	JSON.stringify(b.incident === null ? [b.repository, b.culprit?.number, b.fix] : [b.repository, b.incident]);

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

/** What a session did for its PRs. */
export const ROLES = [
	"planning",
	"implementing",
	"iterating",
	"reviewing",
	"classifying",
	"merging",
	"coordinating",
	// Last, so each earlier role keeps its color in `/trends`.
	"advising",
] as const;
export type Role = (typeof ROLES)[number];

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
 * What `quest` routed a session for: the quest size it ranked models by, for the record's role, the entry it ran and
 * its A/B arm, and each entry ranked above it that it passed over, in rank order, with why.
 */
export interface Routing {
	size: Size;
	picked: RoutedModel;
	/** Null when the size runs no arm. */
	arm: Arm | null;
	passed: (RoutedModel & { reason: PassedReason })[];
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

/** `value` as a record, failing on any missing, extra, or ill-typed field, so a store never keeps one in part. */
function parseRecord(value: unknown): SessionRecord {
	const { fail, isObject, text, maybe, count, flag, instant, oneOf, exact, pull } = record;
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
		...(value.routing === undefined ? {} : { routing: value.routing === null ? null : parseRouting(value.routing) }),
	};
	const calls = parsed.shell?.flatMap((g) => g.calls) ?? [];
	if (calls.some((c) => c.exit === undefined) && calls.some((c) => c.exit !== undefined))
		fail("some shell calls carry an exit status and others lack the field");
	if (new Set(parsed.pulls).size !== parsed.pulls.length) fail("a PR listed twice");
	if (Date.parse(parsed.end) < Date.parse(parsed.start)) fail("it ends before it starts");
	return parsed;
}

/** One ranked entry's harness, model, and effort, its object holding only those and `extra`. */
function routed(value: Record<string, unknown>, what: string, extra: string[]): RoutedModel {
	const { text, exact } = record;
	exact(value, ["harness", "model", "effort", ...extra], what);
	return {
		harness: text(value.harness, `${what}'s harness`),
		model: text(value.model, `${what}'s model`),
		effort: text(value.effort, `${what}'s effort`),
	};
}

/** A routing decision, failing on an entry passed over twice or the one it ran among those it passed over. */
function parseRouting(value: unknown): Routing {
	const { fail, isObject, oneOf, exact } = record;
	if (!isObject(value)) return fail("the routing");
	exact(value, ["size", "picked", "arm", "passed"], "the routing");
	if (!Array.isArray(value.passed)) return fail("the routing's passed entries");
	const picked = isObject(value.picked) ? value.picked : fail("the routed entry");
	const routing: Routing = {
		size: oneOf(value.size, SIZES, "the routing's size"),
		picked: routed(picked, "the routed entry", []),
		arm: value.arm === null ? null : oneOf(value.arm, ARMS, "the routing's arm"),
		passed: value.passed.map((p: unknown) => {
			if (!isObject(p)) return fail("a passed entry");
			const reason = oneOf(p.reason, PASSED_REASONS, "a passed entry's reason");
			return { ...routed(p, "a passed entry", ["reason"]), reason };
		}),
	};
	const key = (e: RoutedModel) => `${e.harness}\0${e.model}\0${e.effort}`;
	const passed = new Set(routing.passed.map(key));
	if (passed.size !== routing.passed.length) fail("the routing passes over an entry twice");
	if (passed.has(key(routing.picked))) fail("the routing passes over the entry it ran");
	return routing;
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
 * An upload's body, failing whole on any malformed record, one naming no session, or a session or breakage sent
 * twice.
 */
export function parseUpload(value: unknown): RecordUpload {
	const { fail, isObject, exact } = record;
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

// A heartbeat: what a host's sender posts each hour, so a host that stopped sending shows, which a missing record
// alone cannot.

/** One session a host saw end. */
export interface EndedSession {
	/** Its base repository as lowercase `owner/repo`. */
	repository: string;
	harness: string;
	session: string;
}

/**
 * A heartbeat's body: every session the host saw end since its last heartbeat, each sent once its record's upload was
 * answered, so one the store never received is a record lost.
 */
export interface Heartbeat {
	ended: EndedSession[];
}

const beat = parser("heartbeat");

/** A heartbeat's body, failing whole on a malformed session or one named twice. */
export function parseHeartbeat(value: unknown): Heartbeat {
	const { fail, isObject, text, exact, repository } = beat;
	if (!isObject(value)) return fail("not an object");
	exact(value, ["ended"], "the heartbeat");
	if (!Array.isArray(value.ended)) return fail("the ended sessions");
	const ended = value.ended.map((e: unknown): EndedSession => {
		if (!isObject(e)) return fail("an ended session");
		exact(e, ["repository", "harness", "session"], "an ended session");
		return {
			repository: repository(e.repository, "an ended session's repository"),
			harness: text(e.harness, "an ended session's harness"),
			session: text(e.session, "an ended session's ID"),
		};
	});
	if (new Set(ended.map((e) => `${e.harness}\0${e.session}`)).size !== ended.length) fail("a session named twice");
	return { ended };
}
