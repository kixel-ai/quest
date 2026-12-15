import { dlopen, FFIType, ptr } from "bun:ffi";
import { closeSync, existsSync, openSync, realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { delimiter, dirname, isAbsolute } from "node:path";
import { questExecutable } from "./program";
import { confined, quote, resolved } from "./seatbelt";

/** A setup outage never counts as a failed reproducer. */
export class SandboxError extends Error {
	constructor(reason: string) {
		super(
			`breaker sandbox unavailable (check ${process.platform === "linux" ? "user namespaces, mount, unshare and Landlock" : "sandbox-exec"}): ${reason}`,
		);
	}
}

/** Resolve tool directories before hiding the user's home. */
export function tools(root: string) {
	if (process.platform === "win32") return process.env.PATH;
	const homes = [resolved(process.env.HOME ?? userInfo().homedir), resolved(userInfo().homedir)];
	const paths = new Set<string>();
	for (const entry of (process.env.PATH ?? "").split(delimiter)) {
		if (!isAbsolute(entry) || !existsSync(entry)) continue;
		const path = realpathSync(entry);
		if (
			!statSync(path).isDirectory() ||
			path === "/" ||
			[...homes, root].some((p) => p === path || p.startsWith(path + "/")) ||
			/\/(?:\.ssh|\.gnupg|\.config|\.aws|\.git|\.netrc|\.kube|\.docker)(?:\/|$)/.test(path)
		)
			continue;
		paths.add(path);
	}
	return [...paths].join(delimiter);
}

const system = [
	"/usr",
	"/bin",
	"/sbin",
	"/nix/store",
	"/etc/hosts",
	"/etc/resolv.conf",
	"/etc/services",
	"/etc/ssl",
	"/dev/random",
	"/dev/urandom",
	"/dev/zero",
];

// Close the old tmp directory after rebinding scratch and tools. Landlock doesn't mediate
// pathname socket connections, so mask existing host sockets outside the private mounts too.
const mounts = `
set -eu
uid=$1 gid=$2
shift 2
exec 3</tmp
mount -t tmpfs -o mode=1777 tmpfs /tmp
while [ "$1" != -- ]; do
  mkdir -p "$1"
  mount --no-canonicalize --bind "/proc/1/fd/3/\${1#/tmp/}" "$1"
  shift
done
shift
exec 3<&-
if [ -d /run/user ]; then mount -t tmpfs tmpfs /run/user; fi
while read -r num ref protocol flags type state inode path; do
  case "$path" in /*) if [ -S "$path" ]; then mount --bind /dev/null "$path"; fi;; esac
done </proc/net/unix
unset XDG_RUNTIME_DIR
exec unshare --user --map-user="$uid" --map-group="$gid" -- "$@"
`;

/** Keep the admitting gate outside confinement for ledger and systemd access. */
export function sandbox(entry: string[], cwd: string, env: NodeJS.ProcessEnv, args: string[]) {
	const home = env.HOME!;
	const paths = env.PATH!.split(delimiter);
	const read = [...system, ...paths];
	if (process.platform === "darwin") {
		const sub = (path: string) => `(subpath ${quote(resolved(path))})`;
		const writable = [cwd, home].map(sub).join(" ");
		const profile = `(version 1)
(deny default)
(allow process-exec process-fork sysctl-read file-read-metadata)
(allow process-info* signal (target same-sandbox))
(allow file-read* (literal "/") ${[...read, "/System", "/Library/Developer", "/Applications/Xcode.app", "/opt/homebrew", "/private/var/db/timezone", "/dev/fd"].map(sub).join(" ")})
(allow file-read* file-write* (literal "/dev/null") ${writable})
(allow network-bind network-inbound (local ip "localhost:*") ${writable})
(allow network-outbound (remote ip "*:*") ${writable})
(allow mach-lookup (global-name "com.apple.dnssd.service") (global-name "com.apple.system.opendirectoryd.libinfo"))`;
		const run = confined(profile, args[0]!, args.slice(1));
		return [run.file, ...run.args];
	}
	if (process.platform !== "linux") throw new SandboxError("unsupported platform");
	const restore = [dirname(cwd), ...paths].filter((path) => path.startsWith("/tmp/"));
	return [
		"unshare",
		"--user",
		"--map-root-user",
		"--pid",
		"--fork",
		"--kill-child",
		"--mount-proc",
		"--propagation=private",
		"--",
		"/bin/sh",
		"-c",
		mounts,
		"break",
		String(process.getuid!()),
		String(process.getgid!()),
		...restore,
		"--",
		...questExecutable(entry),
		"--break-landlock",
		JSON.stringify({ cwd, home, read }),
		...args,
	];
}

/** Restrict this thread and replace it directly, without dispatching spawn to a Bun worker. */
export function landlock(config: string, args: string[]): never {
	const { cwd, home, read } = JSON.parse(config) as { cwd: string; home: string; read: string[] };
	const { i32, u64 } = FFIType;
	const { syscall, prctl } = dlopen("libc.so.6", {
		syscall: { args: [i32, u64, u64, u64, u64], returns: i32 },
		prctl: { args: [i32, i32, i32, i32, i32], returns: i32 },
	}).symbols;
	const check = (result: number, operation: string) => {
		if (result < 0) throw new Error("Landlock failed: " + operation);
		return result;
	};
	// Linux uses the same syscall numbers on x86-64 and arm64.
	const abi = check(syscall(444, 0, 0, 1, 0), "query ABI");
	// ABI 2 added REFER, 3 TRUNCATE, 5 IOCTL_DEV, 6 abstract socket and signal scopes.
	const all = (1 << (abi >= 5 ? 16 : abi >= 3 ? 15 : abi >= 2 ? 14 : 13)) - 1;
	const attr = new BigUint64Array([BigInt(all), 0n, 3n]);
	const fd = check(syscall(444, ptr(attr), abi >= 6 ? 24 : 8, 0, 0), "create ruleset");
	const allow = (path: string, rights: number) => {
		const file = openSync(path, 0x200000); // O_PATH
		try {
			const rule = new Uint32Array([rights, 0, file]);
			check(syscall(445, fd, 1, ptr(rule), 0), path);
		} finally {
			closeSync(file);
		}
	};
	const execute = 1,
		write = 2,
		readFile = 4,
		readDir = 8;
	for (const path of [
		...read,
		"/lib",
		"/lib64",
		"/etc/ld.so.cache",
		"/etc/nsswitch.conf",
		"/etc/passwd",
		"/etc/group",
		"/proc",
	]) {
		if (existsSync(path)) allow(path, execute | readFile | (statSync(path).isDirectory() ? readDir : 0));
	}
	allow("/dev/null", readFile | write);
	for (const path of [cwd, home]) allow(path, all);
	check(prctl(38, 1, 0, 0, 0), "no_new_privs");
	check(syscall(446, fd, 0, 0, 0), "restrict self");
	closeSync(fd);
	process.execve!(args[0]!, args, process.env);
	throw new Error("cannot exec sandbox command");
}
