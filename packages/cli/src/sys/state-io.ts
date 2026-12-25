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
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { alive, currentOwner, type Owner } from "./supervise";

/** Another live process holds the directory lock. */
class Busy extends Error {}

/** Run an operation, waiting out the short critical sections of concurrent hooks and commands. */
export async function waiting<T>(action: () => T | Promise<T>): Promise<T> {
	for (;;) {
		try {
			return await action();
		} catch (error) {
			if (!(error instanceof Busy)) throw error;
		}
		await sleep(100);
	}
}

/** Write `value` as JSON, user-only, replacing `path` atomically. */
export function save(path: string, value: unknown): void {
	saveText(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Write text, user-only, replacing `path` atomically. */
export function saveText(path: string, text: string): void {
	const temporary = `${path}.${randomUUID()}.tmp`;
	writeFileSync(temporary, text, { mode: 0o600 });
	renameSync(temporary, path);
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

/**
 * This directory lock holds one file named for its owner. It is created whole by a
 * rename, which fails while a non-empty lock exists. A dead owner's lock is reclaimed by unlinking
 * that exact owner file, so a reclaimer can never remove a lock some later owner took. A lock held
 * from another host, such as on a shared config volume, fails at once: this host cannot tell whether
 * that owner is gone, so waiting on it could hang forever.
 */
export function acquire(lock: string, resource: string): string {
	const token = randomUUID();
	const staging = `${lock}.${token}`;
	mkdirSync(staging, { mode: 0o700 });
	try {
		writeFileSync(join(staging, `${token}.json`), JSON.stringify(currentOwner()), { mode: 0o600 });
		let released = 0;
		for (;;) {
			try {
				renameSync(staging, lock);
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
				throw error;
			}
			const holder = holders[0];
			if (holder !== undefined) {
				let owner: Owner;
				try {
					owner = JSON.parse(readFileSync(join(lock, holder), "utf8"));
				} catch (error) {
					if (code(error) === "ENOENT") continue;
					throw error;
				}
				if (owner.host !== hostname())
					throw new Error(
						`${resource} is locked by process ${owner.pid} on another host (${owner.host ?? "unknown"}); remove ${lock} once that process is gone`,
					);
				if (alive(owner)) throw new Busy(`${resource} is locked by process ${owner.pid}: ${lock}`);
				try {
					unlinkSync(join(lock, holder));
				} catch (error) {
					if (code(error) !== "ENOENT") throw error;
				}
			}
			// An empty lock is mid-release or reclaimed; a later owner's file makes this fail instead.
			try {
				rmdirSync(lock);
			} catch (error) {
				if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code(error) ?? "")) throw error;
			}
		}
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

/** Release only the lock acquired with this token. */
export function unlock(lock: string, token: string): void {
	unlinkSync(join(lock, `${token}.json`));
	try {
		rmdirSync(lock);
	} catch (error) {
		if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code(error) ?? "")) throw error;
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
