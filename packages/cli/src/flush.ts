// `quest records flush`: one run over everything this host sends Kixel Quest, started detached by whatever queues a
// session's record (the lifecycle hooks, `quest review`, `quest advise`, and agent turns), by a host's hourly timer
// where one is set up, or by hand. One flush runs per user at a time, and its passes start at least `RECORDS_INTERVAL`
// apart: a flush that finds another running leaves it its request, and the runner stays until no request is left, so no
// queued stop waits for an unrelated trigger. A failing group is not waited for: it is tried again by the next flush a
// trigger or timer starts after its backoff, so a holder lives at most an interval past the last request.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { hostLogsPass } from "./host-logs";
import { questExecutable } from "./program";
import { type QuotaDependencies, quotaPass } from "./quota";
import { repriceIncomplete } from "./reprice";
import {
	type SendDependencies,
	flushRequest,
	heartbeat,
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
const repricePath = (env: NodeJS.ProcessEnv) => join(flushDirectory(env), "reprice");
const repricedPath = (env: NodeJS.ProcessEnv) => join(flushDirectory(env), "repriced");

/** How often `quest records flush --reprice-incomplete` looks for the running flush's result. */
const REPRICE_POLL = 5_000;

/** A backfill asked for by hand: its cutoff (epoch ms, or every stored record), and the telemetry URL it was asked for. */
interface RepriceRequest {
	since: number | null;
	url: string;
}

/** A backfill's outcome, for the command that asked for it to print: whether it succeeded, its lines, and its runner. */
interface RepriceResult {
	ok: boolean;
	lines: string[];
	pid: number;
}

/** Read and remove the JSON object at `path`, or undefined when there is none. */
function take(path: string): Record<string, unknown> | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	// Removed before it is acted on, so a failing backfill is not retried on every pass.
	rmSync(path, { force: true });
	return JSON.parse(text) as Record<string, unknown>;
}

function takeReprice(env: NodeJS.ProcessEnv): RepriceRequest | undefined {
	const value = take(repricePath(env));
	if (value === undefined) return undefined;
	const { since, url } = value;
	if ((since !== null && typeof since !== "number") || typeof url !== "string")
		throw new Error(`${repricePath(env)} holds no reprice request`);
	return { since, url };
}

function takeRepriced(env: NodeJS.ProcessEnv): RepriceResult | undefined {
	const value = take(repricedPath(env));
	if (value === undefined) return undefined;
	const { ok, lines, pid } = value;
	if (typeof ok !== "boolean" || !Array.isArray(lines) || typeof pid !== "number")
		throw new Error(`${repricedPath(env)} holds no reprice result`);
	return { ok, lines: lines.map(String), pid };
}

/**
 * `quest records flush --reprice-incomplete`: flush, with the backfill `request` asks for as the first step of the next
 * pass, which starts at once. When another flush holds the lock, that flush runs it at its next pass, and this waits
 * for its result. Logs the backfill's lines either way; returns whether it and the flush succeeded.
 */
export async function repriceFlush(
	deps: FlushDependencies,
	log: (line: string) => void,
	request: RepriceRequest,
): Promise<boolean> {
	mkdirSync(flushDirectory(deps.env), { recursive: true, mode: 0o700 });
	rmSync(repricedPath(deps.env), { force: true });
	writeFileSync(repricePath(deps.env), JSON.stringify(request satisfies RepriceRequest));
	const ok = await flush(deps, log);
	let done = takeRepriced(deps.env);
	if (done === undefined) log("waiting for the running flush's next pass to run the backfill");
	while (done === undefined) {
		await deps.sleep(REPRICE_POLL);
		done = takeRepriced(deps.env);
	}
	if (done.pid !== process.pid) for (const line of done.lines) log(line);
	return ok && done.ok;
}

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
 * When the next pass is due, epoch ms: `RECORDS_INTERVAL` after the last began, or null when no request calls for one.
 */
function nextPass(deps: FlushDependencies): number | null {
	if (!existsSync(flushRequest(deps.env))) return null;
	const now = deps.now();
	const last = lastPass(deps.env);
	// A clock set back never holds passes off for good, and a backfill asked for by hand waits for no interval.
	return last === null || last > now || existsSync(repricePath(deps.env)) ? now : last + RECORDS_INTERVAL;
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
					log(`waiting until ${new Date(at).toISOString()} for the next pass`);
					await deps.sleep(at - now);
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

/**
 * One pass; each step's failure is logged and leaves the others to run. A reprice asked for runs first, so no other
 * pass sends a session's newer record between its read and its resend, and the pass's own sends land after it.
 */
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
	await step(async () => {
		const request = takeReprice(deps.env);
		if (request === undefined) return [];
		let result: RepriceResult;
		try {
			const done = await repriceIncomplete(deps, request.since, request.url);
			result = {
				ok: done.unread.length === 0,
				lines: [
					`${done.stored} incomplete session records are stored, ${done.local} with transcripts here: ` +
						`sent ${done.sent} priced afresh, ${done.exact} now exact`,
					...done.unread.map((line) => `left as stored: ${line}`),
				],
				pid: process.pid,
			};
		} catch (error) {
			result = { ok: false, lines: [error instanceof Error ? error.message : String(error)], pid: process.pid };
		}
		writeFileSync(repricedPath(deps.env), JSON.stringify(result));
		if (!result.ok) ok = false;
		return result.lines;
	});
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
