// An OS lock on a file, which the kernel drops when its holder dies, even by SIGKILL, so no crash leaves one behind.
import { resolve } from "node:path";

import { encodedPowerShell, spawnPiped } from "./program";

/** The exit status the locker gives when another process holds the lock. */
const BUSY = 75;

function windowsLock(): [string, ...string[]] {
	return encodedPowerShell(
		process.env,
		`
$ErrorActionPreference = 'Stop'
try {
    $lock = [IO.File]::Open($env:QUEST_LOCK_PATH, 'OpenOrCreate', 'ReadWrite', 'None')
} catch {
    if ($_.Exception.GetBaseException().HResult -eq 0x80070020) { exit ${BUSY} }
    throw
}
try {
    [Console]::Write('locked')
    [Console]::In.ReadToEnd() | Out-Null
} finally {
    $lock.Dispose()
}
`,
	);
}

/**
 * Lock `path` until the returned release, which resolves once the lock is free, runs or this process dies, or return
 * null when another process holds it.
 * A child holds it and exits once our pipe to it closes.
 */
export async function lockFile(
	path: string,
	{ signal }: { signal?: AbortSignal } = {},
): Promise<(() => Promise<void>) | null> {
	const windows = process.platform === "win32";
	const tool = windows ? "WindowsPowerShell" : process.platform === "darwin" ? "lockf" : "flock";
	const flags = tool === "lockf" ? ["-k", "-t", "0"] : ["--nonblock", "--conflict-exit-code", String(BUSY)];
	const command = windows
		? windowsLock()
		: [tool, ...flags, path, "/bin/sh", "-c", "printf locked; while read -r _; do :; done"];
	// In its own process group, so an interrupt sent to ours leaves the lock held until the owner releases it after
	// its cleanup. On Windows a hidden console child uses the pipe alone.
	let child: ReturnType<typeof spawnPiped<"pipe">>;
	try {
		// On macOS a contended locker can exit before node:child_process lets the caller attach a close listener.
		child = spawnPiped(command, {
			// The holder's shell inherits only the caller's PATH: a `/bin/sh` that runs Bash outside POSIX mode, as
			// NixOS-WSL's wrapper does, would otherwise run the caller's BASH_ENV, which a review must never do.
			env: windows
				? { ...process.env, QUEST_LOCK_PATH: resolve(path) }
				: process.env.PATH === undefined
					? {}
					: { PATH: process.env.PATH },
			stdin: "pipe",
			detached: !windows,
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			throw new Error(`${tool} is not installed, which quest needs to lock ${path}`);
		throw error;
	}
	// Drain diagnostics while the lock is held; only failed acquisitions use them.
	const stderr = child.stderr.text();
	void stderr.catch(() => {});
	const stdout = child.stdout.getReader();
	try {
		if (signal?.aborted) {
			child.kill("SIGTERM");
			throw new Error("lock acquisition aborted");
		}
		const abort = () => child.kill("SIGTERM");
		signal?.addEventListener("abort", abort, { once: true });
		if (!(await stdout.read()).done) {
			return async () => {
				signal?.removeEventListener("abort", abort);
				child.stdin.end();
				await child.exited;
			};
		}
		signal?.removeEventListener("abort", abort);
	} catch (error) {
		child.stdin.end();
		await child.exited;
		throw error;
	} finally {
		stdout.releaseLock();
	}
	if ((await child.exited) === BUSY) return null;
	throw new Error(`${tool} could not lock ${path}: ${(await stderr).trim() || `exit ${child.exitCode}`}`);
}
