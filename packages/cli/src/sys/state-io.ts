import { randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { alive, currentOwner, type Owner, processCreation } from "./supervise";

/** Another live process holds the directory lock: `owner`, when its file names one. */
export class Busy extends Error {
	constructor(
		message: string,
		readonly owner?: Owner,
	) {
		super(message);
	}
}

/** A live holder outlasted the caller's patience. */
export class LockTimeout extends Error {}

/** How often a waiter tries the lock again. */
const LOCK_POLL_MS = 100;

/** How long a wait stays silent, since holders usually release within milliseconds. */
const LOCK_NOTICE_MS = 1_000;

/** How long a waiter gives a live holder, which only reads and writes small local files, before calling it stuck. */
const LOCK_TIMEOUT_MS = 30_000;

/** How old an owner file nobody can parse must be before its lock is reclaimed. */
const CORRUPT_MS = 2_000;

/** How long `saveText` waits for Windows readers to close the file it replaces; each holds it for microseconds. */
const REPLACE_MS = 2_000;

/** Block this thread for `ms`. */
const pause = (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** How long to wait for a lock, and where to say so. */
export interface Patience {
	timeoutMs?: number;
	/** Told once, when the wait is no longer brief; stderr when omitted. */
	notice?(text: string): void;
}

/** Judge each failed try: returns to try again, or throws once the error is not a held lock or its time is up. */
function patience({
	timeoutMs = LOCK_TIMEOUT_MS,
	notice = (text) => process.stderr.write(`quest: ${text}\n`),
}: Patience): (error: unknown) => void {
	const since = performance.now();
	let told = false;
	return (error) => {
		if (!(error instanceof Busy)) throw error;
		const waited = performance.now() - since;
		if (waited >= timeoutMs)
			throw new LockTimeout(
				`${error.message}; gave up after ${timeoutMs / 1000}s, so stop that process if it is stuck`,
			);
		if (told || waited < LOCK_NOTICE_MS) return;
		told = true;
		notice(`waiting: ${error.message}`);
	};
}

/** Run an operation, waiting out the short critical sections of concurrent hooks and commands. */
export async function waiting<T>(
	action: () => T | Promise<T>,
	{ signal, ...options }: Patience & { signal?: AbortSignal } = {},
): Promise<T> {
	const retry = patience(options);
	for (;;) {
		signal?.throwIfAborted();
		try {
			return await action();
		} catch (error) {
			retry(error);
			await sleep(LOCK_POLL_MS, undefined, { signal }).catch(() => {
				throw new Error(`cancelled while ${(error as Busy).message}`, { cause: signal?.reason });
			});
		}
	}
}

/** Run a synchronous operation holding `lock`, blocking this thread while another process holds it. */
export function lockedSync<T>(lock: string, resource: string, action: () => T, options: Patience = {}): T {
	const retry = patience(options);
	for (;;) {
		let token: string;
		try {
			token = acquire(lock, resource);
		} catch (error) {
			retry(error);
			pause(LOCK_POLL_MS);
			continue;
		}
		try {
			return action();
		} finally {
			unlock(lock, token);
		}
	}
}

/** Write `value` as JSON, user-only, replacing `path` atomically. */
export function save(path: string, value: unknown): void {
	saveText(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Write text, user-only, replacing `path` atomically. */
export function saveText(path: string, text: string): void {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, text, { mode: 0o600 });
		replace(temporary, path);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}

/** Whether Windows refused a file or directory another process has open, or is only now done deleting. */
export const shared = (error: unknown): boolean =>
	process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(code(error) ?? "");

/** Rename `from` over `to`, which Windows refuses while any process has `to` open, even to read it. */
export function replace(from: string, to: string): void {
	const since = performance.now();
	for (;;) {
		try {
			renameSync(from, to);
			return;
		} catch (error) {
			if (!shared(error) || performance.now() - since > REPLACE_MS) throw error;
		}
		pause(1);
	}
}

/**
 * Move `path`, which holds no valid queued upload, to `corrupt/` beside it, so it never blocks the queue behind it, and
 * return what to warn.
 */
export function quarantine(path: string, reason: unknown): string {
	const moved = join(dirname(path), "corrupt", basename(path));
	mkdirSync(dirname(moved), { recursive: true, mode: 0o700 });
	renameSync(path, moved);
	return `moved a malformed queued upload to ${moved}: ${reason instanceof Error ? reason.message : String(reason)}`;
}

function code(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException).code;
}

/** The owner `text` names, or undefined when it is not one Quest wrote whole. */
export function parseOwner(text: string): (Owner & { created?: string }) | undefined {
	try {
		const owner = JSON.parse(text) as Partial<Owner> | null;
		// `alive()` calls a PID below 1 live, so such an owner would hold its lock forever.
		return owner?.host && typeof owner.host === "string" && Number.isSafeInteger(owner.pid) && Number(owner.pid) > 0
			? (owner as Owner)
			: undefined;
	} catch {
		return undefined;
	}
}

// Owners without Linux start times may have a reused PID. Allow a full lock wait between
// refreshes and reclaim only after three missed beats, as for command leases.
let created: string | undefined;
const heartbeats = new Map<string, ReturnType<typeof setInterval>>();

/** Sleeping hosts and blocked event loops miss beats too. A stale heartbeat only authorizes
 * the more expensive creation check. Never steal a live or unidentifiable process's lock. */
function heldByOwner(owner: Owner & { created?: string }, age: number): boolean {
	if (!alive(owner)) return false;
	if (owner.start !== undefined || age < 3 * LOCK_TIMEOUT_MS || !owner.created) return true;
	const current = processCreation(owner.pid);
	return current === undefined || current === owner.created;
}

function refresh(lock: string, token: string): void {
	const file = join(lock, `${token}.json`);
	const timer = setInterval(() => {
		const now = new Date();
		try {
			utimesSync(file, now, now);
		} catch (error) {
			if (code(error) !== "ENOENT") process.stderr.write(`quest: cannot refresh ${file}: ${error}\n`);
		}
	}, LOCK_TIMEOUT_MS).unref();
	heartbeats.set(token, timer);
}

/**
 * This directory lock holds one file named for its owner. It is created whole by a
 * rename, which fails while a non-empty lock exists. A dead owner's lock is reclaimed by unlinking
 * that exact owner file, so a reclaimer can never remove a lock some later owner took. A lock held
 * from another host, such as on a shared config volume, fails at once: this host cannot tell whether
 * that owner is gone, so waiting on it could hang forever. An owner file that names no process, as a crash of the host
 * can leave, is reclaimed too once it is older than any writer could still be finishing.
 */
export function acquire(lock: string, resource: string): string {
	const token = randomUUID();
	const staging = `${lock}.${token}`;
	/** Throws `error`, as a held lock where a holder releasing on Windows caused it, so a waiter tries again. */
	const refuse = (error: unknown): never => {
		if (shared(error)) throw new Busy(`${resource} is locked by a process releasing ${lock} (${code(error)})`);
		throw error;
	};
	mkdirSync(staging, { mode: 0o700 });
	try {
		const me = currentOwner();
		// A sandbox may deny ps. Without a creation stamp, keep treating a live PID as the holder.
		if (me.start === undefined) created ??= processCreation(me.pid);
		writeFileSync(join(staging, `${token}.json`), JSON.stringify({ ...me, created }), { mode: 0o600 });
		let released = 0;
		for (;;) {
			try {
				renameSync(staging, lock);
				if (me.start === undefined) refresh(lock, token);
				return token;
			} catch (error) {
				// A holder may release between the failed rename and this check, so try again; a rename that
				// keeps failing with no lock in the way is a real error.
				if (!existsSync(lock)) {
					if (++released > 5) throw error;
					continue;
				}
			}
			let holders: string[];
			try {
				holders = readdirSync(lock);
			} catch (error) {
				if (code(error) === "ENOENT") continue;
				return refuse(error);
			}
			const holder = holders[0];
			if (holder !== undefined) {
				let owner: ReturnType<typeof parseOwner>;
				let age: number;
				try {
					owner = parseOwner(readFileSync(join(lock, holder), "utf8"));
					age = Math.abs(Date.now() - statSync(join(lock, holder)).mtimeMs);
				} catch (error) {
					if (code(error) === "ENOENT") continue;
					return refuse(error);
				}
				if (owner === undefined) {
					if (age < CORRUPT_MS) throw new Busy(`${resource} is locked by an unreadable owner: ${join(lock, holder)}`);
				} else if (owner.host !== hostname())
					throw new Error(
						`${resource} is locked by process ${owner.pid} on another host (${owner.host ?? "unknown"}); remove ${lock} once that process is gone`,
					);
				else if (heldByOwner(owner, age))
					throw new Busy(`${resource} is locked by process ${owner.pid}: ${lock}`, owner);
				try {
					unlinkSync(join(lock, holder));
				} catch (error) {
					if (code(error) !== "ENOENT") refuse(error);
				}
			}
			// An empty lock is mid-release or reclaimed; a later owner's file makes this fail instead.
			try {
				rmdirSync(lock);
			} catch (error) {
				if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code(error) ?? "")) refuse(error);
			}
		}
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

/** Release only the lock acquired with this token. */
export function unlock(lock: string, token: string): void {
	clearInterval(heartbeats.get(token));
	heartbeats.delete(token);
	try {
		unlinkSync(join(lock, `${token}.json`));
	} catch (error) {
		if (code(error) === "ENOENT") return;
		throw error;
	}
	try {
		rmdirSync(lock);
	} catch (error) {
		// Whoever takes the lock next removes an empty one that a waiter's look kept here.
		if (!shared(error) && !["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code(error) ?? "")) throw error;
	}
}

/**
 * Create `dir` readable only by this user, refusing a symlink or a directory
 * someone else owns, either of which another user could control.
 */
export function privateDirectory(dir: string): string {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stat = lstatSync(dir);
	if (!stat.isDirectory()) throw new Error(`${dir} is a symlink or not a directory`);
	const uid = process.getuid?.();
	if (uid !== undefined) {
		if (stat.uid !== uid) throw new Error(`${dir} belongs to another user`);
		if ((stat.mode & 0o077) !== 0) chmodSync(dir, 0o700);
	}
	return dir;
}
