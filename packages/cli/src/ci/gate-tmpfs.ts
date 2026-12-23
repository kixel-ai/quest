// An opt-in private tmpfs per gated command on Linux: the command runs in a user and mount namespace of its own whose
// tmpfs, capped at the requested size, is mounted over an empty per-run directory and exported in TMPFS_ENV. Nothing
// else shares the namespace, so the mount and its memory go once the command's last process exits.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Where a gated command run with `--tmpfs` finds its private tmpfs. */
export const TMPFS_ENV = "QUEST_GATE_TMPFS";

const UNITS = { "": 1, K: 2 ** 10, M: 2 ** 20, G: 2 ** 30, T: 2 ** 40 } as const;

/** The bytes of a size such as `512M` or `8G` (binary units, as `mount -o size=` reads them); throws on anything else. */
export function tmpfsSize(value: string): number {
	const match = /^(\d+)([KMGT]?)$/i.exec(value);
	const bytes = match ? Number(match[1]) * UNITS[match[2]!.toUpperCase() as keyof typeof UNITS] : NaN;
	if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error("expected a size such as 512M or 8G");
	return bytes;
}

/**
 * Mounts the tmpfs as root of an outer user namespace, the only way an unprivileged user can, then runs the command in
 * an inner one that maps the caller's own IDs back, so it runs with no capabilities, and files it creates, on the
 * tmpfs and elsewhere, are the caller's, as tools such as PostgreSQL's `initdb` require. Each step execs the next, so
 * the command keeps the wrapper's process ID and receives the owner's signals directly. Exits 125 when setup fails.
 */
const MOUNT =
	'mount -t tmpfs -o "size=$2,mode=0700" quest-gate "$1" || exit 125; ' +
	'u=$3 g=$4; shift 4; exec unshare --user --map-user="$u" --map-group="$g" -- "$@"';

/** A private tmpfs a gated command runs in (see `privateTmpfs`). */
export interface Tmpfs {
	/** The cap in bytes. */
	size: number;
	/** Where the command finds the tmpfs. */
	path: string;
	/** `command` run on the tmpfs. */
	wrap(command: string[]): string[];
	/** Remove the empty directory the tmpfs was mounted over. Idempotent. */
	close(): void;
}

/**
 * Prepare a private tmpfs of `size` bytes, first running a no-op through it so a host that cannot give one, such as
 * one without unprivileged user namespaces or util-linux 2.38's `--map-user`, fails here rather than as the command's
 * exit status. Linux only.
 */
export function privateTmpfs(size: number, platform = process.platform): Tmpfs {
	if (platform !== "linux") throw new Error("--tmpfs needs Linux user and mount namespaces");
	const path = mkdtempSync(join(tmpdir(), "quest-gate-tmpfs-"));
	let open = true;
	const tmpfs: Tmpfs = {
		size,
		path,
		wrap: (command) => [
			"unshare",
			"--user",
			"--map-root-user",
			"--mount",
			"--propagation=private",
			"--",
			"/bin/sh",
			"-c",
			MOUNT,
			"quest-gate-tmpfs",
			path,
			String(size),
			String(process.getuid!()),
			String(process.getgid!()),
			...command,
		],
		close() {
			if (!open) return;
			open = false;
			rmdirSync(path);
		},
	};
	const [file, ...args] = tmpfs.wrap(["true"]);
	const probe = spawnSync(file!, args, {
		encoding: "utf8",
		stdio: ["ignore", "ignore", "pipe"],
	});
	if (probe.error || probe.status !== 0) {
		tmpfs.close();
		const reason = probe.error?.message ?? (probe.stderr.trim() || `exit ${probe.status}`);
		throw new Error(`--tmpfs cannot mount a private tmpfs: ${reason}`);
	}
	return tmpfs;
}
