// Quest keeps separate files for each session's routing, its role, and where it started. The session itself writes its
// role, and it or `quest review` its routing. The session-start and subagent-start hooks keep its start.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { InputError } from "@kixel-ai/quest-core/errors";
import { parseRouting, type Routing } from "@kixel-ai/quest-core/record";
import { logDirectory } from "../pr/waits";
import { envSessions } from "../sys/session";
import { lockedSync, saveText } from "../sys/state-io";
import { writeObject } from "../sys/user-config";
import type { routeOptions } from "../telemetry/route-command";
import { SESSION_ROLES, type SessionRole } from "./roles";

/** How long a session's routing and role are kept: longer than any record waits for its PR to open and be resent. */
export const ROUTING_AGE = 90 * 24 * 3_600_000;

/** A branch a session had checked out as `HEAD`, with when it first and last saw it, epoch ms. */
export interface ReachedBranch {
	name: string;
	first: number;
	last: number;
	/** The PR `quest pr hold` took on it, as a lowercase URL, which it then names alone. */
	pull?: string;
}

/**
 * Where a session started: the GitHub repository its checkout's origin fetches from, or null when it fetches from off
 * GitHub, as from a mirror; every one it fetches from or pushes to, as lowercase `owner/repo`; its branch, or null
 * when detached; and the branches it reached since, which a Codex rollout never records, as Quest's Codex stop hooks
 * and `quest start` saw them.
 */
export interface Started {
	origin: string | null;
	repositories: string[];
	branch: string | null;
	/** Absent when it reached none. */
	branches?: ReachedBranch[];
}

/** A start as kept, with the transcript whose existence keeps it. */
interface KeptStart extends Started {
	transcript: string;
}

/** How often a write sweeps what its directory no longer needs. */
const SWEEP = 24 * 3_600_000;

type Kind = "routing" | "role" | "started";

const stateFile = (harness: string, session: string) =>
	`${createHash("sha256").update(`${harness}\0${session}`).digest("hex").slice(0, 32)}.json`;

const path = (env: NodeJS.ProcessEnv, kind: Kind, harness: string, session: string) =>
	join(logDirectory(kind, env), stateFile(harness, session));

/** The session's state of `kind` as parsed JSON, or undefined when none is kept. */
function read(env: NodeJS.ProcessEnv, kind: Kind, harness: string, session: string): unknown {
	let text: string;
	try {
		text = readFileSync(path(env, kind, harness, session), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	return JSON.parse(text);
}

/** Pass each session's file in `dir` to `sweep`, at most once each {@link SWEEP}, so other writes read no directory. */
function sweepDaily(dir: string, now: number, sweep: (file: string) => void): void {
	const marker = join(dir, ".swept");
	const swept = statSync(marker, { throwIfNoEntry: false })?.mtimeMs ?? 0;
	if (now - swept <= SWEEP) return;
	writeFileSync(marker, "");
	utimesSync(marker, now / 1000, now / 1000);
	for (const name of readdirSync(dir)) if (name.endsWith(".json")) sweep(join(dir, name));
}

/** Keep `value` for the session, replacing any earlier one. At most daily, drops those older than {@link ROUTING_AGE}. */
function keep(
	env: NodeJS.ProcessEnv,
	kind: "routing" | "role",
	harness: string,
	session: string,
	value: object,
	now: number,
): void {
	const dir = logDirectory(kind, env);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	sweepDaily(dir, now, (file) => {
		// Gone when another writer's sweep removed it meanwhile.
		const kept = statSync(file, { throwIfNoEntry: false });
		if (kept && now - kept.mtimeMs > ROUTING_AGE) rmSync(file, { force: true });
	});
	writeObject(path(env, kind, harness, session), value);
}

/** Keep `routing` for the session, as {@link keep} does. */
export function saveRouting(
	env: NodeJS.ProcessEnv,
	harness: string,
	session: string,
	routing: Routing,
	now = Date.now(),
): void {
	// Checked here, so a routing the sender would refuse fails the command that made it, not a later upload.
	try {
		parseRouting(routing);
	} catch (error) {
		throw new InputError((error as Error).message);
	}
	keep(env, "routing", harness, session, routing, now);
}

/** The routing kept for the session, or null when `quest` kept none, as for a session a person opened. */
export function readRouting(env: NodeJS.ProcessEnv, harness: string, session: string): Routing | null {
	const value = read(env, "routing", harness, session);
	return value === undefined ? null : parseRouting(value);
}

/** Keep the role the session says it plays, as {@link keep} does. */
export function saveRole(
	env: NodeJS.ProcessEnv,
	harness: string,
	session: string,
	role: SessionRole,
	now = Date.now(),
): void {
	keep(env, "role", harness, session, { role }, now);
}

/** The role the session recorded with `quest records route --role`, or null when it recorded none. */
export function readRole(env: NodeJS.ProcessEnv, harness: string, session: string): SessionRole | null {
	const value = read(env, "role", harness, session) as { role?: unknown } | undefined;
	if (value === undefined) return null;
	const role = SESSION_ROLES.find((each) => each === value.role);
	if (role === undefined) throw new Error(`malformed session role: ${JSON.stringify(value)}`);
	return role;
}

/**
 * Keep where the session started, replacing any earlier start. At most daily, drops each start whose transcript is
 * gone, since token-max can read a session only while its transcript remains, and one it cannot parse.
 */
export function saveStarted(
	env: NodeJS.ProcessEnv,
	harness: string,
	session: string,
	started: KeptStart,
	now = Date.now(),
): void {
	const value = parseStarted(started);
	if (value === null) throw new Error(`malformed session start: ${JSON.stringify(started)}`);
	const dir = logDirectory("started", env);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	sweepDaily(dir, now, (file) => {
		try {
			const kept = parseStarted(JSON.parse(readFileSync(file, "utf8")));
			if (kept === null || !transcriptStays(kept.transcript)) rmSync(file, { force: true });
		} catch {
			// Removed meanwhile by another writer's sweep, or unreadable JSON, which goes too.
			rmSync(file, { force: true });
		}
	});
	writeStart(env, harness, session, value);
}

function writeStart(env: NodeJS.ProcessEnv, harness: string, session: string, start: KeptStart): void {
	// Absent when it reached none, so a start that never moved keeps its first form.
	const { branches = [], ...rest } = start;
	saveText(path(env, "started", harness, session), JSON.stringify(branches.length > 0 ? { ...rest, branches } : rest));
}

/**
 * Replace the branches of the session's kept start as one step, so concurrent hooks and commands each keep theirs.
 * Returns false, keeping nothing, for a session with no kept start.
 */
function changeBranches(
	env: NodeJS.ProcessEnv,
	harness: string,
	session: string,
	change: (branches: ReachedBranch[]) => ReachedBranch[],
): boolean {
	const kept = () => parseStarted(read(env, "started", harness, session));
	// Without a start there may be no directory to hold the lock.
	if (kept() === null) return false;
	return lockedSync(`${path(env, "started", harness, session)}.lock`, "the session's start", () => {
		const start = kept();
		if (start === null) return false;
		writeStart(env, harness, session, { ...start, branches: change(start.branches ?? []) });
		return true;
	});
}

/**
 * Note that the session has `branch` checked out at `now`, so a session that moves off the branch it started on, as a
 * Codex one does when it claims a quest, still names the PR it worked on. Returns false, keeping nothing, for a
 * session with no kept start, which has no repository to name the branch in.
 */
export function reachBranch(
	env: NodeJS.ProcessEnv,
	harness: string,
	session: string,
	branch: string,
	now = Date.now(),
	pull?: string,
): boolean {
	if (branch === "") throw new Error("a reached branch needs a name");
	const taken = pull === undefined ? {} : { pull: pull.toLowerCase() };
	try {
		return changeBranches(env, harness, session, (reached) => {
			const seen = reached.find((each) => each.name === branch);
			return seen
				? reached.map((each) => (each === seen ? { ...each, last: Math.max(each.last, now), ...taken } : each))
				: [...reached, { name: branch, first: now, last: now, ...taken }];
		});
	} catch (error) {
		if (error instanceof SyntaxError) return false;
		throw error;
	}
}

/**
 * Where the session started, or null when no start hook kept it, as for one that started before Quest's hooks. A
 * start it cannot parse is null too, since a start only stands in for what token-max cannot resolve.
 */
export function readStarted(env: NodeJS.ProcessEnv, harness: string, session: string): Started | null {
	try {
		return startedFields(read(env, "started", harness, session));
	} catch (error) {
		if (error instanceof SyntaxError) return null;
		throw error;
	}
}

function startedFields(value: unknown): Started | null {
	const kept = parseStarted(value);
	if (kept === null) return null;
	const { origin, repositories, branch, branches = [] } = kept;
	return { origin, repositories, branch, ...(branches.length > 0 && { branches }) };
}

/** Whether `transcript` is still there, or, for a Codex rollout, archived to `archived_sessions`, which token-max reads too. */
export function transcriptStays(transcript: string): boolean {
	if (existsSync(transcript)) return true;
	// Either separator, since a Windows Codex records its rollout path with backslashes.
	const archived = /^(.*)[\\/]sessions[\\/](?:\d{4}[\\/]\d{2}[\\/]\d{2}[\\/])?(rollout-[^\\/]+)$/.exec(transcript);
	return archived !== null && existsSync(join(archived[1]!, "archived_sessions", archived[2]!));
}

function parseStarted(value: unknown): KeptStart | null {
	const { origin, repositories, branch, transcript, branches = [] } = (value ?? {}) as Partial<KeptStart>;
	if (
		(origin !== null && typeof origin !== "string") ||
		!Array.isArray(repositories) ||
		(origin !== null && !repositories.includes(origin)) ||
		repositories.length === 0 ||
		!repositories.every((r) => typeof r === "string" && /^[^/\s]+\/[^/\s]+$/.test(r) && r === r.toLowerCase()) ||
		(branch !== null && (typeof branch !== "string" || branch === "")) ||
		typeof transcript !== "string" ||
		transcript === "" ||
		!Array.isArray(branches) ||
		!branches.every(
			(b) =>
				typeof b?.name === "string" &&
				b.name !== "" &&
				Number.isSafeInteger(b.first) &&
				Number.isSafeInteger(b.last) &&
				b.first <= b.last &&
				(b.pull === undefined || typeof b.pull === "string"),
		) ||
		new Set(branches.map((b) => b.name)).size !== branches.length
	)
		return null;
	return { origin, repositories, branch, transcript, branches };
}

/** The one Codex or Antigravity session the environment names, or null when it names another harness's or several. */
function loneSession(env: NodeJS.ProcessEnv): { harness: string; session: string } | null {
	const named = envSessions(env);
	return named.length === 1 && named[0]!.harness !== "claude" ? named[0]! : null;
}

/**
 * Drop the PR {@link noteBranch} noted when this session took it, since a session handing the hold on leaves the work
 * to another. The command stands when this fails.
 */
export function dropTaken(pull: string, warn: (message: string) => void, env: NodeJS.ProcessEnv = process.env): void {
	const only = loneSession(env);
	if (only === null) return;
	try {
		changeBranches(env, only.harness, only.session, (reached) =>
			reached.filter((each) => each.pull !== pull.toLowerCase()),
		);
	} catch (error) {
		warn(`cannot drop ${pull} from this session's record: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/**
 * Note the branch of the PR a lone Codex or Antigravity session claimed with `quest start` or took with
 * `quest pr hold`, which neither transcript records once the session works in another worktree or a detached
 * checkout. A Claude Code transcript names each branch itself, and where the environment names sessions of several
 * harnesses, as when one started another, which one ran the command is unknown, so neither is noted. Returns whether
 * one was. The command stands when this fails, since only the session's record may then name no PR. A coordinator
 * notes none, since its session is its delegates' PRs' and not the one it took. `pull` is the URL of a PR taken, whose
 * branch may be a fork's or another repository's.
 */
export function noteBranch(
	{ branch, pull }: { branch: string; pull?: string },
	warn: (message: string) => void,
	env: NodeJS.ProcessEnv = process.env,
	now = Date.now(),
): boolean {
	const only = loneSession(env);
	if (only === null) return false;
	try {
		if (readRole(env, only.harness, only.session) === "coordinating") return false;
		return reachBranch(env, only.harness, only.session, branch, now, pull);
	} catch (error) {
		warn(`cannot note ${branch} for this session's record: ${error instanceof Error ? error.message : String(error)}`);
		return false;
	}
}

/** Keep what `routeOptions` read for the session, its routing first since only that can be refused. */
export function saveRoute(
	env: NodeJS.ProcessEnv,
	harness: string,
	session: string,
	{ routing, role }: ReturnType<typeof routeOptions>,
): void {
	if (routing !== null) saveRouting(env, harness, session, routing);
	if (role !== null) saveRole(env, harness, session, role);
}
