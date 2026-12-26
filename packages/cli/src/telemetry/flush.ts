// One background scheduler per user coalesces requests from hooks, waiting out the interval between passes. A flush
// run by hand or from a timer makes at most one pass, so new requests never hold its caller. It takes only the pass
// lock: a hook's scheduler that found the scheduler lock held would leave it a request it never takes up. It starts no
// scheduler either, since systemd kills whatever a oneshot service leaves in its cgroup. A failed group waits for
// another trigger after its backoff.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { flushHolds } from "../pr/hold-owners";
import { flushReviews } from "../review/queue";
import { discoveryEnv } from "../sys/git";
import { commandEnvironment, questExecutable } from "../sys/program";
import { saveText } from "../sys/state-io";
import { runawaySessionSignal } from "./health";
import { hostLogsPass } from "./host-logs";
import { staleRelease } from "./release";
import {
	flushRequest,
	heartbeat,
	nextRetry,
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
const MAINTENANCE_INTERVAL = 24 * 60 * 60_000;

const flushDirectory = (env: NodeJS.ProcessEnv) => join(stateDirectory(env), "flush");
const passLock = (env: NodeJS.ProcessEnv) => join(flushDirectory(env), "lock");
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
	return recordingFailure(deps, () => duePass(deps, log));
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

/**
 * Pass if one is due, or the last one failed, and none is running, never waiting; otherwise leave the request for a
 * later flush.
 */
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
		if (at > deps.now() && !existsSync(failedPath(deps.env))) {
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
				const passed = await withPassLock(deps, log, async () => {
					// A pass run by hand may have drained the request or moved its deadline while this waited.
					const due = nextPass(deps);
					return due === null || due > deps.now() || (await pass(deps, log));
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

function maintain(main: string, baseEnv: NodeJS.ProcessEnv): boolean {
	const env = maintenanceEnv(baseEnv);
	const prune = spawnSync("git", ["-C", main, "worktree", "prune", "--expire", "3.months.ago"], {
		encoding: "utf8",
		env,
	});
	if (prune.error || prune.status !== 0)
		throw new Error(`git worktree prune failed in ${main}: ${prune.error?.message ?? prune.stderr.trim()}`);
	const automatic = spawnSync("git", ["-C", main, "config", "--bool", "--get", "maintenance.auto"], {
		encoding: "utf8",
		env,
	});
	if (automatic.status === 0 && automatic.stdout.trim() === "false") return false;
	const maintenance = spawnSync("git", ["-C", main, "-c", "gc.autoDetach=false", "maintenance", "run", "--auto"], {
		encoding: "utf8",
		env,
	});
	if (maintenance.error || maintenance.status !== 0)
		throw new Error(
			`git maintenance run --auto failed in ${main}: ${maintenance.error?.message ?? maintenance.stderr.trim()}`,
		);
	return true;
}

/** Prune stale worktree metadata and run Git's automatic maintenance once per shared repository each day. */
export function maintainRepositories(env: NodeJS.ProcessEnv, roots: readonly string[], now: number): string[] {
	let recorded: Record<string, number> = {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(maintenancePath(env), "utf8"));
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
			recorded = parsed as Record<string, number>;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") recorded = {};
	}
	const lines: string[] = [];
	for (const root of roots) {
		if (!existsSync(root)) continue;
		let main: string;
		try {
			main = repositoryMain(root, env);
		} catch (error) {
			lines.push(error instanceof Error ? error.message : String(error));
			continue;
		}
		const last = recorded[main];
		if (last !== undefined && now >= last && now - last < MAINTENANCE_INTERVAL) continue;
		recorded[main] = now;
		mkdirSync(flushDirectory(env), { recursive: true, mode: 0o700 });
		saveText(maintenancePath(env), JSON.stringify(recorded));
		let automatic: boolean;
		try {
			automatic = maintain(main, env);
		} catch (error) {
			lines.push(error instanceof Error ? error.message : String(error));
			continue;
		}
		lines.push(
			automatic ? `ran git maintenance for ${main}` : `pruned worktrees for ${main}, automatic maintenance is disabled`,
		);
	}
	return lines;
}

/**
 * Each step's failure leaves the others to run. Only a pass that completes clears the request it took up and starts the
 * interval, so a killed one is repeated by the next flush. A request made during the pass is a new file, kept for the next.
 */
async function pass(deps: FlushDependencies, log: (line: string) => void): Promise<boolean> {
	let ok = true;
	const roots = pendingRoots(deps.env);
	const step = async (run: () => Promise<string[]>) => {
		try {
			for (const line of await run()) log(line);
		} catch (error) {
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
	await step(async () =>
		(await heartbeat(deps)).map((each) => `sent a heartbeat naming ${each.ended} ended sessions to ${each.endpoint}`),
	);
	await step(() => hostLogsPass(deps));
	await step(() => Promise.resolve(maintainRepositories(deps.env, roots, deps.now())));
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
