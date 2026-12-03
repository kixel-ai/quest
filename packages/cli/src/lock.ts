// An OS lock on a file, which the kernel drops when its holder dies, even by SIGKILL, so no crash leaves one behind.
import { resolve } from "node:path";

import { encodedPowerShell } from "./program";

/** The exit status the locker gives when another process holds the lock. */
const BUSY = 75;

declare const Bun: {
	spawn(
		command: string[],
		options: { env: NodeJS.ProcessEnv; stdio: ["pipe", "pipe", "pipe"]; detached: boolean; windowsHide: true },
	): {
		stdin: { end(): void };
		stdout: ReadableStream<Uint8Array>;
		stderr: { text(): Promise<string> };
		exited: Promise<number>;
		exitCode: number | null;
	};
};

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
export async function lockFile(path: string): Promise<(() => Promise<void>) | null> {
	const windows = process.platform === "win32";
	const tool = windows ? "WindowsPowerShell" : process.platform === "darwin" ? "lockf" : "flock";
	const flags = tool === "lockf" ? ["-k", "-t", "0"] : ["--nonblock", "--conflict-exit-code", String(BUSY)];
	const command = windows
		? windowsLock()
		: [tool, ...flags, path, "/bin/sh", "-c", "printf locked; while read -r _; do :; done"];
	// In its own process group, so an interrupt sent to ours leaves the lock held until the owner releases it after
	// its cleanup. On Windows a hidden console child uses the pipe alone.
	let child;
	try {
		child = Bun.spawn(command, {
			env: windows ? { ...process.env, QUEST_LOCK_PATH: resolve(path) } : process.env,
			stdio: ["pipe", "pipe", "pipe"],
			detached: !windows,
			windowsHide: true,
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			throw new Error(`${tool} is not installed, which quest needs to lock ${path}`);
		throw error;
	}
	// Bun's node:child_process can emit 'close' inside spawn() when a contended locker exits immediately.
	const exited = Promise.all([child.exited, child.stderr.text()]);
	// Drain diagnostics while the lock is held, reporting a read error when the caller releases it.
	void exited.catch(() => {});
	const stdout = child.stdout.getReader();
	try {
		if (!(await stdout.read()).done) {
			return async () => {
				child.stdin.end();
				await exited;
			};
		}
	} catch (error) {
		child.stdin.end();
		await exited;
		throw error;
	} finally {
		stdout.releaseLock();
	}
	const [code, stderr] = await exited;
	if (code === BUSY) return null;
	throw new Error(`${tool} could not lock ${path}: ${stderr.trim() || `exit ${child.exitCode}`}`);
}
