// Quest keeps separate files for each session's routing, where it started, and the seat it filled. The delegated
// session itself, `quest agent start`, or `quest review` writes its routing. The session-start and subagent-start hooks
// keep its start. Queueing a session `quest review` or `quest advise` started keeps its seat.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { InputError, type Routing, parseRouting } from "@kixel-ai/quest-core/core";
import { envSessions, logDirectory } from "./waits";
import { writeObject } from "./user-config";

/** How long a session's routing is kept: longer than any record waits for its PR to open and be resent. */
export const ROUTING_AGE = 90 * 24 * 3_600_000;

/** A branch a session had checked out as `HEAD`, with when it first and last saw it, epoch ms. */
export interface ReachedBranch {
	name: string;
	first: number;
	last: number;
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
export interface KeptStart extends Started {
	transcript: string;
}

/** How often a new start sweeps the starts whose transcripts are gone. */
const SWEEP = 24 * 3_600_000;

type Kind = "routing" | "started" | "seats";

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

/** Keep `routing` for the session, replacing any earlier one, and drop every session's older than {@link ROUTING_AGE}. */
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

/** Keep `value` as the session's state of `kind`, and drop every session's older than {@link ROUTING_AGE}. */
function keep(env: NodeJS.ProcessEnv, kind: Kind, harness: string, session: string, value: object, now: number): void {
	const dir = logDirectory(kind, env);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	for (const name of readdirSync(dir)) {
		const each = join(dir, name);
		try {
			if (now - statSync(each).mtimeMs > ROUTING_AGE) rmSync(each, { force: true });
		} catch {
			// Removed meanwhile by another writer's sweep.
		}
	}
	writeObject(path(env, kind, harness, session), value);
}

/** The seats `quest review` and `quest advise` start, which only read the PR they are on. */
export const SEATS = ["classifying", "reviewing", "advising"] as const;
export type SeatRole = (typeof SEATS)[number];

/** Keep that the session filled `seat`, kept as long as its routing. */
export function saveSeat(
	env: NodeJS.ProcessEnv,
	harness: string,
	session: string,
	seat: SeatRole,
	now = Date.now(),
): void {
	keep(env, "seats", harness, session, { seat }, now);
}

/** The seat kept for the session, or null for one no quest command started. */
export function readSeat(env: NodeJS.ProcessEnv, harness: string, session: string): SeatRole | null {
	const value = read(env, "seats", harness, session) as { seat?: unknown } | undefined;
	if (value === undefined) return null;
	const seat = SEATS.find((each) => each === value.seat);
	if (seat === undefined) throw new Error(`the seat kept for ${harness} session ${session} is malformed`);
	return seat;
}

/** The routing kept for the session, or null when `quest` kept none, as for a session a person opened. */
export function readRouting(env: NodeJS.ProcessEnv, harness: string, session: string): Routing | null {
	const value = read(env, "routing", harness, session);
	return value === undefined ? null : parseRouting(value);
}

/**
 * Keep where the session started, replacing any earlier start. At most daily, drops each start whose transcript is
 * gone, since `quest usage` can report a session only while its transcript remains, and one it cannot parse.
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
	const marker = join(dir, ".swept");
	let swept = 0;
	try {
		swept = statSync(marker).mtimeMs;
	} catch {
		// Never swept.
	}
	if (now - swept > SWEEP) {
		writeFileSync(marker, "");
		utimesSync(marker, now / 1000, now / 1000);
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json")) continue;
			const each = join(dir, name);
			try {
				const kept = parseStarted(JSON.parse(readFileSync(each, "utf8")));
				if (kept === null || !transcriptStays(kept.transcript)) rmSync(each, { force: true });
			} catch {
				// Removed meanwhile by another writer's sweep, or unreadable JSON, which goes too.
				rmSync(each, { force: true });
			}
		}
	}
	writeStart(env, harness, session, value);
}

function writeStart(env: NodeJS.ProcessEnv, harness: string, session: string, start: KeptStart): void {
	const file = path(env, "started", harness, session);
	// Absent when it reached none, so a start that never moved keeps its first form.
	const { branches = [], ...rest } = start;
	writeFileSync(`${file}.new`, JSON.stringify(branches.length > 0 ? { ...rest, branches } : rest), { mode: 0o600 });
	renameSync(`${file}.new`, file);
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
): boolean {
	if (branch === "") throw new Error("a reached branch needs a name");
	let kept: KeptStart | null;
	try {
		kept = parseStarted(read(env, "started", harness, session));
	} catch (error) {
		if (error instanceof SyntaxError) return false;
		throw error;
	}
	if (kept === null) return false;
	const reached = kept.branches ?? [];
	const seen = reached.find((each) => each.name === branch);
	const branches = seen
		? reached.map((each) => (each === seen ? { ...each, last: Math.max(each.last, now) } : each))
		: [...reached, { name: branch, first: now, last: now }];
	writeStart(env, harness, session, { ...kept, branches });
	return true;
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

/** What a host kept of the sessions a usage report asked for: where each started and what it was routed for. */
export interface RemoteState {
	started: (harness: string, session: string) => Started | null;
	routing: (harness: string, session: string) => Routing | null;
}

/** Read only the starts and routing requested by a usage report, in one SSH call to their host. */
export function readRemoteState(host: string, sessions: { harness: string; id: string }[]): RemoteState {
	const files = [...new Set(sessions.map(({ harness, id }) => stateFile(harness, id)))];
	const header = "quest-starts";
	// A single command line lets non-POSIX login shells pass the script to sh. Base64 keeps file bytes out of the framing.
	// Each name gets two frames, its start then its routing.
	const command = `sh -c 'state=\${XDG_STATE_HOME:-$HOME/.local/state}/quest;
printf "${header}\\000" || exit 1;
while IFS= read -r name; do
  for kind in started routing; do
    file="$state/$kind/$name";
    if [ -e "$file" ]; then
      [ -f "$file" ] && base64 < "$file" || exit 1;
    fi;
    printf "\\000" || exit 1;
  done;
done'`.replaceAll("\n", " ");
	const result = spawnSync(
		"ssh",
		[
			"-T",
			"-x",
			"-a",
			"-o",
			"BatchMode=yes",
			"-o",
			"ClearAllForwardings=yes",
			"-o",
			"PermitLocalCommand=no",
			"-o",
			"RemoteCommand=none",
			"-o",
			"StdinNull=no",
			"-o",
			"ForkAfterAuthentication=no",
			"-o",
			"ControlPersist=no",
			"--",
			host,
			command,
		],
		{ input: files.join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 30 },
	);
	const failure = `Cannot read session starts and routing on SSH host ${JSON.stringify(host)}`;
	if (result.error) throw new Error(`${failure}: ${result.error.message}`, { cause: result.error });
	if (result.status !== 0) {
		const stderr = result.stderr.trim().slice(0, 1000);
		throw new Error(
			`${failure}: ssh exited ${result.signal ?? result.status}${stderr ? `: ${JSON.stringify(stderr)}` : ""}`,
		);
	}
	// A login shell may print to stdout before it starts the command.
	const marker = `${header}\0`;
	const at = result.stdout.indexOf(marker);
	if (at === -1) throw new Error(`${failure}: missing response header`);
	const frames = result.stdout.slice(at + marker.length).split("\0", 2 * files.length + 2);
	if (frames.pop() !== "" || frames.length !== 2 * files.length) throw new Error(`${failure}: incomplete response`);
	const starts = new Map<string, Started>();
	const routings = new Map<string, Routing>();
	for (const [index, bytes] of frames.entries()) {
		if (bytes === "") continue;
		const file = files[index >> 1]!;
		const text = Buffer.from(bytes, "base64").toString("utf8");
		if (index % 2 === 1) {
			// A host on another quest version may keep routing this one cannot parse; skip it, as a bad start is. Both
			// calls are pure parses, so anything they throw is the file's fault.
			try {
				routings.set(file, parseRouting(JSON.parse(text)));
			} catch {}
			continue;
		}
		try {
			const start = startedFields(JSON.parse(text));
			if (start !== null) starts.set(file, start);
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
		}
	}
	return {
		started: (harness, session) => starts.get(stateFile(harness, session)) ?? null,
		routing: (harness, session) => routings.get(stateFile(harness, session)) ?? null,
	};
}

function startedFields(value: unknown): Started | null {
	const kept = parseStarted(value);
	if (kept === null) return null;
	const { origin, repositories, branch, branches = [] } = kept;
	return { origin, repositories, branch, ...(branches.length > 0 && { branches }) };
}

/** Whether `transcript` is still there, or, for a Codex rollout, archived to `archived_sessions`, which token-max reads too. */
function transcriptStays(transcript: string): boolean {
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
				b.first <= b.last,
		) ||
		new Set(branches.map((b) => b.name)).size !== branches.length
	)
		return null;
	return { origin, repositories, branch, transcript, branches };
}

/**
 * Note a claimed branch for the Codex session running `quest start`, which a Codex rollout never records once it
 * starts working in the claim's worktree. A Claude Code transcript names each branch itself, and where the
 * environment names sessions of both harnesses, as when one started the other, which one claimed is unknown, so
 * only a lone Codex session is noted. Returns whether one was.
 */
export function noteClaim(env: NodeJS.ProcessEnv, branch: string, now = Date.now()): boolean {
	const named = envSessions(env);
	const [only] = named;
	if (named.length !== 1 || only!.harness !== "codex") return false;
	return reachBranch(env, "codex", only!.session, branch, now);
}
