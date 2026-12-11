// `quest records flush`: one run over everything this host sends Kixel Quest, started detached by whatever queues a
// session's record (the lifecycle hooks, `quest review`, `quest advise`, and agent turns), by a host's hourly timer
// where one is set up, or by hand. One flush runs per user at a time, and its passes start at least `RECORDS_INTERVAL`
// apart: a flush that finds another running leaves it its request, and the runner stays until no request or failing
// group's retry is left, so no queued stop waits for an unrelated trigger.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { hostLogsPass } from "./host-logs";
import { questExecutable } from "./program";
import { type QuotaDependencies, quotaPass } from "./quota";
import {
	type SendDependencies,
	flushRequest,
	heartbeat,
	nextRetry,
	requestFlush,
	sendPass,
	stateDirectory,
	writeFailure,
} from "./send";

/**
 * The least time between the starts of two passes, since each costs a token-max run and GitHub reads: at most four an
 * hour, and a queued record waits no longer than this for its pass.
 */
export const RECORDS_INTERVAL = 15 * 60_000;

const flushDirectory = (env: NodeJS.ProcessEnv) => join(stateDirectory(env), "flush");
const passedPath = (env: NodeJS.ProcessEnv) => join(flushDirectory(env), "passed");

/** What a flush reads, posts, locks, and waits with. */
export interface FlushDependencies extends SendDependencies, Omit<QuotaDependencies, keyof SendDependencies> {
	/** Lock `path` without waiting, returning its release, or null when another process holds it. */
	lock(path: string): Promise<(() => Promise<void>) | null>;
	sleep(ms: number): Promise<void>;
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
 * When the next pass is due, epoch ms: `RECORDS_INTERVAL` after the last began, once a request calls for one, or once a
 * group that failed since then may be tried again, whichever is later; null when nothing calls for one.
 */
function nextPass(deps: FlushDependencies): number | null {
	const now = deps.now();
	const last = lastPass(deps.env);
	// A clock set back never holds passes off for good.
	const earliest = last === null || last > now ? now : last + RECORDS_INTERVAL;
	if (existsSync(flushRequest(deps.env))) return earliest;
	const retry = last === null ? null : nextRetry(deps.env, last);
	return retry === null ? null : Math.max(earliest, retry);
}

/**
 * Request a flush, then run passes until nothing calls for another, each sending the queued records and then whatever
 * heartbeat, quota sample, and host metrics are due. When another flush holds the lock, it returns at once and that
 * flush runs another pass for the request. Logs a line per thing sent, failed, or waited for; returns whether every
 * step succeeded. A failure outside a step is also left for the next stop hook to say, since a flush a hook started
 * has no output.
 */
export async function flush(deps: FlushDependencies, log: (line: string) => void): Promise<boolean> {
	try {
		return await run(deps, log);
	} catch (error) {
		writeFailure(
			deps.env,
			`a records flush failed, so queued records wait: ${error instanceof Error ? error.message : String(error)}`,
		);
		throw error;
	}
}

async function run(deps: FlushDependencies, log: (line: string) => void): Promise<boolean> {
	const dir = flushDirectory(deps.env);
	mkdirSync(join(stateDirectory(deps.env), "pending"), { recursive: true, mode: 0o700 });
	requestFlush(deps.env);
	let ok = true;
	for (;;) {
		const release = await deps.lock(join(dir, "lock"));
		if (release === null) {
			log("another flush is running, which takes up this request");
			return ok;
		}
		try {
			for (let at = nextPass(deps); at !== null; at = nextPass(deps)) {
				const now = deps.now();
				if (at > now) {
					// In steps no longer than the interval, so a request made while waiting on a distant retry is
					// still taken up within it.
					const until = Math.min(at, now + RECORDS_INTERVAL);
					log(`waiting until ${new Date(until).toISOString()} for the next pass`);
					await deps.sleep(until - now);
					continue;
				}
				rmSync(flushRequest(deps.env), { force: true });
				ok = (await pass(deps, log)) && ok;
			}
		} finally {
			await release();
		}
		// A request made after the last check found the lock still held, so it is this flush's to take up.
		if (!existsSync(flushRequest(deps.env))) return ok;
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

/** Start `quest records flush`, from the executable `entry` names, in a process of its own, and return at once. */
export function startFlush(env: NodeJS.ProcessEnv, entry: string[]): void {
	const self = questExecutable(entry);
	const child = spawn(self[0], [...self.slice(1), "records", "flush"], {
		// Away from the session's checkout, so a long flush never holds a worktree being removed.
		cwd: homedir(),
		env,
		detached: true,
		stdio: "ignore",
		windowsHide: true,
	});
	// A flush that cannot start leaves its request for the next trigger.
	child.once("error", () => {});
	child.unref();
}
