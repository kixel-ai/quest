// One file per routed session, written by the delegated session itself, `quest agent start`, or `quest review`.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { InputError, type Routing, parseRouting } from "@kixel-ai/quest-core/core";
import { logDirectory } from "./waits";
import { writeObject } from "./user-config";

/** How long a session's routing is kept: longer than any record waits for its PR to open and be resent. */
export const ROUTING_AGE = 90 * 24 * 3_600_000;

const directory = (env: NodeJS.ProcessEnv) => logDirectory("routing", env);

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
	try {
		parseRouting(routing);
	} catch (error) {
		throw new InputError((error as Error).message);
	}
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
	writeObject(path(env, harness, session), routing);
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
