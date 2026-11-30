// Where `quest` keeps what it routed each session it started for, as the record sender reads it: one file per
// session, written by `quest agent start` once the session's ID is known and by `quest review` as it queues a seat.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { type Routing, parseRouting } from "@kixel-ai/quest-core/core";

/** How long a session's routing is kept: longer than any record waits for its PR to open and be resent. */
export const ROUTING_AGE = 90 * 24 * 3_600_000;

const directory = (env: NodeJS.ProcessEnv) =>
	join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "quest", "routing");

const path = (env: NodeJS.ProcessEnv, harness: string, session: string) =>
	join(directory(env), `${createHash("sha256").update(`${harness}\0${session}`).digest("hex").slice(0, 32)}.json`);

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
	const dir = directory(env);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	for (const name of readdirSync(dir)) {
		const each = join(dir, name);
		try {
			if (now - statSync(each).mtimeMs > ROUTING_AGE) rmSync(each, { force: true });
		} catch {
			// Removed meanwhile by another writer's sweep.
		}
	}
	const file = path(env, harness, session);
	writeFileSync(`${file}.new`, JSON.stringify(routing), { mode: 0o600 });
	renameSync(`${file}.new`, file);
}

/** The routing kept for the session, or null when `quest` kept none, as for a session a person opened. */
export function readRouting(env: NodeJS.ProcessEnv, harness: string, session: string): Routing | null {
	let text: string;
	try {
		text = readFileSync(path(env, harness, session), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	return parseRouting(JSON.parse(text));
}
