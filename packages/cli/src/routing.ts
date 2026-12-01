// What `quest` keeps of each session on this host for the record sender: one file per session of each kind. Its routing
// is written by `quest agent start` once the session's ID is known and by `quest review` as it queues a seat; where it
// started, by the session-start hook.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { type Routing, parseRouting } from "@kixel-ai/quest-core/core";

/** How long a session's state is kept: longer than any record waits for its PR to open and be resent. */
export const ROUTING_AGE = 90 * 24 * 3_600_000;

/** Where a session started: its checkout's GitHub repositories as lowercase `owner/repo`, and its branch, or null when detached. */
export interface Started {
	repositories: string[];
	branch: string | null;
}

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

/** Keep where the session started, replacing any earlier start, and drop every session's older than {@link ROUTING_AGE}. */
export function saveStarted(
	env: NodeJS.ProcessEnv,
	harness: string,
	session: string,
	started: Started,
	now = Date.now(),
): void {
	save(env, "started", harness, session, parseStarted(started), now);
}

/** Where the session started, or null when no start hook kept it, as for one that started before Quest's hooks. */
export function readStarted(env: NodeJS.ProcessEnv, harness: string, session: string): Started | null {
	const value = read(env, "started", harness, session);
	return value === null ? null : parseStarted(value);
}

function parseStarted(value: unknown): Started {
	const { repositories, branch } = (value ?? {}) as Partial<Started>;
	if (
		!Array.isArray(repositories) ||
		repositories.length === 0 ||
		!repositories.every((r) => typeof r === "string" && /^[^/\s]+\/[^/\s]+$/.test(r) && r === r.toLowerCase()) ||
		(branch !== null && (typeof branch !== "string" || branch === ""))
	)
		throw new Error(`malformed session start: ${JSON.stringify(value)}`);
	return { repositories, branch };
}
