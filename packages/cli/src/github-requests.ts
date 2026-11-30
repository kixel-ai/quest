import {
	appendFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { QUOTA_AGE, QUOTA_REQUEST_LIMIT } from "@kixel-ai/quest-core/core";

export const REQUEST_HOUR = 3_600_000;

const directory = (env: NodeJS.ProcessEnv) =>
	join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "quest", "github-requests");

function observe(dir: string, at: number): number {
	const marker = join(dir, "started");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (!existsSync(marker)) {
		const staged = join(dir, `started.${process.pid}.new`);
		writeFileSync(staged, String(at), { mode: 0o600 });
		try {
			linkSync(staged, marker);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		} finally {
			rmSync(staged, { force: true });
		}
	}
	return Number.parseInt(readFileSync(marker, "utf8"));
}

/** Count API attempts at the transport boundary, where retries and conditional requests each reach GitHub. */
export function countGitHubRequests(
	fetch: typeof globalThis.fetch,
	env: NodeJS.ProcessEnv,
	now: () => number,
	warn: (message: string) => void,
): typeof globalThis.fetch {
	const dir = directory(env);
	let lastHour: number | undefined;
	let warned = false;
	return ((input, init) => {
		try {
			const at = now();
			const hour = Math.floor(at / REQUEST_HOUR);
			const path = join(dir, String(hour));
			if (lastHour !== hour) {
				observe(dir, at);
				if (!existsSync(path)) {
					for (const name of readdirSync(dir)) {
						if (/^\d+$/.test(name) && Number(name) < hour - QUOTA_AGE / REQUEST_HOUR)
							rmSync(join(dir, name), { force: true });
					}
				}
				lastHour = hour;
			}
			// One byte with O_APPEND lets concurrent CLI processes increment without a read-modify-write race.
			appendFileSync(path, ".", { mode: 0o600 });
		} catch (error) {
			if (!warned)
				warn(`could not count GitHub requests: ${error instanceof Error ? error.message : String(error)}`);
			warned = true;
		}
		return fetch(input, init);
	}) as typeof globalThis.fetch;
}

/** Read the completed clock hour before the sample time in epoch milliseconds. */
export function previousGitHubRequests(
	env: NodeJS.ProcessEnv,
	at: number,
): { requests: number; partial?: true } | undefined {
	const dir = directory(env);
	const hour = Math.floor(at / REQUEST_HOUR) - 1;
	const started = observe(dir, at);
	const bytes = statSync(join(dir, String(hour)), { throwIfNoEntry: false })?.size ?? 0;
	const requests = Math.min(bytes, QUOTA_REQUEST_LIMIT);
	if (started <= hour * REQUEST_HOUR) return { requests };
	return requests > 0 ? { requests, partial: true } : undefined;
}
