// An OS lock on a file, which the kernel drops when its holder dies, even by SIGKILL, so no crash leaves one behind.
import { spawn } from "node:child_process";
import { resolve } from "node:path";

import { system32 } from "./program";

/** The exit status the locker gives when another process holds the lock. */
const BUSY = 75;

function windowsLock(): string[] {
	const script = `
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
`;
	return ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
}

/**
 * Lock `path` until the returned release, which resolves once the lock is free, runs or this process dies, or return
 * null when another process holds it.
 * A child holds it and exits once our pipe to it closes.
 */
export function lockFile(path: string): Promise<(() => Promise<void>) | null> {
	const windows = process.platform === "win32";
	const tool = windows ? "WindowsPowerShell" : process.platform === "darwin" ? "lockf" : "flock";
	const flags = tool === "lockf" ? ["-k", "-t", "0"] : ["--nonblock", "--conflict-exit-code", String(BUSY)];
	const file = windows ? system32(process.env, "WindowsPowerShell\\v1.0\\powershell.exe") : tool;
	const args = windows
		? windowsLock()
		: [...flags, path, "/bin/sh", "-c", "printf locked; while read -r _; do :; done"];
	// In its own process group, so an interrupt sent to ours leaves the lock held until the owner releases it after
	// its cleanup. On Windows a hidden console child uses the pipe alone.
	const child = spawn(file, args, {
		env: windows ? { ...process.env, QUEST_LOCK_PATH: resolve(path) } : process.env,
		stdio: ["pipe", "pipe", "pipe"],
		detached: !windows,
		windowsHide: true,
	});
	// A holder that already exited, as on an interrupt, closes its stdin.
	child.stdin.on("error", () => {});
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	const exited = new Promise<void>((done) => child.once("close", () => done()));
	const release = () => {
		child.stdin.end();
		return exited;
	};
	return new Promise((done, reject) => {
		child.stdout.once("data", () => done(release));
		child.once("error", (error: NodeJS.ErrnoException) =>
			reject(
				error.code === "ENOENT"
					? new Error(`${tool} is not installed, which quest needs to lock ${path}`)
					: error,
			),
		);
		child.once("close", (code) =>
			code === BUSY
				? done(null)
				: reject(new Error(`${tool} could not lock ${path}: ${stderr.trim() || `exit ${code}`}`)),
		);
	});
}
