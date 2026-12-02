// `quest run`: the tasks a repository's quest.toml declares, picked for a tier and a change, each through
// `quest gate` and, for a Nix task, in the repository's dev shell, with every task whose `after` tasks passed
// running at once, and a task whose inputs this host already saw pass taking that pass instead of running.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

import {
	type Host,
	MANIFEST_FILE,
	SHIM_FIRST,
	type Manifest,
	type ManifestTask,
	type TaskResult,
	type TaskTier,
	type TaskUnit,
	type UnitSaving,
	parseQuestManifest,
	pickTasks,
	taskNamesFit,
} from "@kixel-ai/quest-core/core";
import { blankSaving, hitSaving, logCacheSavings, reportBytes } from "./cache-savings";
import { git } from "./git";
import { type UnitMetrics, gateContext, isoTime, repository } from "./host-runs";
import { GROUP, cancelled, follow, interrupts, requested, signalGroup } from "./interrupt";
import { programCommand, questExecutable, requireProgram } from "./program";
import { NIX_JSON_LOG, type NixLog, nixLog } from "./nix-log";
import { reportProblem } from "./reports";
import {
	type CargoCrate,
	type CargoWorkspace,
	DIRTY,
	type TreeFile,
	cargoWorkspace,
	devShell,
	digest,
	inputFiles,
	shellEnvironment,
	taskCache,
	treeFiles,
	workspaceManifest,
} from "./task-cache";
import { remoteTaskCache, taskCacheEnvironment } from "./task-cache-remote";

import { hostMetricsConsent, hostMetricsEnabled, warnHostMetrics } from "./telemetry-config";

/** What `quest run` was asked for. */
export interface RunOptions {
	/** A directory in the repository. */
	root: string;
	tier: TaskTier;
	/** Pick every task of the tier, with no base. */
	all: boolean;
	/** Run these tasks whatever their tier or the change, or null to pick by tier. */
	only: string[] | null;
	/** The ref to diff against, or undefined for `$QUEST_LAND_BASE`, then `origin/<[repo] merge>`. */
	base: string | undefined;
	os: Host[];
	/** Stop every task at the first failure. */
	failFast: boolean;
	/** Print the picked tasks as JSON instead of running them. */
	query: boolean;
	/** The directory to copy each task's JUnit XML and metrics into, or undefined. */
	report: string | undefined;
	/** Take and record cached passes; false bypasses both caches. */
	cache: boolean;
	/** Take and record passes on disk unless false. */
	localCache?: boolean;
	/** Look up and, on protected CI, upload passes unless false. */
	remoteCache?: boolean;
}

/** Where `quest run` writes, what it runs with, and its clock. */
export interface RunIO {
	stdout(text: string): void;
	stderr(text: string): void;
	env: NodeJS.ProcessEnv;
	now(): number;
	/** This invocation of Quest, when the CLI owns the task gate. */
	entry?: string[];
	fetch?: typeof globalThis.fetch;
}

/** The operating system `platform` names, as a manifest's `os` writes it. */
export function nativeOs(platform: NodeJS.Platform = process.platform): Host {
	if (platform === "linux") return "linux";
	if (platform === "darwin") return "macos";
	if (platform === "win32") return "windows";
	throw new Error(`quest run supports linux, macos, and windows, not ${platform}`);
}

/**
 * A file at a repository's root as the checks read it, from a working tree or a commit alike: its text, a symlink,
 * or null when there is none.
 */
export type RootFile = { kind: "file"; text: string } | { kind: "link" } | null;

/** How to read a file at the root of the working tree at `top`, without following a symlink. */
export function workingTree(top: string): (path: string) => RootFile {
	return (path) => {
		const file = join(top, path);
		const stat = lstatSync(file, { throwIfNoEntry: false });
		if (stat === undefined) return null;
		if (stat.isSymbolicLink()) return { kind: "link" };
		return { kind: "file", text: readFileSync(file, "utf8") };
	};
}

/** The manifest `read` finds, and every problem with it; a symlinked one, which a commit holds only as its target's path, is one. */
function parseRoot(read: (path: string) => RootFile): { manifest: Manifest | null; problems: string[] } | null {
	const file = read(MANIFEST_FILE);
	if (file === null) return null;
	if (file.kind === "link")
		return { manifest: null, problems: [`${MANIFEST_FILE}: must be a regular file, not a symlink`] };
	const parsed = parseQuestManifest(file.text);
	return parsed.ok ? { manifest: parsed.manifest, problems: [] } : { manifest: null, problems: parsed.problems };
}

/** The working tree's manifest, or null when there is none, failing with every problem it has. */
export function rootManifest(top: string): Manifest | null {
	const parsed = parseRoot(workingTree(top));
	if (parsed === null) return null;
	if (parsed.manifest === null) throw new Error(parsed.problems.join("\n"));
	return parsed.manifest;
}

/** The working tree's manifest, failing when there is none or with every problem it has. */
function readManifest(top: string): Manifest {
	const manifest = rootManifest(top);
	if (manifest === null) throw new Error(`no ${MANIFEST_FILE} at ${top}`);
	return manifest;
}

/**
 * Why `tasks` cannot run with the root flake.nix `read` finds: Nix tasks need one, as a regular file, since a commit
 * holds a symlink only as its target's path and a dangling one is no flake.
 */
function flakeProblem(read: (path: string) => RootFile, tasks: ManifestTask[]): string | null {
	const nix = tasks.filter((task) => task.nix).map((task) => task.name);
	if (nix.length === 0) return null;
	const flake = read("flake.nix");
	if (flake?.kind === "file") return null;
	const missing = flake === null ? "there is no flake.nix" : "flake.nix is a symlink, not a regular file";
	return `${MANIFEST_FILE}: ${nix.join(", ")} run in the Nix dev shell, but ${missing}; set nix = false on a task that runs without Nix`;
}

/** The Nix binary cache Kixel Quest serves, which a repository opting in with quest.toml substitutes from. */
export const NIX_CACHE = "https://nix.kixel.quest";

/** The public key Kixel Quest signs the public cache's paths with, which a repository opting in trusts. */
export const NIX_CACHE_KEY = "nix.kixel.quest-2:VxG5pPqlpBKsAoH+pudaBvTehL5DRBbkMtblKZnK8qY=";

/** A Nix token: a name, a string's literal text (interpolations left out), a path, or one punctuation character. */
type NixToken = { kind: "name" | "string" | "path" | "punct"; text: string };

/**
 * A path literal at the start of the text, such as `./in/default.nix`, `~/x`, or `<nixpkgs>`, or the part of an
 * interpolated one, such as `./profiles/${name}-in`, before its first `${`.
 */
const NIX_PATH = /^(?:<[\w.+/-]+>|(?:~|[\w.+-]*)(?:\/[\w.+-]+)+\/?|(?:~|[\w.+-]*)(?:\/[\w.+-]+)*\/(?=\$\{))/;

/** The tokens of Nix source outside comments; an interpolation's code yields none. */
function nixTokens(source: string): NixToken[] {
	const tokens: NixToken[] = [];
	let i = 0;
	/** Code up to the `}` that closes an interpolation, or the end; `emit` is false inside one. */
	const code = (emit: boolean, interpolation: boolean): void => {
		let depth = 0;
		while (i < source.length) {
			const c = source[i]!;
			if (/\s/.test(c)) i++;
			else if (c === "#") i = source.indexOf("\n", i) < 0 ? source.length : source.indexOf("\n", i);
			else if (source.startsWith("/*", i))
				i = source.indexOf("*/", i + 2) < 0 ? source.length : source.indexOf("*/", i + 2) + 2;
			else if (c === '"' || source.startsWith("''", i)) {
				const text = string(c === '"' ? '"' : "''");
				if (emit) tokens.push({ kind: "string", text });
			} else if (NIX_PATH.test(source.slice(i, i + 4096))) {
				const start = i;
				i += NIX_PATH.exec(source.slice(i, i + 4096))![0].length;
				// An interpolated path runs on through each `${...}` and the path characters after it.
				while (source[start] !== "<" && source.startsWith("${", i)) {
					i += 2;
					code(false, true);
					i += /^[\w.+/-]*/.exec(source.slice(i, i + 4096))![0].length;
				}
				if (emit) tokens.push({ kind: "path", text: source.slice(start, i) });
			} else if (/[A-Za-z_]/.test(c)) {
				const name = /^[A-Za-z_][\w'-]*/.exec(source.slice(i))![0];
				i += name.length;
				if (emit) tokens.push({ kind: "name", text: name });
			} else {
				i++;
				if (c === "{") depth++;
				else if (c === "}" && interpolation && depth-- === 0) return;
				if (emit) tokens.push({ kind: "punct", text: c });
			}
		}
	};
	/** A string from its opening quote, returning its literal text. */
	const string = (quote: '"' | "''"): string => {
		i += quote.length;
		let text = "";
		while (i < source.length) {
			if (quote === '"' && source[i] === "\\") {
				text += source[i + 1] ?? "";
				i += 2;
			} else if (quote === "''" && /^''['$\\]/.test(source.slice(i, i + 3))) {
				text += source[i + 2];
				i += 3;
			} else if (source.startsWith(quote, i)) {
				i += quote.length;
				return text;
			} else if (source.startsWith("${", i)) {
				i += 2;
				code(false, true);
			} else text += source[i++];
		}
		return text;
	};
	code(true, false);
	return tokens;
}

/**
 * The values flake.nix's `nixConfig` lists for `setting`, such as `substituters`, as a block or dotted keys and as lists
 * or space-separated strings, and the key Nix keeps them under. Nix applies `nixConfig` in key order, so `<setting>`,
 * when present, replaces what `extra-<setting>` added; otherwise `extra-<setting>`'s values count. Nix reads
 * `nixConfig` only at the top of the file's attribute set, so one anywhere else counts for nothing.
 */
function nixSetting(flake: string, setting: string): { key: string; values: string[] } {
	const tokens = nixTokens(flake);
	let p = 0;
	const at = (text: string) => tokens[p]?.kind === "punct" && tokens[p]!.text === text;
	/**
	 * Skip a binding's value through its `;`, over every bracket, `let` ... `in`, and each `with` or `assert` and the
	 * `;` that ends it at its own depth.
	 */
	const skip = () => {
		const pending: number[] = [];
		for (let depth = 0; p < tokens.length; p++) {
			const { kind, text } = tokens[p]!;
			if (kind === "name") {
				if (text === "let") depth++;
				else if (text === "in") depth--;
				else if (text === "with" || text === "assert") pending.push(depth);
			} else if (kind === "punct") {
				if ("{[(".includes(text)) depth++;
				else if ("}])".includes(text)) depth--;
				else if (text === ";" && pending.at(-1) === depth) pending.pop();
				else if (text === ";" && depth === 0) break;
			}
		}
		p++;
	};
	/** A binding's attribute path through its `=`, or null for anything else, such as `inherit`. */
	const path = (): string[] | null => {
		const names: string[] = [];
		while (tokens[p]?.kind === "name" || tokens[p]?.kind === "string") {
			names.push(tokens[p++]!.text);
			if (!at(".")) break;
			p++;
		}
		if (names.length === 0 || names[0] === "inherit" || !at("=")) return null;
		p++;
		return names;
	};
	let base: string[] | null = null;
	const extra: string[] = [];
	const effective = () =>
		base === null ? { key: `extra-${setting}`, values: extra } : { key: setting, values: base };
	/** A binding's value, if it is the setting's list, then the rest of the binding. */
	const value = (key: string | undefined) => {
		if (key === setting || key === `extra-${setting}`) {
			const found = key === setting ? (base ??= []) : extra;
			if (tokens[p]?.kind === "string") found.push(...tokens[p]!.text.split(/\s+/));
			else if (at("[")) {
				for (p++; p < tokens.length && !at("]"); p++)
					if (tokens[p]!.kind === "string") found.push(tokens[p]!.text);
				p++;
			}
		}
		skip();
	};
	if (!at("{")) return effective();
	p++;
	while (p < tokens.length && !at("}")) {
		const names = path();
		if (names === null) skip();
		else if (names[0] !== "nixConfig") skip();
		else if (names.length > 1) value(names[1]);
		else if (!at("{")) skip();
		else {
			p++;
			while (p < tokens.length && !at("}")) {
				const inner = path();
				if (inner === null) skip();
				else value(inner[0]);
			}
			p++;
			skip();
		}
	}
	return effective();
}

/** Why `flake` does not substitute from Kixel Quest's cache, or null when its `nixConfig` lists it and trusts its key. */
function cacheProblem(flake: string): string | null {
	const substituters = nixSetting(flake, "substituters");
	if (!substituters.values.some((url) => url.replace(/\/$/, "") === NIX_CACHE))
		return `${MANIFEST_FILE}: the repository opts into Kixel Quest, so flake.nix's nixConfig must list ${NIX_CACHE} in ${substituters.key}`;
	const keys = nixSetting(flake, "trusted-public-keys");
	if (!keys.values.includes(NIX_CACHE_KEY))
		return `${MANIFEST_FILE}: the repository opts into Kixel Quest, so flake.nix's nixConfig must list ${NIX_CACHE_KEY} in ${keys.key}`;
	return null;
}

/**
 * What `quest check` and `quest merge` report about a repository's quest.toml, if it has one, read with `read`. A
 * quest.toml opts the repository into Kixel Quest, which needs Nix: a regular root flake.nix substituting from its
 * cache, even when every task sets `nix = false`.
 */
export function manifestProblems(read: (path: string) => RootFile): string[] {
	const parsed = parseRoot(read);
	if (parsed === null) return [];
	if (parsed.manifest === null) return parsed.problems;
	const flake = read("flake.nix");
	if (flake?.kind !== "file") {
		const missing = flake === null ? "there is no flake.nix" : "flake.nix is a symlink, not a regular file";
		return [`${MANIFEST_FILE}: the repository opts into Kixel Quest, which needs Nix, but ${missing} at its root`];
	}
	const cache = cacheProblem(flake.text);
	return cache === null ? [] : [cache];
}

/**
 * The variable a repository's dev shell sets to its root. `IN_NIX_SHELL` alone cannot tell this repository's dev
 * shell from another's, whose toolchain would then run the task.
 */
export const DEV_SHELL = "QUEST_DEV_SHELL";

/**
 * The caller's variables a keyed unit gets over the dev shell's, each recorded in its digest by value, as is the
 * shell's own where the caller sets none: the locale and time zone, `CI`, which test frameworks such as insta read,
 * and the flags Cargo, rustc, and nextest build and test with. Every variable neither these, the carried ones, nor the
 * shell names is cleared, so nothing outside the digest reaches it.
 */
const KEYED_VARIABLES = [
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TZ",
	"CI",
	"RUSTFLAGS",
	"RUSTDOCFLAGS",
	"CARGO_ENCODED_RUSTFLAGS",
	"CARGO_ENCODED_RUSTDOCFLAGS",
	"CARGO_INCREMENTAL",
	"CARGO_NET_OFFLINE",
];

/**
 * Prefixes of keyed variables, such as `CARGO_PROFILE_DEV_DEBUG`, `CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER`, and
 * `NEXTEST_PROFILE`, less the carried ones that only place or size a build, such as `CARGO_TARGET_DIR`.
 */
const KEYED_PREFIXES = ["CARGO_PROFILE_", "CARGO_BUILD_", "CARGO_TARGET_", "NEXTEST_"];

/**
 * The caller's variables the dev shell's captured environment starts from, unrecorded: where it runs, as whom, and how
 * Nix, Quest's gate, and mbx reach their state and credentials, none of which a passing result depends on. A location
 * varies by session, such as `TMPDIR`, so keying it would miss every time. `PATH` differs between a host's sessions
 * while a keyed task takes its tools from the dev shell, which puts its own first. Windows needs its own to start any
 * program.
 */
const CARRIED_VARIABLES = [
	"PATH",
	"HOME",
	"CARGO_HOME",
	"CARGO_TARGET_DIR",
	"CARGO_BUILD_TARGET_DIR",
	"CARGO_BUILD_JOBS",
	"SSH_AUTH_SOCK",
	"GH_TOKEN",
	"GITHUB_TOKEN",
	"CLAUDE_CODE_SESSION_ID",
	"CODEX_THREAD_ID",
	"NIX_USER_CONF_FILES",
	"XDG_CONFIG_DIRS",
	"XDG_DATA_DIRS",
	"USER",
	"LOGNAME",
	"TERM",
	"TMPDIR",
	"XDG_CACHE_HOME",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_RUNTIME_DIR",
	"NIX_CONFIG",
	"NIX_REMOTE",
	"NIX_SSL_CERT_FILE",
	"SSL_CERT_FILE",
	"SYSTEMROOT",
	"WINDIR",
	"COMSPEC",
	"PATHEXT",
	"USERPROFILE",
	"APPDATA",
	"LOCALAPPDATA",
	"TEMP",
	"TMP",
];

/**
 * Prefixes of carried variables: Quest's gate (admission, priority, its record), mbx's cache configuration, and AWS
 * credentials and profiles, such as mbx's remote reads.
 */
const CARRIED_PREFIXES = ["QUEST_GATE_", "MBX_", "AWS_"];

/**
 * Each Cargo configuration file that Cargo reads from the repository's root, with its text: one in the root's
 * `.cargo`, which may be ignored and so missing from the tree's files, and in each directory above it, then the Cargo
 * home's, which `HOME` and `CARGO_HOME` name; or the path of one that exists but
 * cannot be read, which no digest can name.
 */
function cargoConfigs(top: string, env: NodeJS.ProcessEnv): [string, string][] | { unreadable: string } {
	const dirs: string[] = [];
	for (let dir = top; ; dir = dirname(dir)) {
		dirs.push(join(dir, ".cargo"));
		if (dirname(dir) === dir) break;
	}
	// Cargo, run from the repository's root, resolves a relative home from there.
	const home = env.CARGO_HOME ? resolve(top, env.CARGO_HOME) : env.HOME ? resolve(top, env.HOME, ".cargo") : null;
	if (home !== null) dirs.push(home);
	const found: [string, string][] = [];
	for (const dir of dirs)
		for (const name of ["config", "config.toml"]) {
			const path = join(dir, name);
			let text: string;
			try {
				text = readFileSync(path, "utf8");
			} catch (error) {
				if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
				return { unreadable: path };
			}
			found.push([path, text]);
		}
	return found;
}

/**
 * The variables of `env` named in `names`, or carrying a prefix in `prefixes` and not named in `except`, sorted by
 * name; Windows ignores case.
 */
function variables(
	env: NodeJS.ProcessEnv,
	names: string[],
	prefixes: string[] = [],
	except: string[] = [],
): [string, string][] {
	const fold = (name: string) => (process.platform === "win32" ? name.toUpperCase() : name);
	const wanted = new Set(names.map(fold));
	const unwanted = new Set(except.map(fold));
	return Object.entries(env)
		.filter((entry): entry is [string, string] => {
			const [name, value] = entry;
			const folded = fold(name);
			if (value === undefined || unwanted.has(folded)) return false;
			return wanted.has(folded) || prefixes.some((prefix) => folded.startsWith(prefix));
		})
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Whether `env` is a dev shell entered for the repository at `top`. */
export function inDevShell(env: NodeJS.ProcessEnv, top: string): boolean {
	const shell = env[DEV_SHELL];
	if (!shell) return false;
	try {
		return realpathSync(shell) === realpathSync(top);
	} catch {
		return false;
	}
}

/** The merge base of `ref` and HEAD, and every path changed since, tracked or untracked, both sides of a rename. */
function changes(top: string, ref: string): { base: string; changed: string[] } {
	let base: string;
	try {
		base = git(top, ["merge-base", ref, "HEAD"]);
	} catch (error) {
		throw new Error(
			`cannot find the merge base of ${ref} and HEAD; fetch its history or pass --base: ${(error as Error).message}`,
		);
	}
	const paths = (args: string[]) => git(top, args).split("\0").filter(Boolean);
	const changed = new Set([
		...paths(["diff", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", base]),
		...paths(["ls-files", "--others", "--exclude-standard", "-z"]),
	]);
	return { base, changed: [...changed].sort() };
}

/** Run, or with `query` print, the tasks `options` picks, returning the exit status. */
export async function run(options: RunOptions, io: RunIO): Promise<number> {
	if (!options.query) {
		const host = nativeOs();
		const foreign = options.os.filter((os) => os !== host);
		if (foreign.length > 0)
			throw new Error(
				`quest run executes only this host's (${host}) tasks, not ${foreign.map((os) => `${os}'s`).join(" or ")}; --query lists any operating system's`,
			);
	}
	const top = git(options.root, ["rev-parse", "--show-toplevel"]);
	const manifest = readManifest(top);
	let base: string | null = null;
	let changed: string[] | null = null;
	if (!options.all) {
		const ref = options.base ?? (io.env.QUEST_LAND_BASE || `origin/${manifest.repo.merge}`);
		({ base, changed } = changes(top, ref));
		io.stderr(`quest: base ${ref} (${base.slice(0, 12)}), ${changed.length} changed paths\n`);
	}
	const pick = (os: Host[], only: string[] | null) => pickTasks(manifest, { tier: options.tier, only, changed, os });
	// Checks --only against every requested operating system at once.
	const tasks = pick(options.os, options.only);
	const startedAt = io.now();

	if (options.query) {
		// Each operating system picks its own tasks, and what they run after.
		const include = options.os.flatMap((os) => {
			const here = (name: string) => manifest.tasks.some((task) => task.name === name && task.os.includes(os));
			return pick([os], options.only?.filter(here) ?? null).map((task) => ({
				task: task.name,
				os,
				tier: task.tier,
				after: task.after,
				nix: task.nix,
				capabilities: task.capabilities,
				caches: task.caches,
			}));
		});
		io.stdout(`${JSON.stringify({ include })}\n`);
		return 0;
	}
	// An opted-in host logs what the run used and what caching and the diff saved it.
	const consent = hostMetricsConsent(io.env);
	const capture = consent !== undefined;
	/** Each unit's record for the cache-savings log, by unit. */
	const savings = new Map<Unit, UnitSaving>();
	let devShellEvalMs: number | null = null;
	let devShellCaptureMs: number | null = null;
	let nixStats: NixLog | null = null;
	const logSavings = async (units: Unit[]) => {
		if (consent === undefined) return;
		// The tier's tasks the diff left out, whose savings a server rollup estimates from their history.
		const skipped =
			changed === null || options.only !== null
				? []
				: pickTasks(manifest, { tier: options.tier, only: null, changed: null, os: options.os })
						.filter((each) => !tasks.some((task) => task.name === each.name))
						.map((each) => blankSaving({ unit: each.name, task: each.name, crate: null }, "skipped-diff"));
		await consent(() =>
			logCacheSavings(
				{
					kind: "run",
					at: isoTime(startedAt),
					repository: repository(top),
					tier: options.tier,
					devShellEvalMs,
					devShellCaptureMs,
					nix: nixStats?.summary() ?? null,
					units: [
						...units.flatMap((unit) => {
							const saving = savings.get(unit);
							return saving === undefined ? [] : [saving];
						}),
						...skipped,
					],
				},
				io.now(),
				io.env,
			),
		).catch(warnHostMetrics);
	};
	if (tasks.length === 0) {
		io.stderr("quest: no task to run\n");
		await logSavings([]);
		return 0;
	}

	// Every program is found before any task starts, so a missing one fails the run rather than one task.
	const problem = flakeProblem(workingTree(top), tasks);
	if (problem !== null) throw new Error(problem);
	const local = options.cache && options.localCache !== false;
	const remote = options.cache && options.remoteCache !== false;
	const caching = (local || remote) && tasks.some((task) => task.cache);
	const taskEnv = taskCacheEnvironment(io.env, false);
	const keyedCaller = taskCacheEnvironment(taskEnv, true);
	// The cache fingerprints the flake's dev shell with Nix even from inside a dev shell.
	const fingerprint = caching && tasks.some((task) => task.nix);
	const nix = fingerprint ? requireProgram("nix", io.env) : null;
	// What the run's Nix substitutes, by cache; the repository's own caches keep their names.
	if (capture && tasks.some((task) => task.nix))
		nixStats = nixLog(nixSetting(readFileSync(join(top, "flake.nix"), "utf8"), "substituters").values);
	const timed = <T>(action: () => T): [T, number] => {
		const begun = io.now();
		const value = action();
		return [value, io.now() - begun];
	};
	let shell: ReturnType<typeof devShell> | null = null;
	if (nix !== null) [shell, devShellEvalMs] = timed(() => devShell(nix, top, keyedCaller, nixStats ?? undefined));
	// The environment a keyed unit runs in directly: the dev shell's, its hook run, captured once from the carried
	// variables alone, so the shell's own values, a Cargo home its hook sets included, are told apart from the caller's.
	// The caller's keyed variables go over it, and the digest records the keyed variables that result, whether the
	// shell or the caller set them, so a hook that reads flags from an untracked file cannot replay a stale pass.
	const carried = Object.fromEntries(variables(keyedCaller, CARRIED_VARIABLES, CARRIED_PREFIXES));
	let captured: Record<string, string> | null = null;
	if (shell !== null)
		[captured, devShellCaptureMs] = timed(() => shellEnvironment(nix!, top, carried, nixStats ?? undefined));
	// mbx's Cargo shim, which Quest's setup-nix action names, goes back in front of the shell's Cargo.
	if (captured !== null && io.env.MBX_CARGO_SHIM_DIR)
		captured.PATH = `${io.env.MBX_CARGO_SHIM_DIR}${delimiter}${captured.PATH ?? ""}`;
	const keyedEnv: NodeJS.ProcessEnv | null =
		captured === null
			? null
			: {
					...captured,
					...Object.fromEntries(variables(keyedCaller, KEYED_VARIABLES, KEYED_PREFIXES, CARRIED_VARIABLES)),
				};
	const keyedEffective =
		keyedEnv === null ? [] : variables(keyedEnv, KEYED_VARIABLES, KEYED_PREFIXES, CARRIED_VARIABLES);
	// This repository's dev shell, already entered, runs a Nix task the cache keys none of directly, and a keyed one in
	// the captured environment, the shell its digest names however stale the entered one is.
	const direct = inDevShell(io.env, top);
	// This Quest's own gate measures each unit for the log; an older one on PATH may not take --metrics-out.
	const own = capture && io.entry !== undefined;
	const [gateExe, ...gatePrefix] = own ? questExecutable(io.entry!) : [requireProgram("quest", io.env)];
	const programs = {
		bash: requireProgram("bash", io.env),
		nix: nix ?? (!direct && tasks.some((task) => task.nix) ? requireProgram("nix", io.env) : null),
	};
	// Sets the environment of a task run outside `nix develop`, whose dev shell has its own `env`. It runs by name,
	// since a multi-call coreutils, which its resolved path can be, picks the tool by the name it runs as.
	if (tasks.some((task) => Object.keys(task.environment).length > 0 && (!task.nix || direct)))
		requireProgram("env", io.env);
	// After the subcommand, where `quest gate` still unwraps `nix develop ... --command` to name the task's command.
	const nixFlags = nixStats === null ? [] : NIX_JSON_LOG;
	// `nix develop` puts the dev shell's tools first on PATH, so mbx's Cargo shim goes back in front there too.
	const inShell = (argv: string[]): string[] =>
		io.env.MBX_CARGO_SHIM_DIR
			? [programs.nix!, "develop", ...nixFlags, top, "--command", "sh", "-c", SHIM_FIRST, "sh", ...argv]
			: [programs.nix!, "develop", ...nixFlags, top, "--command", ...argv];

	// A Cargo task runs once per crate, in the dev shell's Cargo for a Nix task. Every feature is on, so each crate's
	// closure holds the optional dependencies a task's own feature flags may build.
	let workspace: CargoWorkspace | null = null;
	const cargo = tasks.find((task) => task.cargo);
	if (cargo !== undefined) {
		const metadata = ["cargo", "metadata", "--locked", "--all-features", "--format-version", "1"];
		// The cache's digests read it, so it comes from the shell they name, in the environment a Cargo task gets: its
		// `environment`, and the registry credentials any Cargo task's pass list names. Inside `nix develop`, the task's
		// settings apply once the shell is entered, as a task's do.
		const passed = Object.fromEntries(
			variables(
				keyedCaller,
				tasks.flatMap((task) => (task.cargo ? task.pass : [])),
			),
		);
		const keyedMetadata = cargo.nix && keyedEnv !== null;
		const shelled = cargo.nix && keyedEnv === null && !direct;
		const env = shelled
			? taskEnv
			: { ...(keyedMetadata ? { ...keyedEnv, ...passed } : taskEnv), ...cargo.environment };
		const assigned = Object.entries(cargo.environment).map(([name, value]) => `${name}=${value}`);
		const argv = shelled
			? inShell([...(assigned.length === 0 ? [] : ["env", ...assigned]), ...metadata])
			: [requireProgram("cargo", env), ...metadata.slice(1)];
		const result = spawnSync(argv[0]!, argv.slice(1), {
			cwd: top,
			env,
			encoding: "utf8",
			maxBuffer: 1 << 30,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (result.error) throw result.error;
		const stderr = shelled && nixStats !== null ? nixStats.read(result.stderr) : result.stderr;
		if (result.status !== 0) throw new Error(`cargo metadata --locked failed:\n${stderr.trim()}`);
		// A dev shell's hook may print before Cargo's one line of JSON.
		workspace = cargoWorkspace(result.stdout.trim().split("\n").pop()!, top);
	}
	const units = tasks.flatMap<Unit>((task) =>
		task.cargo
			? workspace!.crates.map((crate) => ({ task, crate, name: `${task.name}:${crate.name}`, digest: null }))
			: [{ task, crate: null, name: task.name, digest: null }],
	);

	const cache = caching && local ? taskCache(io.env) : null;
	const hits = new Map<Unit, { result: TaskResult; latencyMs: number | null }>();
	const misses: { unit: Unit; key: TaskUnit }[] = [];
	/**
	 * The digest of everything `unit` reads in `files`, given the digests of the units it runs after, or why no digest
	 * can name it, while the run uses the cache.
	 */
	let digestOf:
		| ((
				unit: Unit,
				files: TreeFile[],
				prior: Map<Unit, string | null>,
		  ) => { digest: string } | { uncached: string })
		| null = null;
	if (caching) {
		const cargoManifest = workspace === null ? null : readFileSync(join(top, "Cargo.toml"), "utf8");
		digestOf = (unit, files, prior) => {
			const { task, crate } = unit;
			const read = inputFiles(
				task,
				files,
				manifest.repo.invalidateAll,
				crate === null ? null : { crate, workspace: workspace! },
			);
			// Tasks come after those they run after, whose digests each covers, since it may read what they wrote.
			const before = units.filter((each) => task.after.includes(each.task.name));
			const after = before.map((each) => prior.get(each) ?? null);
			if (read.some((file) => file.oid === DIRTY))
				return { uncached: "it reads a submodule with uncommitted changes" };
			if (crate !== null && crate.unlisted.length > 0)
				return {
					uncached: `cargo metadata lists no crate at ${crate.unlisted.join(", ")}, a path dependency it may build`,
				};
			// Nothing pins the host's tools, which is also why the manifest refuses `cache` on such a task.
			if (!task.nix) return { uncached: "it runs without Nix, which pins none of its tools" };
			// Cargo reads its configuration from the Cargo home the task runs with: the keyed environment's, then its
			// pass list's, then its environment table's.
			const effective: NodeJS.ProcessEnv = {
				...keyedEnv,
				...Object.fromEntries(variables(keyedCaller, task.pass)),
				...task.environment,
			};
			const cargoConfig = cargoConfigs(top, { HOME: effective.HOME, CARGO_HOME: effective.CARGO_HOME });
			if ("unreadable" in cargoConfig)
				return { uncached: `it cannot read the Cargo configuration ${cargoConfig.unreadable}` };
			const uncachedBefore = before.find((each) => (prior.get(each) ?? null) === null);
			if (uncachedBefore !== undefined)
				return { uncached: `it runs after ${uncachedBefore.name}, whose inputs no digest names` };
			const key = digest({
				// Raised whenever the digest's material changes meaning, so no earlier pass matches.
				version: 4,
				system: `${process.arch}-${process.platform}`,
				shell: shell!.derivation,
				run: task.run,
				environment: Object.entries(task.environment).sort(),
				variables: keyedEffective,
				// Read for each digest, so a pass is recorded only while the configuration it ran with still holds.
				cargoConfig,
				junit: task.junit,
				metrics: task.metrics,
				crate:
					crate === null
						? null
						: {
								name: crate.name,
								packages: crate.packages,
								manifest: workspaceManifest(cargoManifest!, crate.names),
							},
				files: read.map((file) => [file.path, file.mode, file.oid]),
				after,
			});
			return { digest: key };
		};
		const files = treeFiles(top);
		const digests = new Map<Unit, string | null>();
		for (const unit of units) {
			const key = digestOf(unit, files, digests);
			unit.digest = "digest" in key ? key.digest : null;
			digests.set(unit, unit.digest);
			if (!unit.task.cache) continue;
			if ("uncached" in key) {
				io.stderr(`quest: ${unit.name} is not cached, since ${key.uncached}\n`);
				continue;
			}
			const hit = await cache?.get(key.digest);
			if (hit !== undefined) hits.set(unit, { result: hit, latencyMs: null });
			else if (remote) {
				const request = taskKey(unit, key.digest);
				if (taskNamesFit(request)) misses.push({ unit, key: request });
				else
					io.stderr(
						`quest: ${unit.name} is not cached remotely, since its task or crate name does not fit the remote key\n`,
					);
			}
		}
	}
	const remoteCache = misses.length === 0 ? null : await remoteTaskCache(top, io, !local);
	if (remoteCache !== null) {
		const found = await remoteCache.lookup(misses.map(({ key }) => key));
		for (const [index, { unit }] of misses.entries()) {
			const hit = found[index];
			if (hit && validReports(unit.task, hit.result)) hits.set(unit, hit);
		}
	}
	// A unit is keyed when its digest names a pass: a cached one's, or one a keyed unit's digest covers through
	// `after`, since what it writes under that digest must not vary either. Units come after those they run after.
	const keyed = new Set<Unit>();
	for (const unit of [...units].reverse())
		if (
			unit.digest !== null &&
			(unit.task.cache || [...keyed].some((each) => each.task.after.includes(unit.task.name)))
		)
			keyed.add(unit);
	// A keyed unit runs the dev shell's Bash, and `env` when it has an environment table, found before any task starts.
	const keyedBash = keyedEnv === null ? null : requireProgram("bash", keyedEnv);
	if ([...keyed].some((unit) => Object.keys(unit.task.environment).length > 0)) requireProgram("env", keyedEnv!);
	// A directory this run creates, so no other run's or earlier run's report passes for this one's, and nothing
	// else is touched; creating it is atomic, so two runs cannot share it.
	const report = options.report === undefined ? null : resolve(options.report);
	if (report !== null) {
		mkdirSync(dirname(report), { recursive: true });
		try {
			mkdirSync(report);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			throw new Error(`--report ${options.report} already exists; name a new directory`);
		}
	}
	// Each unit's environment: the caller's, or for a keyed unit only the variables its digest names or that carry
	// no result, so a flag such as RUSTFLAGS never reaches a task whose pass is replayed without it.
	const quest: NodeJS.ProcessEnv = { QUEST_TIER: options.tier };
	if (capture) quest.QUEST_GATE_CONTEXT = gateContext(io.env);
	if (base !== null) quest.QUEST_BASE = base;
	const callers: NodeJS.ProcessEnv = { ...taskEnv };
	delete callers.QUEST_BASE;
	// Each task's gate leads a process group of its own, out of reach of a terminal's or an enclosing owner's group
	// signals, and this run stands in for them as Quest's group owner does (see `GROUP`): it signals the whole group,
	// so a gate whose enclosing owner holds its command, which then passes on nothing, still stops. Windows has no
	// process groups; its console delivers Ctrl-C to every process.
	const detached = process.platform !== "win32";
	if (detached) quest[GROUP] = "1";
	const envOf = (unit: Unit): NodeJS.ProcessEnv => ({
		...(keyed.has(unit) ? { ...keyedEnv, ...Object.fromEntries(variables(keyedCaller, unit.task.pass)) } : callers),
		...quest,
		...(capture
			? { QUEST_RUN_TASK: unit.task.name, QUEST_CRATE: unit.crate?.name }
			: unit.crate === null
				? {}
				: { QUEST_CRATE: unit.crate.name }),
	});

	const width = Math.max(...units.map((unit) => unit.name.length));
	const command = (unit: Unit): string[] => {
		const { task } = unit;
		// The environment applies inside the dev shell, so the gate and Nix keep the caller's PATH, and before the
		// task's Bash starts, so it reads a BASH_ENV the task sets. `env` sets it, since a launcher Bash would run an
		// inherited BASH_ENV a second time.
		const script = ["-eo", "pipefail", "-c", task.run];
		const assigned = Object.entries(task.environment).map(([name, value]) => `${name}=${value}`);
		const launch = assigned.length === 0 ? [] : ["env", ...assigned];
		if (keyed.has(unit)) return [...launch, keyedBash!, ...script];
		if (task.nix && !direct) return inShell([...launch, "bash", ...script]);
		return [...launch, programs.bash, ...script];
	};

	const outcomes = new Map<Unit, Outcome>();
	const running = new Map<Unit, ChildProcess>();
	/** How each unit that passed or ran got its outcome, for the summary: a cached pass, or its run's seconds. */
	const results = new Map<Unit, "hit" | string>();
	/** Each malformed report, by unit, which fails the run once its tasks finish. */
	const refused: string[] = [];
	const writes: Promise<void>[] = [];
	let writeFailure: unknown;
	const writing = (write: Promise<void>) =>
		writes.push(
			write.catch((error: unknown) => {
				writeFailure ??= error;
			}),
		);
	let stopping = false;
	// Where each unit's gate writes its measures, private to this run; Windows gates measure none.
	const metricsDir = own && process.platform !== "win32" ? mkdtempSync(join(tmpdir(), "quest-run-")) : null;
	const cancel = interrupts();
	/** Signal every task: each gate's whole process group, or on Windows end the gate, whose job ends the rest. */
	const signalAll = (signal: NodeJS.Signals) => {
		for (const child of running.values()) {
			if (!detached || child.pid === undefined) child.kill(signal);
			else signalGroup(child.pid, signal);
		}
	};
	// As a group owner, the first signal goes to every group and a second kills them. A nested gate leaves that kill
	// to this run, since its command is in its group; an outermost one owns its command in a group or scope of its
	// own, which it kills at its own second signal, so it gets the signal again instead.
	const nested = io.env.QUEST_GATE_ADMITTED === "1";
	const unfollow = follow(
		cancel,
		() => {
			stopping = true;
			if (detached) signalAll(requested(cancel.signal));
		},
		() => {
			if (detached) signalAll(nested ? "SIGKILL" : requested(cancel.signal));
		},
	);
	try {
		await new Promise<void>((done) => {
			const schedule = () => {
				for (const [index, unit] of units.entries()) {
					if (outcomes.has(unit) || running.has(unit)) continue;
					const { task } = unit;
					const before = units.filter((each) => task.after.includes(each.task.name));
					const blocker = before.find((each) => {
						const outcome = outcomes.get(each);
						return outcome !== undefined && outcome !== "passed";
					});
					// A task's crates run one at a time, since they share its reports and Cargo's build lock.
					const previous = units[index - 1]?.task === task ? units[index - 1] : undefined;
					if (blocker !== undefined) {
						outcomes.set(unit, "skipped");
						io.stderr(`quest: ${unit.name} skipped, since ${blocker.task.name} did not pass\n`);
					} else if (
						!stopping &&
						before.every((each) => outcomes.get(each) === "passed") &&
						(previous === undefined || outcomes.has(previous))
					) {
						const hit = hits.get(unit);
						if (hit === undefined) start(unit);
						else replay(unit, hit.result, hit.latencyMs);
					}
				}
				if (running.size === 0) done();
			};
			/** Record how `unit` ended, which `schedule` then acts on. */
			const finish = (unit: Unit, outcome: Outcome, line: string) => {
				outcomes.set(unit, outcome);
				io.stderr(`quest: ${unit.name} ${outcome}${line}\n`);
				if (outcome === "failed" && options.failFast && !stopping) {
					stopping = true;
					signalAll("SIGTERM");
				}
			};
			/**
			 * Pass `unit` on a recorded pass of the same inputs, writing the reports it recorded where the task declares
			 * them, so no earlier run's report stands in for them, and under --report.
			 */
			const replay = (unit: Unit, hit: TaskResult, remoteLatencyMs: number | null) => {
				const destination = reportDir(report, unit);
				try {
					for (const { path, name } of declared(unit.task)) {
						const file = join(top, path);
						rmSync(file, { force: true });
						const recorded = hit.reports.find((each) => each.name === name);
						if (recorded === undefined) continue;
						mkdirSync(dirname(file), { recursive: true });
						writeFileSync(file, Buffer.from(recorded.base64, "base64"));
					}
					if (destination !== null) {
						mkdirSync(destination, { recursive: true });
						for (const { name, base64 } of hit.reports)
							writeFileSync(join(destination, name), Buffer.from(base64, "base64"));
					}
				} catch (error) {
					finish(unit, "failed", `: cannot copy its cached reports: ${(error as Error).message}`);
					return;
				}
				outcomes.set(unit, "passed");
				results.set(unit, "hit");
				if (cache !== null && remoteLatencyMs !== null) writing(cache.set(unit.digest!, hit));
				if (capture)
					savings.set(
						unit,
						hitSaving(
							savingName(unit),
							remoteLatencyMs === null ? "hit-local" : "hit-remote",
							hit,
							remoteLatencyMs,
						),
					);
				io.stderr(`quest: ${unit.name} passed, cached (hit)\n`);
			};
			const start = (unit: Unit) => {
				const { task } = unit;
				const outputs = declared(task);
				try {
					for (const { path } of outputs) rmSync(join(top, path), { force: true });
				} catch (error) {
					finish(unit, "failed", `: cannot remove an earlier report: ${(error as Error).message}`);
					return;
				}
				const started = io.now();
				const metricsOut = metricsDir === null ? null : join(metricsDir, `${units.indexOf(unit)}.json`);
				const argv = programCommand(
					gateExe!,
					[
						...gatePrefix,
						"gate",
						...(metricsOut === null ? [] : ["--metrics-out", metricsOut]),
						...command(unit),
					],
					io.env,
				);
				io.stderr(`quest: ${unit.name} started\n`);
				const child = spawn(argv.file, argv.args, {
					cwd: top,
					env: envOf(unit),
					stdio: ["ignore", "pipe", "pipe"],
					detached,
					windowsVerbatimArguments: argv.windowsVerbatimArguments,
				});
				running.set(unit, child);
				const prefix = `${unit.name.padEnd(width)} | `;
				// Nix's JSON log of a unit run through `nix develop`, tallied and printed as its text. A task's own Nix
				// logging JSON to the same stderr counts too, its lines printed as text.
				const nixLine = nixStats !== null && command(unit)[0] === programs.nix ? nixStats.stream() : undefined;
				const lines = [
					prefixed(prefix, child.stdout!, io.stdout),
					prefixed(prefix, child.stderr!, io.stderr, nixLine),
				];
				let failure: string | null = null;
				child.on("error", (error) => {
					failure = error.message;
				});
				child.on("close", (code, signal) => {
					for (const flush of lines) flush();
					running.delete(unit);
					const seconds = (io.now() - started) / 1000;
					results.set(unit, `${seconds.toFixed(1)}s`);
					const status = failure ?? (code === 0 ? null : `exit ${code ?? signal}`);
					let problems: string[];
					let malformed: string[] = [];
					let reports: TaskResult["reports"] = [];
					try {
						const collected = collect(top, outputs, status === null, reportDir(report, unit));
						({ problems, refused: malformed } = collected);
						reports = collected.valid.map(({ name, bytes }) => ({
							name,
							base64: bytes.toString("base64"),
						}));
					} catch (error) {
						problems = [`cannot collect its reports: ${(error as Error).message}`];
					}
					const measured = metricsOut === null ? null : unitMeasures(metricsOut);
					if (capture)
						savings.set(unit, {
							...blankSaving(savingName(unit), "ran"),
							seconds,
							cpuMs: measured?.cpuMs ?? null,
							peakMemBytes: measured?.peakMemBytes ?? null,
							reportBytes: reportBytes(reports),
						});
					// A malformed report fails the run, not the task, so the tasks after it still run.
					for (const each of malformed) {
						refused.push(`${unit.name}: ${each}`);
						io.stderr(`quest: ${unit.name} left out ${each}\n`);
					}
					if (status === null && problems.length === 0) {
						finish(unit, "passed", ` in ${seconds.toFixed(1)}s`);
						// A pass counts for the inputs the digest named only while nothing changed them as the task ran,
						// such as an edit saved meanwhile. One with a malformed report is never recorded, since a hit
						// replays its reports unchecked.
						const upload = remoteCache?.upload;
						const record =
							(cache !== null || upload !== undefined) &&
							task.cache &&
							unit.digest !== null &&
							malformed.length === 0;
						// Caught here, since a throw from this handler would end the run while other tasks still run.
						let changed: string | null = null;
						if (record)
							try {
								// Its prerequisites' digests are read again too, since their inputs, such as a Cargo
								// configuration, may have changed while it ran.
								const files = treeFiles(top);
								const fresh = new Map<Unit, string | null>();
								const prerequisites = new Set<Unit>([unit]);
								for (const each of [...units].reverse())
									if ([...prerequisites].some((later) => later.task.after.includes(each.task.name)))
										prerequisites.add(each);
								for (const each of units) {
									if (!prerequisites.has(each)) continue;
									const again = digestOf!(each, files, fresh);
									fresh.set(each, "digest" in again ? again.digest : null);
								}
								if (fresh.get(unit) !== unit.digest) changed = "its inputs changed while it ran";
							} catch (error) {
								changed = `its inputs could not be read again: ${(error as Error).message}`;
							}
						if (changed !== null) io.stderr(`quest: ${unit.name} is not cached, since ${changed}\n`);
						else if (record) {
							const pass: TaskResult = {
								task: task.name,
								crate: unit.crate?.name ?? null,
								seconds,
								reports,
								// What a later hit saves, measured only on an opted-in host.
								...(capture
									? {
											resources: {
												provenance: "local" as const,
												cpuMs: measured?.cpuMs ?? null,
												peakMemBytes: measured?.peakMemBytes ?? null,
												ioReadBytes: measured?.ioReadBytes ?? null,
												ioWriteBytes: measured?.ioWriteBytes ?? null,
											},
										}
									: {}),
							};
							writing(
								(async () => {
									// If publication fails, a subsequent run must still miss locally and try it again.
									if (upload !== undefined) {
										const result =
											pass.resources !== undefined && !hostMetricsEnabled(io.env)
												? { ...pass, resources: undefined }
												: pass;
										await upload(taskKey(unit, unit.digest!), result);
									}
									await cache?.set(unit.digest!, pass);
								})(),
							);
						}
					} else {
						const why = [...(status === null ? [] : [status]), ...problems].join("; ");
						finish(
							unit,
							stopping && status !== null ? "cancelled" : "failed",
							` in ${seconds.toFixed(1)}s: ${why}`,
						);
					}
					schedule();
				});
			};
			schedule();
		});
	} finally {
		unfollow();
		cancel.close();
		if (metricsDir !== null) rmSync(metricsDir, { recursive: true, force: true });
	}

	await Promise.all(writes);
	await logSavings(units);
	if (writeFailure !== undefined)
		throw new Error(
			`cannot record a pass in the task cache: ${writeFailure instanceof Error ? writeFailure.message : String(writeFailure)}`,
		);

	const counts = new Map<Outcome, number>();
	for (const unit of units) {
		const outcome = outcomes.get(unit) ?? "skipped";
		counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
		const result = results.get(unit);
		if (result === "hit") io.stderr(`quest: cached (hit) ${unit.name}\n`);
		else if (result !== undefined)
			io.stderr(`quest: ran ${unit.name} (${result}${outcome === "passed" ? "" : `, ${outcome}`})\n`);
	}
	const cached = [...results.values()].filter((result) => result === "hit").length;
	io.stderr(
		`quest: ${OUTCOMES.flatMap((each) =>
			counts.has(each)
				? [`${counts.get(each)} ${each}${each === "passed" && cached > 0 ? ` (${cached} cached)` : ""}`]
				: [],
		).join(", ")}\n`,
	);
	if (refused.length > 0)
		io.stderr(
			`quest: ${refused.length} malformed ${refused.length === 1 ? "report" : "reports"} left out:\n${refused.map((each) => `  ${each}\n`).join("")}`,
		);
	if (cancel.signal.aborted) return cancelled(cancel.signal);
	return counts.has("failed") || counts.has("cancelled") || refused.length > 0 ? 1 : 0;
}

const OUTCOMES = ["passed", "failed", "cancelled", "skipped"] as const;
type Outcome = (typeof OUTCOMES)[number];

/** One run of a task: the task itself, or one crate of a Cargo task. */
interface Unit {
	task: ManifestTask;
	crate: CargoCrate | null;
	/** The task's name, then `:` and the crate's for one crate. */
	name: string;
	/** The digest of everything it reads, when the run uses the cache. */
	digest: string | null;
}

const savingName = (unit: Unit) => ({ unit: unit.name, task: unit.task.name, crate: unit.crate?.name ?? null });
const taskKey = (unit: Unit, digest: string): TaskUnit => ({
	task: unit.task.name,
	crate: unit.crate?.name ?? null,
	digest,
});

/** What a unit's gate measured, from the file its `--metrics-out` wrote, or null when it wrote none it could read. */
function unitMeasures(path: string): UnitMetrics | null {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		// A gate that measured nothing, as one nested in an enclosing gate's scope, writes no file.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnHostMetrics(error);
		return null;
	}
	try {
		const value = JSON.parse(text) as Record<string, unknown>;
		const reading = (field: keyof UnitMetrics) => {
			const each = value[field];
			return typeof each === "number" && Number.isFinite(each) && each >= 0 ? each : null;
		};
		return {
			cpuMs: reading("cpuMs"),
			peakMemBytes: reading("peakMemBytes"),
			ioReadBytes: reading("ioReadBytes"),
			ioWriteBytes: reading("ioWriteBytes"),
		};
	} catch (error) {
		warnHostMetrics(error);
		return null;
	}
}

/** Where `--report` copies `unit`'s reports: `<dir>/<task>`, then `/<crate>` for one crate's. */
function reportDir(report: string | null, unit: Unit): string | null {
	if (report === null) return null;
	return unit.crate === null ? join(report, unit.task.name) : join(report, unit.task.name, unit.crate.name);
}

/** The reports `task` declares, each with the name `--report` gives its copy. */
function declared(task: ManifestTask): { path: string; name: "junit.xml" | "metrics.json" }[] {
	return [
		...(task.junit === null ? [] : [{ path: task.junit, name: "junit.xml" as const }]),
		...(task.metrics === null ? [] : [{ path: task.metrics, name: "metrics.json" as const }]),
	];
}

/** A remote pass must carry exactly the valid reports the task would have written. */
function validReports(task: ManifestTask, hit: TaskResult): boolean {
	const outputs = declared(task);
	return (
		hit.reports.length === outputs.length &&
		outputs.every(({ name }) => {
			const report = hit.reports.find((each) => each.name === name);
			return report !== undefined && reportProblem(name, Buffer.from(report.base64, "base64")) === null;
		})
	);
}

/** What `collect` found wrong with a task's reports. */
interface Collected {
	/** What fails the task: a passing task must write every report it declares. */
	problems: string[];
	/** Each report Kixel Quest would refuse, and why, which is left out of `--report`'s directory and fails the run. */
	refused: string[];
	/** The bytes of each valid report as checked, which `--report` and the cache both take, so neither gets others. */
	valid: { name: "junit.xml" | "metrics.json"; bytes: Buffer }[];
}

/** Check the reports a task wrote and copy the valid ones under `destination`. */
function collect(
	top: string,
	outputs: { path: string; name: "junit.xml" | "metrics.json" }[],
	passed: boolean,
	destination: string | null,
): Collected {
	const collected: Collected = { problems: [], refused: [], valid: [] };
	for (const { path, name } of outputs) {
		const file = join(top, path);
		if (!existsSync(file)) {
			if (passed) collected.problems.push(`it did not write ${path}`);
			continue;
		}
		const bytes = readFileSync(file);
		const problem = reportProblem(name, bytes);
		if (problem !== null) {
			collected.refused.push(`${path} is malformed: ${problem}`);
			continue;
		}
		collected.valid.push({ name, bytes });
		if (destination !== null) {
			mkdirSync(destination, { recursive: true });
			writeFileSync(join(destination, name), bytes);
		}
	}
	return collected;
}

/**
 * Write each line `stream` carries with `prefix`, as `transform` rewrites it or drops it with null, returning the
 * function that writes a last unterminated line.
 */
function prefixed(
	prefix: string,
	stream: NodeJS.ReadableStream,
	write: (text: string) => void,
	transform: (line: string) => string | null = (line) => line,
): () => void {
	let rest = "";
	const emit = (line: string) => {
		const text = transform(line);
		if (text !== null) for (const each of text.split("\n")) write(`${prefix}${each}\n`);
	};
	stream.setEncoding("utf8");
	stream.on("data", (chunk: string) => {
		const lines = (rest + chunk).split("\n");
		rest = lines.pop()!;
		for (const line of lines) emit(line);
	});
	return () => {
		if (rest !== "") emit(rest);
		rest = "";
	};
}
