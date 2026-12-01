// What `quest` keeps of each session on this host for the record sender: one file per session of each kind. Its routing
// is written by `quest agent start` once the session's ID is known and by `quest review` as it queues a seat; where it
// started, by the session-start and subagent-start hooks.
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
import { homedir } from "node:os";
import { join } from "node:path";

import { type Routing, parseRouting } from "@kixel-ai/quest-core/core";

/** How long a session's state is kept: longer than any record waits for its PR to open and be resent. */
export const ROUTING_AGE = 90 * 24 * 3_600_000;

/**
 * Where a session started: the GitHub repository its checkout's origin fetches from, or null when it fetches from off
 * GitHub, as from a mirror; every one it fetches from or pushes to, as lowercase `owner/repo`; and its branch, or null
 * when detached.
 */
export interface Started {
	origin: string | null;
	repositories: string[];
	branch: string | null;
}

/** A start as kept, with the transcript whose existence keeps it. */
export interface KeptStart extends Started {
	transcript: string;
}

/** How often a new start sweeps the starts whose transcripts are gone. */
const SWEEP = 24 * 3_600_000;

type Kind = "routing" | "started";

const directory = (env: NodeJS.ProcessEnv, kind: Kind) =>
	join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "quest", kind);

const path = (env: NodeJS.ProcessEnv, kind: Kind, harness: string, session: string) =>
	join(
		directory(env, kind),
		`${createHash("sha256").update(`${harness}\0${session}`).digest("hex").slice(0, 32)}.json`,
	);

/** Write `value` as the session's state of `kind`, and drop every session's older than {@link ROUTING_AGE}. */
function save(env: NodeJS.ProcessEnv, kind: Kind, harness: string, session: string, value: unknown, now: number) {
	const dir = directory(env, kind);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	for (const name of readdirSync(dir)) {
		const each = join(dir, name);
		try {
			if (now - statSync(each).mtimeMs > ROUTING_AGE) rmSync(each, { force: true });
		} catch {
			// Removed meanwhile by another writer's sweep.
		}
	}
	const file = path(env, kind, harness, session);
	writeFileSync(`${file}.new`, JSON.stringify(value), { mode: 0o600 });
	renameSync(`${file}.new`, file);
}

/** The session's state of `kind` as parsed JSON, or null when none is kept. */
function read(env: NodeJS.ProcessEnv, kind: Kind, harness: string, session: string): unknown {
	let text: string;
	try {
		text = readFileSync(path(env, kind, harness, session), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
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
	parseRouting(routing);
	save(env, "routing", harness, session, routing, now);
}

/** The routing kept for the session, or null when `quest` kept none, as for a session a person opened. */
export function readRouting(env: NodeJS.ProcessEnv, harness: string, session: string): Routing | null {
	const value = read(env, "routing", harness, session);
	return value === null ? null : parseRouting(value);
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
	const dir = directory(env, "started");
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
	const file = path(env, "started", harness, session);
	writeFileSync(`${file}.new`, JSON.stringify(value), { mode: 0o600 });
	renameSync(`${file}.new`, file);
}

/**
 * Where the session started, or null when no start hook kept it, as for one that started before Quest's hooks. A
 * start it cannot parse is null too, since a start only stands in for what token-max cannot resolve.
 */
export function readStarted(env: NodeJS.ProcessEnv, harness: string, session: string): Started | null {
	let value: unknown;
	try {
		value = read(env, "started", harness, session);
	} catch (error) {
		if (error instanceof SyntaxError) return null;
		throw error;
	}
	const kept = parseStarted(value);
	return kept === null ? null : { origin: kept.origin, repositories: kept.repositories, branch: kept.branch };
}

/** Whether `transcript` is still there, or, for a Codex rollout, archived to `archived_sessions`, which token-max reads too. */
function transcriptStays(transcript: string): boolean {
	if (existsSync(transcript)) return true;
	const archived = /^(.*)\/sessions\/(?:\d{4}\/\d{2}\/\d{2}\/)?(rollout-[^/]+)$/.exec(transcript);
	return archived !== null && existsSync(join(archived[1]!, "archived_sessions", archived[2]!));
}

function parseStarted(value: unknown): KeptStart | null {
	const { origin, repositories, branch, transcript } = (value ?? {}) as Partial<KeptStart>;
	if (
		(origin !== null && typeof origin !== "string") ||
		!Array.isArray(repositories) ||
		(origin !== null && !repositories.includes(origin)) ||
		repositories.length === 0 ||
		!repositories.every((r) => typeof r === "string" && /^[^/\s]+\/[^/\s]+$/.test(r) && r === r.toLowerCase()) ||
		(branch !== null && (typeof branch !== "string" || branch === "")) ||
		typeof transcript !== "string" ||
		transcript === ""
	)
		return null;
	return { origin, repositories, branch, transcript };
}
