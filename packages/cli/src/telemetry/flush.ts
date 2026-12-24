// One background scheduler per user coalesces requests from hooks, waiting out the interval between passes. A flush
// run by hand or from a timer makes at most one pass, so new requests never hold its caller. It takes only the pass
// lock: a hook's scheduler that found the scheduler lock held would leave it a request it never takes up. It starts no
// scheduler either, since systemd kills whatever a oneshot service leaves in its cgroup. A failed group waits for
// another trigger after its backoff.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { flushHolds } from "../pr/hold-owners";
import { flushReviews } from "../review/queue";
import { questExecutable } from "../sys/program";
import { runawaySessionSignal } from "./health";
import { hostLogsPass } from "./host-logs";
import { type QuotaDependencies, quotaPass } from "./quota";
import { repriceIncomplete } from "./reprice";
import { type Missing, resendLines, resendMissing } from "./resend";
import {
	flushRequest,
	heartbeat,
	requestFlush,
	type SendDependencies,
	sendPass,
	stateDirectory,
	writeFailure,
} from "./send";

/**
 * The least time between the starts of scheduled passes, since each costs a token-max run and GitHub reads: at most four an
 * hour, and a queued record waits no longer than this for its pass.
 */
export const RECORDS_INTERVAL = 15 * 60_000;

const flushDirectory = (env: NodeJS.ProcessEnv) => join(stateDirectory(env), "flush");
const passLock = (env: NodeJS.ProcessEnv) => join(flushDirectory(env), "lock");
const passedPath = (env: NodeJS.ProcessEnv) => join(flushDirectory(env), "passed");
/** What a manual pass does first. */
export interface Backfill {
	/** Price stored incomplete records again, from `since`, epoch ms, or all of them. */
	reprice?: { since: number | null };
	/** Queue the sessions the store never received. */
	resend?: Missing;
	/** Start a detached scheduler for any resends requested by the pass. */
	followUp(): void;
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
	// A clock set back never holds passes off for good.
	return last === null || last > now ? now : last + RECORDS_INTERVAL;
}

/** Run at most one pass: now if one is due, or with a manual backfill whether or not one is. */
export function flush(deps: FlushDependencies, log: (line: string) => void, backfill?: Backfill): Promise<boolean> {
	return recordingFailure(deps, async () => {
		if (!backfill) return await duePass(deps, log);
		const ok = await lockedPass(deps, log, backfill);
		if (existsSync(flushRequest(deps.env))) backfill.followUp();
		return ok;
	});
}

/** Run passes, an interval apart, until no request calls for another, unless another scheduler is running. */
export function schedule(deps: FlushDependencies, log: (line: string) => void): Promise<boolean> {
	return recordingFailure(deps, () => run(deps, log));
}

/** Leave a failure outside a pass's steps for the next stop hook to say. */
async function recordingFailure(deps: FlushDependencies, work: () => Promise<boolean>): Promise<boolean> {
	try {
		for (const dir of [join(stateDirectory(deps.env), "pending"), flushDirectory(deps.env)])
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		return await work();
	} catch (error) {
		writeFailure(
			deps.env,
			`a records flush failed, so queued records wait: ${error instanceof Error ? error.message : String(error)}`,
		);
		throw error;
	}
}

/** Pass if one is due and none is running, never waiting; otherwise leave the request for a later flush. */
async function duePass(deps: FlushDependencies, log: (line: string) => void): Promise<boolean> {
	requestFlush(deps.env);
	const release = await deps.lock(passLock(deps.env));
	if (release === null) {
		log("another flush is sending, so this one leaves its request for a later flush");
		return true;
	}
	try {
		const at = nextPass(deps);
		// Another pass took up the request before the lock was ours.
		if (at === null) return true;
		if (at > deps.now()) {
			log(`the next pass is due at ${new Date(at).toISOString()}, so this request waits for a later flush`);
			return true;
		}
		return await pass(deps, log);
	} finally {
		await release();
	}
}

async function run(deps: FlushDependencies, log: (line: string) => void): Promise<boolean> {
	const dir = flushDirectory(deps.env);
	requestFlush(deps.env);
	let ok = true;
	for (;;) {
		const release = await deps.lock(join(dir, "scheduler.lock"));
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
				ok = (await lockedPass(deps, log)) && ok;
			}
		} finally {
			await release();
		}
		// A request made after the last check found the lock still held, so it is this flush's to take up.
		if (!existsSync(flushRequest(deps.env))) return ok;
	}
}

// Keep the original lock for passes so an older running flush also excludes writers. Back off because each
// acquisition starts a helper process (PowerShell on Windows).
async function lockedPass(deps: FlushDependencies, log: (line: string) => void, backfill?: Backfill): Promise<boolean> {
	const path = passLock(deps.env);
	for (let delay = 250; ; delay = Math.min(delay * 2, 5000)) {
		const release = await deps.lock(path);
		if (!release) {
			if (delay === 250) log("waiting for another flush to release the pass lock");
			await deps.sleep(delay);
			continue;
		}
		try {
			// A manual pass may have drained the request or moved its deadline while we waited.
			if (!backfill) {
				const at = nextPass(deps);
				if (at === null || at > deps.now()) return true;
			}
			return await pass(deps, log, backfill);
		} finally {
			await release();
		}
	}
}

/** Each step's failure leaves the others to run. */
async function pass(deps: FlushDependencies, log: (line: string) => void, backfill?: Backfill): Promise<boolean> {
	let ok = true;
	const step = async (run: () => Promise<string[]>) => {
		try {
			for (const line of await run()) log(line);
		} catch (error) {
			ok = false;
			log(error instanceof Error ? error.message : String(error));
		}
	};
	const { reprice, resend } = backfill ?? {};
	if (resend) await step(async () => resendLines(await resendMissing(deps, resend), false));
	if (reprice) {
		await step(async () => {
			const done = await repriceIncomplete(deps, reprice.since);
			if (done.unread.length) ok = false;
			return [
				`${done.stored} incomplete session records are stored, ${done.local} with transcripts here: ` +
					`sent ${done.sent} priced afresh, ${done.exact} now exact`,
				...done.unread.map((line) => `left as stored: ${line}`),
			];
		});
	}
	// Leave queued stops visible throughout a potentially long backfill, even if its caller is killed.
	writeFileSync(passedPath(deps.env), String(deps.now()));
	rmSync(flushRequest(deps.env), { force: true });
	await step(() => flushHolds(deps));
	await step(() => flushReviews(deps));
	await step(async () =>
		(await sendPass(deps)).map((each) =>
			each.refused
				? `${each.endpoint} refused the token while sending ${each.records} records of ${each.repository}`
				: `sent ${each.records} records and ${each.decisions} decisions of ${each.repository} to ${each.endpoint}`,
		),
	);
	await step(async () =>
		(await heartbeat(deps)).map((each) => `sent a heartbeat naming ${each.ended} ended sessions to ${each.endpoint}`),
	);
	await step(() => quotaPass(deps));
	await step(() => hostLogsPass(deps));
	// Refresh the local runaway-session snapshot for Stop-hook rotation notices without affecting flush status.
	await runawaySessionSignal(deps.env, deps.fetch, deps.now()).catch(() => null);
	return ok;
}

/** Start the scheduler, from the executable `entry` names, in a process of its own, and return at once. */
export function startFlush(env: NodeJS.ProcessEnv, entry: string[]): void {
	const self = questExecutable(entry);
	const child = spawn(self[0], [...self.slice(1), "records", "flush", "--schedule"], {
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
