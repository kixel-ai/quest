// `quest records flush`: one run over everything this host sends Kixel Quest, started detached by whatever queues a
// session's record (the lifecycle hooks, `quest review`, `quest advise`, and agent turns), by a host's hourly timer
// where one is set up, or by hand. One flush runs per user at a time: a flush that finds another running leaves it
// its request, which the runner takes up before it ends, so no queued stop waits for an unrelated trigger.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { hostLogsPass } from "./host-logs";
import { questExecutable } from "./program";
import { type QuotaDependencies, quotaPass } from "./quota";
import { type SendDependencies, heartbeat, sendPass, stateDirectory } from "./send";

/** The least time between the records passes a turn's stop starts, since each costs a token-max run and GitHub reads. */
export const RECORDS_INTERVAL = 15 * 60_000;

const flushDirectory = (env: NodeJS.ProcessEnv) => join(stateDirectory(env), "flush");
const requestPath = (env: NodeJS.ProcessEnv) => join(flushDirectory(env), "requested");
const passedPath = (env: NodeJS.ProcessEnv) => join(flushDirectory(env), "passed");

/** What a flush reads, posts, and locks with. */
export interface FlushDependencies extends SendDependencies, Omit<QuotaDependencies, keyof SendDependencies> {
	/** Lock `path` without waiting, returning its release, or null when another process holds it. */
	lock(path: string): Promise<(() => Promise<void>) | null>;
}

/** When the last pass started, epoch ms, or null before the first. */
function lastPass(env: NodeJS.ProcessEnv): number | null {
	try {
		const at = Number(readFileSync(passedPath(env), "utf8"));
		return Number.isFinite(at) ? at : null;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/**
 * Request a flush, then run passes until no request is left, each sending the queued records and then whatever
 * heartbeat, quota sample, and host metrics are due. When another flush holds the lock, it returns at once and that
 * flush runs another pass for the request. Logs a line per thing sent or failed; returns whether every step succeeded.
 */
export async function flush(deps: FlushDependencies, log: (line: string) => void): Promise<boolean> {
	const dir = flushDirectory(deps.env);
	mkdirSync(join(stateDirectory(deps.env), "pending"), { recursive: true, mode: 0o700 });
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(requestPath(deps.env), "");
	let ok = true;
	for (;;) {
		const release = await deps.lock(join(dir, "lock"));
		if (release === null) {
			log("another flush is running, which takes up this request");
			return ok;
		}
		try {
			while (existsSync(requestPath(deps.env))) {
				rmSync(requestPath(deps.env), { force: true });
				ok = (await pass(deps, log)) && ok;
			}
		} finally {
			await release();
		}
		// A request made after the last check found the lock still held, so it is this flush's to take up.
		if (!existsSync(requestPath(deps.env))) return ok;
	}
}

/** One pass; each step's failure is logged and leaves the others to run. */
async function pass(deps: FlushDependencies, log: (line: string) => void): Promise<boolean> {
	// Stamped at the start, so the stops of turns ending during the pass start no other.
	writeFileSync(passedPath(deps.env), String(deps.now()));
	let ok = true;
	const step = async (run: () => Promise<string[]>) => {
		try {
			for (const line of await run()) log(line);
		} catch (error) {
			ok = false;
			log(error instanceof Error ? error.message : String(error));
		}
	};
	await step(async () =>
		(await sendPass(deps)).map((each) =>
			each.refused
				? `${each.endpoint} refused the token while sending ${each.records} records of ${each.repository}`
				: `sent ${each.records} records and ${each.decisions} decisions of ${each.repository} to ${each.endpoint}`,
		),
	);
	await step(async () =>
		(await heartbeat(deps)).map(
			(each) => `sent a heartbeat naming ${each.ended} ended sessions to ${each.endpoint}`,
		),
	);
	await step(() => quotaPass(deps));
	await step(() => hostLogsPass(deps));
	return ok;
}

/** Whether a turn's stop starts a flush at `now`: unless the last pass began under `RECORDS_INTERVAL` ago. */
export function flushDue(env: NodeJS.ProcessEnv, now: number): boolean {
	const last = lastPass(env);
	return last === null || now < last || now - last >= RECORDS_INTERVAL;
}

/**
 * Start `quest records flush`, from the executable `entry` names, in a process of its own, and return at once. With
 * `throttled`, as for a turn's stop, it starts none unless `flushDue`, leaving the record queued for the next trigger.
 */
export function startFlush(env: NodeJS.ProcessEnv, entry: string[], throttled: boolean): void {
	if (throttled && !flushDue(env, Date.now())) return;
	const self = questExecutable(entry);
	const child = spawn(self[0], [...self.slice(1), "records", "flush"], {
		env,
		detached: true,
		stdio: "ignore",
		windowsHide: true,
	});
	// A flush that cannot start leaves the record queued for the next trigger.
	child.once("error", () => {});
	child.unref();
}
