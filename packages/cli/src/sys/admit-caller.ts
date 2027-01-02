// An admission can outlive both its SSH connection and the shell waiting for it.
import { dlopen, ptr } from "bun:ffi";
import { spawnSync } from "node:child_process";
import { fstatSync, readFileSync, writeSync } from "node:fs";
import { basename } from "node:path";
import { type Canceller, PARENT_POLL_MS, parentRuns, pidRuns, statProcess } from "./interrupt";
import { type Ancestor, ancestors } from "./session";

function parentOf(pid: number): number | undefined {
	if (process.platform === "darwin") {
		const ps = spawnSync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" });
		return ps.status === 0 ? Number(ps.stdout.trim()) : undefined;
	}
	try {
		return statProcess(readFileSync(`/proc/${pid}/stat`, "utf8"))?.parent ?? 0; // zombie
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ESRCH") return 0;
		if (code === "EACCES" || code === "EPERM") return;
		throw error;
	}
}

/** A shell running a command substitution can keep both the parent and stdout alive. Follow
 * the nearest SSH session only. Linux setproctitle leaves one padded argv, macOS ps splits it. */
export function sshDisconnected(above: Ancestor[] = ancestors(), parent = parentOf, runs = pidRuns) {
	for (const { pid, command } of above) {
		const [path, subcommand, service] = command;
		if (/^sshd(?:-session)?: \S+@notty$/.test(command.join(" ").trim())) return () => !runs(pid);
		if (
			!/^(tailscaled|\.tailscaled-wrapped)$/.test(basename(path ?? "")) ||
			subcommand !== "be-child" ||
			service !== "ssh"
		)
			continue;
		// Tailscale keeps both outputs open. Require an observed transition to init.
		const attached = (parent(pid) ?? 0) > 1;
		return (ancestry = true) => {
			if (!ancestry || !attached) return !runs(pid);
			const current = parent(pid);
			return current === undefined ? !runs(pid) : current === 0 || current === 1;
		};
	}
	return () => false;
}

/** Follow just the output the caller is receiving. stdin may already be at EOF (ssh -n). */
function outputPeer(): { fd: number; closed(): boolean; close?(): void } | undefined {
	if (process.platform !== "linux" && process.platform !== "darwin") return;
	for (const fd of [1, 2]) {
		const stat = fstatSync(fd);
		if (!stat.isFIFO() && !stat.isSocket()) continue;
		// Darwin reports HUP for anonymous pipes but keeps reporting named FIFOs writable
		// after the last reader closes. A zero-byte write checks either without sending data.
		if (process.platform === "darwin" && stat.isFIFO())
			return {
				fd,
				closed() {
					try {
						writeSync(fd, "");
						return false;
					} catch (error) {
						return (error as NodeJS.ErrnoException).code === "EPIPE";
					}
				},
			};
		return pollPeer(fd);
	}
}

function pollPeer(fd: number) {
	const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
		poll: { args: ["ptr", process.platform === "darwin" ? "u32" : "u64", "i32"], returns: "i32" },
	});
	// struct pollfd { int fd; short events, revents; }. Darwin needs POLLOUT to report HUP.
	const entry = new Int32Array([fd, 0]);
	const fields = new Int16Array(entry.buffer);
	fields[2] = 0x04; // POLLOUT
	return {
		fd,
		closed() {
			return libc.symbols.poll(ptr(entry), 1, 0) > 0 && (fields[3]! & 0x18) !== 0; // POLLERR | POLLHUP
		},
		close: () => libc.close(),
	};
}

export function watchCaller(cancel: Canceller, tryOnly: boolean) {
	const parent = process.ppid;
	const disconnected = sshDisconnected();
	const peer = outputPeer();
	const check = (ancestry: boolean) => {
		if (!parentRuns(parent) || peer?.closed() || disconnected(ancestry)) cancel.stop("SIGTERM");
	};
	// macOS needs ps for the SSH child's parent. Check it at claim attempts only, never on the fast timer.
	const timer = tryOnly ? undefined : setInterval(() => check(process.platform === "linux"), PARENT_POLL_MS);
	return {
		stderr: peer?.fd === 2,
		check() {
			check(true);
			cancel.signal.throwIfAborted();
		},
		close() {
			clearInterval(timer);
			peer?.close?.();
		},
	};
}
