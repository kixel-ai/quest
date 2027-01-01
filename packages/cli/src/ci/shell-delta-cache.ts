import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { type DiskCache, sqliteCache } from "../sys/disk-cache";
import { nativeRealpath } from "../sys/path";
import { pathExecutable } from "../sys/program";
import {
	DEV_SHELL_ENV_LIMIT,
	digest,
	privateCacheRoot,
	type ShellPatience,
	type ShellTarget,
	shellInstallable,
	shellTurn,
	spawnAsync,
} from "./nix-drv-cache";

/** Variables `nix develop` points at a directory of its session's, which it removes as the session ends. */
const SESSION = ["TMPDIR", "TEMP", "TEMPDIR", "TMP"];

/** Variables Bash or `nix develop` set for the session alone, which describe no shell a task runs in. */
const TRANSIENT = ["NIX_BUILD_TOP", "PWD", "OLDPWD", "SHLVL", "_"];

/** What separates a dev shell's hook output from the environment `env -0` prints after it. */
const MARK = "\0quest-env\0";

/** Schema version of cached dev-shell environment deltas; raise whenever the delta shape or semantics change. */
export const DEV_SHELL_ENV_SCHEMA_VERSION = 4;

/**
 * The variable a repository's dev shell sets to its root. `IN_NIX_SHELL` alone cannot tell this repository's dev
 * shell from another's, whose toolchain would then run the task.
 */
export const DEV_SHELL = "QUEST_DEV_SHELL";

/**
 * Stable non-secret caller variables passed to `nix develop` when capturing a dev shell's environment delta and
 * hashed into its cache key. Everything secret or session-ephemeral stays out of the capture subprocess and is
 * merged live from the caller's environment at runtime.
 */
export const SHELL_STABLE_VARIABLES = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"CARGO_HOME",
	"CARGO_TARGET_DIR",
	"CARGO_BUILD_TARGET_DIR",
	"CARGO_BUILD_JOBS",
	"NIX_USER_CONF_FILES",
	"NIX_REMOTE",
	"NIX_CONF_DIR",
	"NIX_STORE",
	"NIX_STORE_DIR",
	"NIX_SSL_CERT_FILE",
	"SSL_CERT_FILE",
	"XDG_CACHE_HOME",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CONFIG_DIRS",
	"XDG_DATA_DIRS",
	"SYSTEMROOT",
	"WINDIR",
	"COMSPEC",
	"PATHEXT",
	"USERPROFILE",
	"APPDATA",
	"LOCALAPPDATA",
];

/** Path-list variables whose dev-shell additions prepend to the caller's live value rather than replacing it. */
const PREPEND_VARIABLES = new Set(["PATH", "XDG_DATA_DIRS", "XDG_CONFIG_DIRS"]);

/** Live task variables excluded from disk-backed shell capture. */
export const SHELL_LIVE_VARIABLES = [
	"SSH_AUTH_SOCK",
	"GH_TOKEN",
	"GITHUB_TOKEN",
	"CLAUDE_CODE_SESSION_ID",
	"CODEX_THREAD_ID",
	"ANTIGRAVITY_CONVERSATION_ID",
	"NIX_CONFIG",
	"XDG_RUNTIME_DIR",
	"DBUS_SESSION_BUS_ADDRESS",
	"TERM",
	"TMPDIR",
	"TEMP",
	"TMP",
];

const SENSITIVE_OR_EPHEMERAL_NAMES = new Set([...SHELL_LIVE_VARIABLES, ...SESSION, ...TRANSIENT]);

/** Prefixes of secret or session-ephemeral variables never persisted in a dev-shell env delta. */
export const SHELL_LIVE_PREFIXES = ["AWS_", "QUEST_GATE_", "MBX_"];

/** Suffixes identifying credential or session variables never persisted to disk, even if a hook exports them. */
const SENSITIVE_NAME_PATTERN =
	/(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|AUTH_SOCK|SESSION_ID|THREAD_ID)$/;

/** Whether `name` is a secret, session-ephemeral, or transient variable that must never be cached on disk. */
export function isSensitiveOrEphemeralEnv(name: string): boolean {
	const upper = name.toUpperCase();
	if (SENSITIVE_OR_EPHEMERAL_NAMES.has(upper) || SENSITIVE_OR_EPHEMERAL_NAMES.has(name)) return true;
	if (SHELL_LIVE_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
	return SENSITIVE_NAME_PATTERN.test(upper);
}

/** Non-secret environment delta produced by a repository's dev shell relative to its sanitized base environment. */
export interface DevShellEnvDelta {
	version: number;
	kind: "delta";
	/** Variables added or replaced by the dev shell. */
	set: Record<string, string>;
	/** Path-list prefixes prepended by the dev shell (joined with `delimiter` ahead of the caller's live value). */
	prepend: Record<string, string>;
	/** Non-secret base variables explicitly unset by the dev shell. */
	unset: string[];
	/** The shim selected by Quest's stock hook, if it ran and found one. */
	mbxShim: string | null;
	/**
	 * Variables the shell points at the checkout it was entered in, each set again for the checkout a delta applies
	 * to: {@link DEV_SHELL} to its root, as Quest's stock hook sets it, and each output, such as `out`, to
	 * `outputs/<name>` under it, as `nix develop` does.
	 */
	rooted: string[];
}

/** A shell whose hook exports a secret or session variable, which only a live `nix develop` reproduces. */
interface DevShellEnvLive {
	version: number;
	kind: "live";
}

/** What the dev-shell environment cache holds for a shell. */
type DevShellEnvEntry = DevShellEnvDelta | DevShellEnvLive;

/** Where the shell entered in the checkout at `top` points the {@link DevShellEnvDelta.rooted} variable `name`. */
function rootedValue(top: string, name: string): string {
	return name === DEV_SHELL ? top : join(top, "outputs", name);
}

/**
 * Minimal non-secret base environment passed to `nix develop` for shell capture: only {@link SHELL_STABLE_VARIABLES},
 * with any ephemeral `MBX_CARGO_SHIM_DIR` entry stripped from `PATH`.
 */
export function sanitizeShellBase(env: NodeJS.ProcessEnv): Record<string, string> {
	const fold = (name: string) => (process.platform === "win32" ? name.toUpperCase() : name);
	const allowed = new Set(SHELL_STABLE_VARIABLES.map(fold));
	return unshimmed(env, (name) => allowed.has(fold(name)));
}

/**
 * `env` with `PATH` under that one name. PowerShell and cmd name it `Path`, beside which a `PATH` set later would be a
 * second variable.
 */
export function foldPath(env: Record<string, string>): Record<string, string> {
	if (process.platform !== "win32") return env;
	return Object.fromEntries(
		Object.entries(env).map(([name, value]) => [name.toUpperCase() === "PATH" ? "PATH" : name, value]),
	);
}

/**
 * The variables of `env` that `keep` keeps, with the `MBX_CARGO_SHIM_DIR` entry `env` names stripped from `PATH`,
 * since Quest puts mbx's Cargo shim back in front of the dev shell's tools itself.
 */
export function unshimmed(
	env: NodeJS.ProcessEnv,
	keep: (name: string) => boolean = () => true,
): Record<string, string> {
	const kept: Record<string, string> = {};
	for (const [name, value] of Object.entries(env)) {
		if (value !== undefined && keep(name)) kept[name] = value;
	}
	const base = foldPath(kept);
	return env.MBX_CARGO_SHIM_DIR ? withoutPathEntry(base, env.MBX_CARGO_SHIM_DIR) : base;
}

/** `env`, whose `PATH` has that name, with every `PATH` entry naming `dir` dropped, past the first with `keepFirst`. */
function withoutPathEntry(env: Record<string, string>, dir: string, keepFirst = false): Record<string, string> {
	const { PATH, ...rest } = env;
	if (PATH === undefined) return env;
	const trim = (path: string) => path.replace(/[\\/]+$/, "");
	let keep = keepFirst;
	const cleaned = PATH.split(delimiter)
		.filter((segment) => {
			if (trim(segment) !== trim(dir)) return true;
			const kept = keep;
			keep = false;
			return kept;
		})
		.join(delimiter);
	return cleaned === "" ? rest : { ...rest, PATH: cleaned };
}

/**
 * Extract only the non-secret environment delta `captured`, a shell entered in the checkout at `top`, introduces over
 * `base`, stripping any secret, session, or transient variable names so nothing sensitive is ever written to disk.
 */
export function diffShellEnvironment(
	base: Record<string, string>,
	captured: Record<string, string>,
	top: string,
): DevShellEnvDelta {
	const set: Record<string, string> = {};
	const prepend: Record<string, string> = {};
	const unset: string[] = [];
	for (const name of Object.keys(captured).sort()) {
		if (isSensitiveOrEphemeralEnv(name)) continue;
		const value = captured[name]!;
		const previous = base[name];
		if (previous === value) continue;
		if (PREPEND_VARIABLES.has(name)) {
			if (previous !== undefined && previous !== "" && value.endsWith(`${delimiter}${previous}`)) {
				prepend[name] = value.slice(0, value.length - previous.length - delimiter.length);
				continue;
			}
			if ((previous === undefined || previous === "") && value !== "") {
				prepend[name] = value;
				continue;
			}
		}
		set[name] = value;
	}
	for (const name of Object.keys(base).sort()) {
		if (isSensitiveOrEphemeralEnv(name)) continue;
		if (!(name in captured)) unset.push(name);
	}
	const tops = new Set([top, nativeRealpath(top)]);
	const rooted = [DEV_SHELL, ...(set.outputs ?? "out").split(" ")].filter(
		(name) => set[name] !== undefined && [...tops].some((each) => set[name] === rootedValue(each, name)),
	);
	for (const name of rooted) delete set[name];
	return { version: DEV_SHELL_ENV_SCHEMA_VERSION, kind: "delta", set, prepend, unset, mbxShim: null, rooted };
}

/**
 * {@link diffShellEnvironment} for a shell whose stock hook put the shim in `dir` in front of `PATH`. The hook takes it
 * out of the caller's part, which would read as rewriting a `PATH` that holds it, so both sides are compared without
 * the repeats no lookup reaches. A hook that later dropped the shim did change which Cargo runs, and compares as is.
 */
function diffShimmedEnvironment(
	base: Record<string, string>,
	captured: Record<string, string>,
	top: string,
	dir: string,
): DevShellEnvDelta {
	const once = withoutPathEntry(captured, dir, true);
	const shimmed = once.PATH !== withoutPathEntry(captured, dir).PATH;
	return shimmed
		? diffShellEnvironment(withoutPathEntry(base, dir), once, top)
		: diffShellEnvironment(base, captured, top);
}

/**
 * Whether `delta`, captured in the checkout at `top`, holds for every checkout of the same shell: it names the
 * checkout nowhere outside its rooted variables, and only prepends to the caller's `PATH`.
 */
function sharedShellEnvironment(delta: DevShellEnvDelta, top: string): boolean {
	if ("PATH" in delta.set || delta.unset.includes("PATH")) return false;
	const tops = [top, nativeRealpath(top)];
	return [...Object.values(delta.set), ...Object.values(delta.prepend)].every(
		(value) => !tops.some((each) => value.includes(each)),
	);
}

/**
 * Construct the runtime task environment of the checkout at `top` by merging `liveCarried` (supplying live
 * credentials, session IDs, and caller paths) with the cached non-secret `delta`.
 */
export function applyShellEnvironmentDelta(
	liveCarried: Record<string, string>,
	delta: DevShellEnvDelta,
	top: string,
): Record<string, string> {
	const merged: Record<string, string> = { ...foldPath(liveCarried) };
	for (const name of delta.unset) delete merged[name];
	Object.assign(merged, foldPath(delta.set));
	for (const name of delta.rooted) merged[name] = rootedValue(top, name);
	for (const [name, prefix] of Object.entries(delta.prepend)) {
		const current = merged[name];
		merged[name] = current ? `${prefix}${delimiter}${current}` : prefix;
	}
	return merged;
}

/**
 * Cache key for a dev-shell environment delta: `(schemaVersion, drvPath, canonicalTop, stableNonSecretHash)`, with no
 * checkout for one every checkout shares.
 */
export function devShellEnvKey(drvPath: string, top: string | null, sanitizedBase: Record<string, string>): string {
	const canonicalTop = top === null ? null : nativeRealpath(top);
	const stableEntries = Object.keys(sanitizedBase)
		.sort()
		.map((name) => {
			const value = sanitizedBase[name]!;
			return name === "HOME" ? [name, value, nativeRealpath(value)] : [name, value];
		});
	const stableNonSecretHash = digest({
		platform: process.platform,
		arch: process.arch,
		env: stableEntries,
	});
	return digest({
		schemaVersion: DEV_SHELL_ENV_SCHEMA_VERSION,
		drvPath,
		canonicalTop,
		stableNonSecretHash,
	});
}

/** Validate a persisted {@link DevShellEnvEntry}, returning `undefined` on any schema mismatch, corruption, or forbidden key. */
export function parseDevShellEnvEntry(value: unknown): DevShellEnvEntry | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	if (raw.version !== DEV_SHELL_ENV_SCHEMA_VERSION) return undefined;
	const keys = Object.keys(raw).sort().join(" ");
	if (raw.kind === "live")
		return keys === "kind version" ? { version: DEV_SHELL_ENV_SCHEMA_VERSION, kind: "live" } : undefined;
	if (raw.kind !== "delta" || keys !== "kind mbxShim prepend rooted set unset version") return undefined;
	if (raw.mbxShim !== null && (typeof raw.mbxShim !== "string" || !isAbsolute(raw.mbxShim))) return undefined;
	const readMap = (entry: unknown): Record<string, string> | undefined => {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
		const out: Record<string, string> = {};
		for (const [name, item] of Object.entries(entry as Record<string, unknown>)) {
			if (name === "" || typeof item !== "string" || isSensitiveOrEphemeralEnv(name)) return undefined;
			out[name] = item;
		}
		return out;
	};
	const readNames = (entry: unknown): string[] | undefined => {
		if (!Array.isArray(entry)) return undefined;
		const names: string[] = [];
		for (const item of entry) {
			if (typeof item !== "string" || item === "" || isSensitiveOrEphemeralEnv(item)) return undefined;
			names.push(item);
		}
		return names;
	};
	const set = readMap(raw.set);
	const prepend = readMap(raw.prepend);
	const unset = readNames(raw.unset);
	const rooted = readNames(raw.rooted);
	if (set === undefined || prepend === undefined || unset === undefined || rooted === undefined) return undefined;
	return { version: DEV_SHELL_ENV_SCHEMA_VERSION, kind: "delta", set, prepend, unset, mbxShim: raw.mbxShim, rooted };
}

/**
 * The environment a command `nix develop` runs in the flake at `top` gets, starting from `base`, once the shell's
 * hook has run: what a keyed unit runs in directly, without entering the shell again. Its session's temporary
 * directories go back to `base`'s, since `nix develop` removes its own when the capture ends.
 */
async function shellEnvironment(
	{ nix, top, name }: ShellTarget,
	base: NodeJS.ProcessEnv,
): Promise<Record<string, string>> {
	const result = await spawnAsync(
		nix,
		["develop", shellInstallable(top, name), "--command", "sh", "-c", `printf '\\0quest-env\\0' && exec env -0`],
		{
			cwd: top,
			env: base,
		},
	);
	const mark = result.stdout.lastIndexOf(MARK);
	if (result.status !== 0 || mark < 0)
		throw new Error(
			`cannot capture the dev shell's environment for the task cache; pass --no-cache to run without it:\n${result.stderr.trim()}`,
		);
	const environment: Record<string, string> = {};
	for (const entry of result.stdout.slice(mark + MARK.length).split("\0")) {
		const at = entry.indexOf("=");
		if (at > 0) environment[entry.slice(0, at)] = entry.slice(at + 1);
	}
	for (const name of TRANSIENT) delete environment[name];
	for (const name of SESSION) {
		const value = base[name];
		if (value === undefined) delete environment[name];
		else environment[name] = value;
	}
	return environment;
}

// The stock hook is exported by nix develop as part of shellHook, including in flakes pinned to earlier Quest.
function usesMbxHook(env: Record<string, string>): boolean {
	return env.shellHook?.includes("quest_mbx_shim=$(mbx setup --status ") ?? false;
}

// Match nix/mbx-shell-hook.sh: the first line names the shim, and the exit code can report unrelated setup problems.
function installedMbxShim(top: string, env: Record<string, string>): string | null {
	const mbx = pathExecutable("mbx", env, process.platform);
	if (mbx === undefined) return null;
	const status = spawnSync(mbx, ["setup", "--status"], { cwd: top, env, encoding: "utf8" });
	if (status.error) throw status.error;
	const line = status.stdout.split("\n", 1)[0]!;
	const pathAt = line.indexOf(": /");
	if (pathAt < 0) return null;
	const shim = line.slice(pathAt + 2);
	try {
		accessSync(shim, constants.X_OK);
		return shim;
	} catch {
		return null;
	}
}

// The blocks Quest's own hooks add: `mkFlake`'s, which finds the checkout's root, and nix/mbx-shell-hook.sh.
const STOCK_HOOKS = [
	/^QUEST_DEV_SHELL=\$PWD\n[\s\S]*?^ +unset QUEST_DEV_SHELL\nfi$/m,
	/^if command -v mbx >\/dev\/null; then\n(?: +#.*\n)* +quest_mbx_shim=[\s\S]*?^ +unset quest_mbx_shim\nfi$/m,
];

/**
 * Whether the hook of the shell `env` may act on the caller's `PATH`, which it still has behind the shell's tools. Any
 * command can, so only Quest's stock hooks are known not to, past the `mbx` one of them looks up.
 */
export function hookReadsPath(env: Record<string, string>): boolean {
	const own = STOCK_HOOKS.reduce((hook, stock) => hook.replace(stock, ""), env.shellHook ?? "");
	return own.split("\n").some((line) => !/^\s*(#.*)?$/.test(line));
}

/** The shell to capture, as {@link cachedShellDelta} finds it. */
type ShellCapture = ShellTarget & { drvPath: string; env: NodeJS.ProcessEnv };

/** A dev shell's environment as {@link cachedShellEnvironment} reproduces it. */
interface ShellEnvironment {
	/** The live carried variables with the shell's over them, as a keyed unit runs in. */
	keyed: Record<string, string>;
	/** What the shell sets over any caller's environment, or null when only a live `nix develop` reproduces it. */
	delta: DevShellEnvDelta | null;
}

/** Reuse a sanitized shell delta when valid, or capture the shell in memory with the live carried inputs. */
export async function cachedShellEnvironment(
	options: ShellCapture & { liveCarried: Record<string, string>; useCache: boolean },
): Promise<ShellEnvironment> {
	const delta = options.useCache ? await cachedShellDelta(options) : null;
	const keyed =
		delta === null
			? await shellEnvironment(options, options.liveCarried)
			: applyShellEnvironmentDelta(unshimmed(options.liveCarried), delta, options.top);
	return { keyed, delta };
}

/**
 * What the shell sets over any caller's environment, from disk when valid, or null when only a live `nix develop`
 * reproduces it. A delta that names no checkout is kept for every checkout of the shell, such as each agent's worktree;
 * one that does is kept for its checkout alone, as is the verdict that a shell is live, which can come from a file only
 * that checkout holds. The caller's whole `PATH` is in the key unless no hook can act on more of it than its `mbx`.
 * `ownPath` takes turns only with callers of the same `PATH`.
 */
export async function cachedShellDelta(
	options: ShellCapture & ShellPatience & { ownPath?: boolean },
): Promise<DevShellEnvDelta | null> {
	// Inline Nix config can contain credentials.
	if (options.env.NIX_CONFIG !== undefined) return null;
	const sanitizedBase = sanitizeShellBase(options.env);
	const mbx = pathExecutable("mbx", sanitizedBase, process.platform) ?? "";
	// The stock hook depends on `PATH` through the mbx it finds there alone.
	const mbxBase = { ...sanitizedBase, PATH: mbx };
	const keys = {
		// A wrong verdict only costs speed, so each session's own `PATH` needs no new one.
		live: devShellEnvKey(options.drvPath, options.top, mbxBase),
		shared: devShellEnvKey(options.drvPath, null, mbxBase),
		path: devShellEnvKey(options.drvPath, null, sanitizedBase),
		checkout: devShellEnvKey(options.drvPath, options.top, sanitizedBase),
	};
	const cache = devShellEnvCache(options.env);
	try {
		if ((await cache.get(keys.live)) !== undefined) return null;
		const hit = (await cache.get(keys.checkout)) ?? (await cache.get(keys.path)) ?? (await cache.get(keys.shared));
		// No other key holds a live verdict.
		if (hit?.kind === "live") return null;
		// Nix keeps the shell closure reachable from this store path. Capture again if GC removed it.
		if (hit?.set.NIX_GCROOT && existsSync(hit.set.NIX_GCROOT)) {
			const shell = applyShellEnvironmentDelta(sanitizedBase, hit, options.top);
			if (!usesMbxHook(shell) || installedMbxShim(options.top, shell) === hit.mbxShim) return hit;
		}
		if (options.lockTimeoutMs !== 0) {
			cache.close?.();
			const capture = () => cachedShellDelta({ ...options, lockTimeoutMs: 0 });
			// Only a capture tells whether the hook keys its caller's `PATH`. Should another caller's leave nothing for this
			// one, those with the same `PATH` take a turn of their own.
			return options.ownPath
				? shellTurn(options, keys.path, capture)
				: shellTurn(options, keys.shared, capture, () => cachedShellDelta({ ...options, ownPath: true }));
		}

		// Capturing a shell can run for minutes. Reopen only when the resulting delta is ready to store.
		cache.close?.();
		const before = installedMbxShim(options.top, sanitizedBase);
		const captured = await shellEnvironment(options, sanitizedBase);
		// A hook exporting live-only values needs the original inputs and cannot share a disk entry. Marking the shell so
		// spares this checkout's later runs the capture. Others may lack what it exported, such as an untracked `.env`.
		if (Object.keys(captured).some(isSensitiveOrEphemeralEnv)) {
			await cache.set(keys.live, { version: DEV_SHELL_ENV_SCHEMA_VERSION, kind: "live" });
			return null;
		}

		const hasMbxHook = usesMbxHook(captured);
		const mbxShim = hasMbxHook ? installedMbxShim(options.top, captured) : null;
		const delta =
			mbxShim === null
				? diffShellEnvironment(sanitizedBase, captured, options.top)
				: { ...diffShimmedEnvironment(sanitizedBase, captured, options.top, dirname(mbxShim)), mbxShim };
		// Setup may have changed during capture. Only record a stable answer from the stock hook.
		if (delta.set.NIX_GCROOT && (!hasMbxHook || before === delta.mbxShim))
			await cache.set(
				!sharedShellEnvironment(delta, options.top) ? keys.checkout : hookReadsPath(captured) ? keys.path : keys.shared,
				delta,
			);
		return delta;
	} finally {
		cache.close?.();
	}
}

/** This user's dev-shell environment delta cache, holding only non-secret deltas trusted for keyed execution. */
export function devShellEnvCache(env: NodeJS.ProcessEnv): DiskCache<DevShellEnvEntry> {
	const root = privateCacheRoot(env, "quest test executes keyed tasks with the dev-shell environment it holds");
	return sqliteCache(
		join(root, "dev-shell-env.sqlite"),
		parseDevShellEnvEntry,
		DEV_SHELL_ENV_LIMIT,
		join(root, "dev-shell-env"),
	);
}
