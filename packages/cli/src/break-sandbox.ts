import { dlopen, FFIType, ptr, read as memory } from "bun:ffi";
import { closeSync, existsSync, openSync, realpathSync, statSync } from "node:fs";
import { accountHome } from "./gate";
import { delimiter, dirname, isAbsolute, join } from "node:path";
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
	if (process.platform === "win32") return { path: process.env.PATH, libraries: [] };
	const resolvedRoot = resolved(root);
	const homes = [accountHome(), process.env.HOME].filter((p): p is string => !!p).map(resolved);
	const paths = new Set<string>();
	const libraries = new Set<string>();
	function directory(entry: string) {
		try {
			const path = realpathSync(entry);
			if (
				!statSync(path).isDirectory() ||
				["/", "/tmp", "/var", "/private/tmp", "/private/var"].includes(path) ||
				[...homes, resolvedRoot].some((p) => p === path || p.startsWith(path + "/")) ||
				path.startsWith(resolvedRoot + "/") ||
				/\/(?:\.ssh|\.gnupg|\.config|\.aws|\.git|\.netrc|\.kube|\.docker)(?:\/|$)/.test(path)
			)
				return;
			return path;
		} catch {
			// PATH can contain stale or inaccessible entries.
			return;
		}
	}
	for (const entry of (process.env.PATH ?? "").split(delimiter)) {
		if (!isAbsolute(entry)) continue;
		const path = directory(entry);
		if (!path) continue;
		paths.add(path);
		if (!path.endsWith("/bin") || path.startsWith("/usr/") || path.startsWith("/nix/store/")) continue;
		const prefix = dirname(path);
		if (!directory(prefix)) continue;
		for (const name of ["lib", "libexec"]) {
			const lib = directory(join(prefix, name));
			if (lib) libraries.add(lib);
		}
	}
	return { path: [...paths].join(delimiter), libraries: [...libraries] };
}

const system = [
	"/usr",
	"/bin",
	"/sbin",
	"/nix/store",
	// Tools read their system config there (gitconfig, Java security, Python site), and it holds no user credentials.
	"/etc",
	// Grants its target, which often lives outside /etc.
	"/etc/resolv.conf",
];

// Close the old tmp directory after rebinding scratch and tools. A private /dev/shm keeps POSIX shared memory working. Landlock doesn't mediate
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
if [ -d /dev/shm ]; then mount -t tmpfs -o mode=1777 tmpfs /dev/shm; fi
while read -r num ref protocol flags type state inode path; do
  case "$path" in /*) if [ -S "$path" ]; then
    mount --no-canonicalize --bind /dev/null "$path" 2>/dev/null || ! [ -S "$path" ] || { ! [ -r "$path" ] && ! [ -w "$path" ]; } || exit 1
  fi;; esac
done </proc/net/unix
unset XDG_RUNTIME_DIR
exec unshare --user --map-user="$uid" --map-group="$gid" -- "$@"
`;

/** Keep the admitting gate outside confinement for ledger and systemd access. */
export function sandbox(entry: string[], cwd: string, env: NodeJS.ProcessEnv, libraries: string[], args: string[]) {
	const home = env.HOME!;
	const paths = [...env.PATH!.split(delimiter).filter(Boolean), ...libraries];
	const read = [...system, ...paths];
	if (process.platform === "darwin") {
		const sub = (path: string) => `(subpath ${quote(resolved(path))})`;
		const writable = [cwd, home].map(sub).join(" ");
		const profile = `(version 1)
(deny default)
(allow process-exec process-fork sysctl-read file-read-metadata)
(allow process-info* signal (target same-sandbox))
(allow ipc-posix-shm* ipc-posix-sem*)
(allow file-read* (literal "/") (literal "/dev/autofs_nowait") ${[...read, "/System/Library", "/System/Cryptexes", "/System/Volumes/Preboot/Cryptexes", "/Library/Developer", "/Applications/Xcode.app", "/opt/homebrew", "/private/var/db/timezone", "/Library/Apple", "/dev/random", "/dev/urandom", "/dev/zero"].map(sub).join(" ")})
(allow file-read* file-write* (literal "/dev/null") (subpath "/dev/fd") (literal "/dev/dtracehelper") ${writable})
(allow network-bind (local ip "*:*") ${writable})
(allow network-inbound (local ip "localhost:*") ${writable})
(allow network-outbound (remote ip "*:*") (literal "/private/var/run/mDNSResponder") ${writable})
(allow mach-lookup (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent") (global-name "com.apple.SystemConfiguration.configd") (global-name "com.apple.dnssd.service") (global-name "com.apple.system.opendirectoryd.libinfo"))`;
		const vars = Object.entries(env).flatMap(([key, value]) => (value === undefined ? [] : [key + "=" + value]));
		const run = confined(profile, "/usr/bin/env", ["-i", ...vars, "QUEST_GATE_GROUP=1", ...args]);
		return [run.file, ...run.args];
	}
	if (process.platform !== "linux") throw new SandboxError("unsupported platform");
	const restore = [resolved(dirname(cwd)), ...paths].filter((path) => path.startsWith("/tmp/"));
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
		JSON.stringify({ cwd, env, read, writableTmp: !restore.length }),
		...args,
	];
}

/** Restrict this thread and replace it directly, without dispatching spawn to a Bun worker. */
export function landlock(config: string, args: string[]): never {
	const { cwd, env, read, writableTmp } = JSON.parse(config) as {
		cwd: string;
		env: NodeJS.ProcessEnv;
		read: string[];
		writableTmp: boolean;
	};
	const { i32, u64 } = FFIType;
	const { syscall, prctl, __errno_location } = dlopen("libc.so.6", {
		syscall: { args: [i32, u64, u64, u64, u64], returns: i32 },
		prctl: { args: [i32, u64, u64, u64, u64], returns: i32 },
		__errno_location: { args: [], returns: FFIType.ptr },
	}).symbols;
	const check = (result: number, operation: string) => {
		if (result < 0) throw new Error(`Landlock failed: ${operation} (errno ${memory.i32(__errno_location()!)})`);
		return result;
	};
	// Linux uses the same syscall numbers on x86-64 and arm64.
	const CREATE_RULESET = 444,
		ADD_RULE = 445,
		RESTRICT_SELF = 446;
	const RULESET_VERSION = 1,
		PATH_BENEATH = 1,
		O_PATH = 0x200000,
		PR_SET_NO_NEW_PRIVS = 38;
	const abi = check(syscall(CREATE_RULESET, 0, 0, RULESET_VERSION, 0), "query ABI");
	const baseRights = (1 << 13) - 1;
	const refer = abi >= 2 ? 1 << 13 : 0;
	const truncate = abi >= 3 ? 1 << 14 : 0;
	const ioctlDev = abi >= 5 ? 1 << 15 : 0;
	const all = baseRights | refer | truncate | ioctlDev;
	const abstractSocket = 1n,
		signal = 2n;
	const attr = new BigUint64Array([BigInt(all), 0n, abstractSocket | signal]);
	const fd = check(syscall(CREATE_RULESET, ptr(attr), abi >= 6 ? attr.byteLength : 8, 0, 0), "create ruleset");
	const allow = (path: string, rights: number) => {
		const file = openSync(path, O_PATH);
		try {
			const rule = new Uint32Array([rights, 0, file]);
			check(syscall(ADD_RULE, fd, PATH_BENEATH, ptr(rule), 0), path);
		} finally {
			closeSync(file);
		}
	};
	const execute = 1,
		write = 2,
		readFile = 4,
		readDir = 8;
	for (const path of [...read, "/lib", "/lib64", "/proc"]) {
		if (existsSync(path)) allow(path, execute | readFile | (statSync(path).isDirectory() ? readDir : 0));
	}
	allow("/dev/null", readFile | write | truncate | ioctlDev);
	for (const path of ["/dev/zero", "/dev/random", "/dev/urandom"]) allow(path, readFile | ioctlDev);
	if (existsSync("/dev/shm")) allow("/dev/shm", all);
	if (writableTmp) allow("/tmp", all);
	for (const path of [cwd, env.HOME!]) allow(path, all);
	check(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), "no_new_privs");
	check(syscall(RESTRICT_SELF, fd, 0, 0, 0), "restrict self");
	closeSync(fd);
	process.execve!(args[0]!, args, env);
	throw new Error("cannot exec sandbox command");
}
