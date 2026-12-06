import type { Interrupts } from "./interrupt";

/** The outermost gate's execution budget, excluding its wait for admission. */
export const DEFAULT_TIMEOUT = 55 * 60_000;

/** The exit status of a gate whose execution deadline expired. */
export const EXPIRED = Symbol("gate deadline");

const PARENT_EXITED = Symbol("gate parent exited");

/** Time for a POSIX command to clean up before automatic cancellation kills it. */
export const CANCEL_GRACE = 2_000;

// The CLI uses Node's globals. Importing Bun's FFI declarations would also change those globals.
interface Ffi {
	FFIType: Record<"u64" | "u32" | "i32" | "ptr", number>;
	ptr(buffer: Uint8Array): number;
	dlopen<Name extends string>(
		path: string,
		symbols: Record<Name, { args: number[]; returns: number }>,
	): {
		symbols: Record<Name, (...args: (number | bigint)[]) => number | bigint>;
		close(): void;
	};
}

/** Follow the gate's caller until supervision ends, including while queued. */
export function gateLifetime(cancel: Interrupts, parent = watchParent()) {
	let grace: ReturnType<typeof setTimeout> | undefined;
	let deadline: ReturnType<typeof setTimeout> | undefined;
	const stop = (reason: unknown) => {
		// Arm before forwarding, and keep it armed even if the command exits before its descendants.
		grace ??= setTimeout(() => cancel.force(reason), CANCEL_GRACE);
		cancel.stop(reason);
	};
	const check = () => {
		if (!parent.alive()) stop(PARENT_EXITED);
	};
	let watcher: ReturnType<typeof setInterval> | undefined = setInterval(
		check,
		250,
	);
	check();
	return {
		start(timeout: number | undefined) {
			check();
			if (timeout !== undefined)
				deadline = setTimeout(() => stop(EXPIRED), timeout);
		},
		close() {
			if (watcher === undefined) return;
			clearInterval(watcher);
			watcher = undefined;
			clearTimeout(deadline);
			clearTimeout(grace);
			parent.close();
		},
	};
}

/** POSIX reparents orphans, while Windows keeps the original numeric parent PID even after it dies. */
function watchParent(): { alive(): boolean; close(): void } {
	const pid = process.ppid;
	if (process.platform !== "win32")
		return { alive: () => process.ppid === pid, close() {} };

	const { dlopen, FFIType, ptr } = require("bun:ffi") as Ffi;
	const handle = FFIType.u64;
	const library = dlopen("kernel32.dll", {
		OpenProcess: {
			args: [FFIType.u32, FFIType.i32, FFIType.u32],
			returns: handle,
		},
		WaitForSingleObject: { args: [handle, FFIType.u32], returns: FFIType.u32 },
		GetLastError: { args: [], returns: FFIType.u32 },
		CloseHandle: { args: [handle], returns: FFIType.i32 },
		CreateToolhelp32Snapshot: {
			args: [FFIType.u32, FFIType.u32],
			returns: handle,
		},
		Process32FirstW: { args: [handle, FFIType.ptr], returns: FFIType.i32 },
		Process32NextW: { args: [handle, FFIType.ptr], returns: FFIType.i32 },
	});
	const kernel = library.symbols;
	const open = (id: number) => {
		// SYNCHRONIZE. A retained handle stays tied to this process after its PID is reused.
		const process = kernel.OpenProcess(0x00100000, 0, id);
		if (process) return process;
		// ERROR_INVALID_PARAMETER: no process with that ID.
		const error = kernel.GetLastError();
		if (error === 87) return undefined;
		throw new Error(
			`quest gate: cannot watch parent process ${id} (Windows error ${error})`,
		);
	};
	const parents: Array<ReturnType<typeof open>> = [];
	try {
		parents.push(open(pid));
		if (process.env.SSH_CONNECTION) {
			const sshd = sshServer();
			if (sshd !== undefined && sshd !== pid) parents.push(open(sshd));
		}
	} catch (error) {
		for (const parent of parents)
			if (parent !== undefined) kernel.CloseHandle(parent);
		library.close();
		throw error;
	}
	return {
		alive() {
			return parents.every(
				(parent) =>
					parent !== undefined &&
					kernel.WaitForSingleObject(parent, 0) === 0x102,
			);
		},
		close() {
			for (const parent of parents)
				if (parent !== undefined) kernel.CloseHandle(parent);
			library.close();
		},
	};

	// OpenSSH can leave native children of Git Bash alive after the connection handler exits.
	function sshServer(): number | undefined {
		const snapshot = kernel.CreateToolhelp32Snapshot(2, 0); // TH32CS_SNAPPROCESS
		if (snapshot === 0xffff_ffff_ffff_ffffn)
			throw new Error(
				`quest gate: cannot read the Windows process list (Windows error ${kernel.GetLastError()})`,
			);
		const entry = Buffer.alloc(568); // PROCESSENTRY32W, 64-bit Windows
		entry.writeUInt32LE(entry.length);
		const address = ptr(entry);
		const processes = new Map<number, { parent: number; sshd: boolean }>();
		try {
			for (
				let more = kernel.Process32FirstW(snapshot, address);
				more;
				more = kernel.Process32NextW(snapshot, address)
			) {
				const name = entry
					.toString("utf16le", 44)
					.split("\0", 1)[0]
					?.toLowerCase();
				processes.set(entry.readUInt32LE(8), {
					parent: entry.readUInt32LE(32),
					sshd: name === "sshd.exe" || name === "sshd-session.exe",
				});
			}
		} finally {
			kernel.CloseHandle(snapshot);
		}
		for (let next = pid; processes.has(next); ) {
			const process = processes.get(next)!;
			if (process.sshd) return next;
			processes.delete(next); // A reused PID can create a cycle.
			next = process.parent;
		}
	}
}
