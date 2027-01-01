import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { digest, readObject, writeObject } from "../sys/user-config";
import { recordBackoffPrefix, stateDirectory } from "./queue";
import type { SendDependencies } from "./send";

export type Lane = "fresh" | "reprice";

/** A failing group's first wait, doubled on each failure after. */
export const BACKOFF_START = 60_000;

/** The longest a failing group waits between tries. */
const MAX_BACKOFF = 6 * 3_600_000;

/** A failing group's consecutive failures and the instant it may next be tried. */
interface Backoff {
	failures: number;
	next: number;
}

// Prefix record backoffs by destination so a refused token releases both lanes, even for groups
// we have not visited yet. Review uploads have their own independent keys in the same directory.
type BackoffKey = string | { url: string; lane: Lane; id: string };

const backoffPath = (env: NodeJS.ProcessEnv, key: BackoffKey) =>
	join(
		stateDirectory(env),
		"backoff",
		typeof key === "string" ? digest(key) : `${recordBackoffPrefix(key.url)}${key.lane}.${digest(key.id)}`,
	);

/** A group's backoff, or null without one. */
export const readBackoff = (env: NodeJS.ProcessEnv, id: BackoffKey): Backoff | null => backoffAt(backoffPath(env, id));

/** When the first group still backing off at `now` may be tried again, epoch ms, or null when none is. */
export function nextRetry(env: NodeJS.ProcessEnv, now: number): number | null {
	const dir = join(stateDirectory(env), "backoff");
	if (!existsSync(dir)) return null;
	const later = readdirSync(dir)
		.map((name) => backoffAt(join(dir, name))?.next ?? 0)
		.filter((next) => next > now);
	return later.length > 0 ? Math.min(...later) : null;
}

function backoffAt(path: string): Backoff | null {
	const value = readObject(path);
	if (Object.keys(value).length === 0) return null;
	if (!Number.isSafeInteger(value.failures) || !Number.isFinite(value.next))
		throw new Error(`${path} holds no backoff`);
	return value as unknown as Backoff;
}

/**
 * Record another failure of group `id`, doubling its wait from one interval up to `MAX_BACKOFF`, so a rejection that
 * resending cannot fix, such as a store refusing a newer record, costs a pass a few times a day while its records
 * stay queued. Returns the backoff deadline.
 */
export function backOff(deps: Pick<SendDependencies, "env" | "now" | "interval">, id: BackoffKey): number {
	const failures = (readBackoff(deps.env, id)?.failures ?? 0) + 1;
	const next = deps.now() + Math.min(deps.interval * 2 ** Math.min(failures - 1, 30), MAX_BACKOFF);
	writeObject(backoffPath(deps.env, id), { failures, next } satisfies Backoff);
	return next;
}

export function clearBackoff(env: NodeJS.ProcessEnv, id: BackoffKey): void {
	rmSync(backoffPath(env, id), { force: true });
}
