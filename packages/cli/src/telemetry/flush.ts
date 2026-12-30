// One background scheduler per user coalesces requests from hooks, waiting out the interval between passes. A flush
// run by hand or from a timer makes at most one pass, so new requests never hold its caller. It takes only the pass
// lock: a hook's scheduler that found the scheduler lock held would leave it a request it never takes up. It starts no
// scheduler either, since systemd kills whatever a oneshot service leaves in its cgroup. A failed group waits for
// another trigger after its backoff.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { flushHolds } from "../pr/hold-owners";
import { logDirectory } from "../pr/waits";
import { flushReviews } from "../review/queue";
import { routingSweepDue, sweepRoutingState } from "../review/routing";
import { discoveryEnv, gitAsync } from "../sys/git";
import { Interrupted } from "../sys/interrupt";
import { commandEnvironment } from "../sys/program";
import { removeSqliteLegacyAsides } from "../sys/sqlite-caches";
import { saveText } from "../sys/state-io";
import { runawaySessionSignal } from "./health";
import { hostLogsPass } from "./host-logs";
import { flushRequest, requestFlush, stateDirectory, writeFailure } from "./queue";
import { staleRelease } from "./release";
import { heartbeat, nextRetry, type SendDependencies, sendPass } from "./send";
import { RECORDS_INTERVAL } from "./start-flush";

const MAINTENANCE_INTERVAL = 24 * 60 * 60_000;

const flushDirectory = (env: NodeJS.ProcessEnv) => join(stateDirectory(env), "flush");
const passLock = (env: NodeJS.ProcessEnv) => join(flushDirectory(env), "lock");
const heartbeatLock = (env: NodeJS.ProcessEnv) => join(flushDirectory(env), "heartbeat.lock");
const passedPath = (env: NodeJS.ProcessEnv) => join(flushDirectory(env), "passed");

/**
 * Present when the last completed pass left something unsent, by a failed step or a group still backing off, so a flush
 * run by hand retries without waiting out the interval. The scheduler still waits, since hooks can request passes
 * without end.
 */
const failedPath = (env: NodeJS.ProcessEnv) => join(flushDirectory(env), "failed");

/** The request a running pass took up, removed once it completes, so one killed midway leaves it for the next flush. */
const passingPath = (env: NodeJS.ProcessEnv) => join(flushDirectory(env), "passing");
const maintenancePath = (env: NodeJS.ProcessEnv) => join(flushDirectory(env), "maintenance.json");

/** What a flush reads, posts, locks, and waits with. */
export interface FlushDependencies extends SendDependencies {
	/** The name this host's series is filed under. */
	host: string;
	/** Lock `path` without waiting, returning its release, or null when another process holds it. */
	lock(path: string): Promise<(() => Promise<void>) | null>;
	sleep(ms: number): Promise<void>;
}

/** When the last completed pass started, epoch ms, or null before the first. */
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
 * When the next pass is due, epoch ms: `RECORDS_INTERVAL` after the last completed one began, or null when no request calls for one.
 */
function nextPass(deps: FlushDependencies): number | null {
	if (!existsSync(flushRequest(deps.env)) && !existsSync(passingPath(deps.env))) return null;
	const now = deps.now();
	const last = lastPass(deps.env);
	// A clock set back never holds passes off for good.
	return last === null || last > now ? now : last + RECORDS_INTERVAL;
}

/** Run at most one pass, now if one is due. */
export function flush(deps: FlushDependencies, log: (line: string) => void): Promise<boolean> {
	return recordingFailure(deps, log, (maintenance) => duePass(deps, log, maintenance));
}

/** Run passes, an interval apart, until no request calls for another, unless another scheduler is running. */
export function schedule(deps: FlushDependencies, log: (line: string) => void): Promise<boolean> {
	return recordingFailure(deps, log, (maintenance) => run(deps, log, maintenance));
}

/** Leave a failure outside a pass's steps for the next stop hook to say, and wait out the maintenance `work` started. */
async function recordingFailure(
	deps: FlushDependencies,
	log: (line: string) => void,
	work: (maintenance: Maintenance) => Promise<boolean>,
): Promise<boolean> {
	const maintenance = new Maintenance(log);
	try {
		for (const dir of [join(stateDirectory(deps.env), "pending"), flushDirectory(deps.env)])
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		return await work(maintenance);
	} catch (error) {
		if (error instanceof Interrupted) throw error;
		writeFailure(
			deps.env,
			`a records flush failed, so queued records wait: ${error instanceof Error ? error.message : String(error)}`,
		);
		throw error;
	} finally {
		await maintenance.finish();
	}
}

/**
 * Pass if one is due, or the last one failed, and none is running, never waiting; otherwise leave the request for a
 * later flush.
 */
async function duePass(
	deps: FlushDependencies,
	log: (line: string) => void,
	maintenance: Maintenance,
): Promise<boolean> {
	requestFlush(deps.env);
	const release = await deps.lock(passLock(deps.env));
	if (release === null) {
		log("another flush is sending, so this one leaves its request for a later flush");
		return heartbeatPass(deps, log);
	}
	let released = false;
	const unlock = async () => {
		if (released) return;
		released = true;
		await release();
	};
	try {
		const at = nextPass(deps);
		// Another pass took up the request before the lock was ours.
		if (at === null) {
			await unlock();
			return heartbeatPass(deps, log);
		}
		if (at > deps.now() && !existsSync(failedPath(deps.env))) {
			log(`the next pass is due at ${new Date(at).toISOString()}, so this request waits for a later flush`);
			await unlock();
			return heartbeatPass(deps, log);
		}
		return await pass(deps, log, maintenance);
	} finally {
		await unlock();
	}
}

/** Send a due heartbeat without waiting for the records pass lock. */
async function heartbeatPass(deps: FlushDependencies, log: (line: string) => void): Promise<boolean> {
	const release = await deps.lock(heartbeatLock(deps.env));
	if (release === null) return true;
	try {
		try {
			for (const each of await heartbeat(deps))
				log(`sent a heartbeat naming ${each.ended} ended sessions to ${each.endpoint}`);
			return true;
		} catch (error) {
			if (error instanceof Interrupted) throw error;
			log(error instanceof Error ? error.message : String(error));
			return false;
		}
	} finally {
		await release();
	}
}

async function run(deps: FlushDependencies, log: (line: string) => void, maintenance: Maintenance): Promise<boolean> {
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
				const passed = await withPassLock(deps, log, async () => {
					// A pass run by hand may have drained the request or moved its deadline while this waited.
					const due = nextPass(deps);
					return due === null || due > deps.now() || (await pass(deps, log, maintenance));
				});
				ok = passed && ok;
			}
		} finally {
			await release();
		}
		// A request made after the last check found the lock still held, so it is this flush's to take up.
		if (!existsSync(flushRequest(deps.env))) return ok;
	}
}

/**
 * Run `work` once no pass runs, holding off others until it ends. Waits back off, since each try starts a helper
 * process (PowerShell on Windows).
 */
export async function withPassLock<T>(
	deps: Pick<FlushDependencies, "env" | "lock" | "sleep">,
	log: (line: string) => void,
	work: () => Promise<T>,
): Promise<T> {
	const path = passLock(deps.env);
	mkdirSync(flushDirectory(deps.env), { recursive: true, mode: 0o700 });
	for (let delay = 250; ; delay = Math.min(delay * 2, 5000)) {
		const release = await deps.lock(path);
		if (!release) {
			if (delay === 250) log("waiting for another flush to release the pass lock");
			await deps.sleep(delay);
			continue;
		}
		try {
			return await work();
		} finally {
			await release();
		}
	}
}

/** The quest roots queued for this pass, before a successful upload removes them. */
function pendingRoots(env: NodeJS.ProcessEnv): string[] {
	const dir = join(stateDirectory(env), "pending");
	if (!existsSync(dir)) return [];
	const roots = new Set<string>();
	for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".json"))) {
		try {
			const pending = JSON.parse(readFileSync(join(dir, name), "utf8")) as { root?: unknown };
			if (typeof pending.root === "string") roots.add(pending.root);
		} catch {
			// The records pass diagnoses malformed queue entries separately. They do not name a repository to maintain.
		}
	}
	return [...roots];
}

function maintenanceEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const hasPath = Object.entries(env).some(([name, value]) => name.toUpperCase() === "PATH" && value !== undefined);
	return discoveryEnv(hasPath ? env : { ...commandEnvironment(), ...env });
}

function repositoryMain(root: string, env: NodeJS.ProcessEnv): string {
	const result = spawnSync("git", ["-C", root, "rev-parse", "--git-common-dir"], {
		encoding: "utf8",
		env: maintenanceEnv(env),
	});
	if (result.error || result.status !== 0)
		throw new Error(
			`cannot find the shared Git repository for ${root}: ${result.error?.message ?? result.stderr.trim()}`,
		);
	const common = resolve(root, result.stdout.trim());
	return basename(common) === ".git" ? dirname(common) : common;
}

/** Prune `main`'s stale worktree metadata and run Git's automatic maintenance, returning what to log. */
async function maintain(main: string, env: NodeJS.ProcessEnv): Promise<string> {
	const base = maintenanceEnv(env);
	const run = async (name: string, args: string[]) => {
		const { status, stderr } = await gitAsync(main, args, { base });
		if (status !== 0) throw new Error(`git ${name} failed in ${main}: ${stderr.trim()}`);
	};
	try {
		await run("worktree prune", ["worktree", "prune", "--expire", "3.months.ago"]);
		const automatic = await gitAsync(main, ["config", "--bool", "--get", "maintenance.auto"], { base });
		if (automatic.status === 0 && automatic.stdout.trim() === "false")
			return `pruned worktrees for ${main}, automatic maintenance is disabled`;
		await run("maintenance run --auto", ["-c", "gc.autoDetach=false", "maintenance", "run", "--auto"]);
		return `ran git maintenance for ${main}`;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/**
 * The Git maintenance a flush's passes start, one repository at a time. A repack can take minutes, so it runs beside
 * whatever follows, under none of the flush's locks. The flush still outlives it, since systemd would kill one left
 * behind.
 */
export class Maintenance {
	#last: Promise<void> = Promise.resolve();
	#stateStarted = false;

	constructor(private readonly log: (line: string) => void) {}

	/**
	 * Start it for the shared repository of each of `roots` that had none in the last day, recording that before
	 * returning, so the caller's lock covers the record.
	 */
	start(env: NodeJS.ProcessEnv, roots: readonly string[], now: number): void {
		if (!this.#stateStarted) {
			this.#stateStarted = true;
			this.#last = this.#last.then(() => {
				try {
					removeSqliteLegacyAsides(env);
				} catch (error) {
					this.log(`legacy cache cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
				}
				if (routingSweepDue(env, now)) {
					try {
						sweepRoutingState(env, now);
					} catch (error) {
						this.log(`routing state sweep failed: ${error instanceof Error ? error.message : String(error)}`);
					}
				}
				try {
					rmSync(logDirectory("cache-savings", env), { recursive: true, force: true });
				} catch (error) {
					this.log(`cache-savings cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
				}
			});
		}
		let recorded: Record<string, number> = {};
		try {
			const parsed: unknown = JSON.parse(readFileSync(maintenancePath(env), "utf8"));
			if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
				recorded = parsed as Record<string, number>;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") recorded = {};
		}
		for (const root of roots) {
			if (!existsSync(root)) continue;
			let main: string;
			try {
				main = repositoryMain(root, env);
			} catch (error) {
				this.log(error instanceof Error ? error.message : String(error));
				continue;
			}
			const last = recorded[main];
			if (last !== undefined && now >= last && now - last < MAINTENANCE_INTERVAL) continue;
			recorded[main] = now;
			mkdirSync(flushDirectory(env), { recursive: true, mode: 0o700 });
			saveText(maintenancePath(env), JSON.stringify(recorded));
			this.#last = this.#last.then(async () => this.log(await maintain(main, env)));
		}
	}

	/** Wait for all of it. */
	finish(): Promise<void> {
		return this.#last;
	}
}

/**
 * Each step's failure leaves the others to run. Only a pass that completes clears the request it took up and starts the
 * interval, so a killed one is repeated by the next flush. A request made during the pass is a new file, kept for the next.
 */
async function pass(deps: FlushDependencies, log: (line: string) => void, maintenance: Maintenance): Promise<boolean> {
	let ok = true;
	const roots = pendingRoots(deps.env);
	const step = async (run: () => Promise<string[]>) => {
		try {
			for (const line of await run()) log(line);
		} catch (error) {
			if (error instanceof Interrupted) throw error;
			ok = false;
			log(error instanceof Error ? error.message : String(error));
		}
	};
	const started = deps.now();
	// Absent when the due request is one a killed pass left at `passingPath`.
	if (existsSync(flushRequest(deps.env))) renameSync(flushRequest(deps.env), passingPath(deps.env));
	await step(async () =>
		(await sendPass(deps, log)).map((each) =>
			each.refused
				? `${each.endpoint} refused the token while sending ${each.records} records of ${each.repository}`
				: `sent ${each.records} records of ${each.repository} to ${each.endpoint}`,
		),
	);
	// After the records, whose clean pass clears the last failure, so what these leave for the stop hook stays.
	await step(() => flushHolds(deps));
	await step(() => flushReviews(deps));
	if (!(await heartbeatPass(deps, log))) ok = false;
	await step(() => hostLogsPass(deps));
	await step(async () => {
		maintenance.start(deps.env, roots, deps.now());
		return [];
	});
	// Refresh the local runaway-session snapshot for Stop-hook rotation notices without affecting flush status.
	await runawaySessionSignal(deps.env, deps.fetch, deps.now()).catch(() => null);
	// And whether this quest is stale, for SessionStart hooks.
	await staleRelease(deps.env, deps.fetch);
	let retry: number | null = null;
	await step(async () => {
		retry = nextRetry(deps.env, deps.now());
		return ok && retry !== null
			? [`uploads that failed earlier wait for the first flush after ${new Date(retry).toISOString()}`]
			: [];
	});
	if (ok && retry === null) rmSync(failedPath(deps.env), { force: true });
	else writeFileSync(failedPath(deps.env), "");
	writeFileSync(passedPath(deps.env), String(started));
	rmSync(passingPath(deps.env), { force: true });
	return ok;
}
