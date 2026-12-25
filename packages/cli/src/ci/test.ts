// `quest test`: the tasks a repository's quest.toml declares, picked for a tier and a change, each through
// `quest gate` and, for a Nix task, in the repository's dev shell, with every task whose `after` tasks passed
// running at once, and a task whose inputs this host already saw pass taking that pass instead of running.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
	appendFileSync,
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
	type CargoBaseline,
	HOST_METRICS_LIMITS,
	type Host,
	MANIFEST_FILE,
	type Manifest,
	type ManifestTask,
	matches,
	parseQuestManifest,
	pickTasks,
	reachedPaths,
	SHIM_FIRST,
	shellPatterns,
	splitJunit,
	type TaskResult,
	type TaskTier,
	type TaskUnit,
	taskNamesFit,
	type UnitSaving,
	unitMatches,
	unitNameSegment,
} from "@kixel-ai/quest-core";
import { GitError, git } from "../sys/git";
import { cancelled, follow, GROUP, interrupts, requested, signalGroup } from "../sys/interrupt";
import { programCommand, questExecutable, requireProgram, which } from "../sys/program";
import { missedOwner, questScope } from "../sys/supervise";
import { gateContext, isoTime, repository, type UnitMetrics } from "../telemetry/host-runs";
import { decode, junitReport, reportProblem } from "../telemetry/reports";
import { hostMetricsConsent, warnHostMetrics } from "../telemetry/telemetry-config";
import { blankSaving, hitSaving, logCacheSavings, reportBytes } from "./cache-savings";
import { hostCpuFeatures } from "./cpu-features";
import { GROUP_TREE } from "./gate";
import { CANCEL_GRACE } from "./gate-lifetime";
import { bunLockBase, type JsPackage, type JsWorkspace, jsWorkspace } from "./js-workspace";
import { NIX_JSON_LOG, type NixLog, nixLog } from "./nix-log";
import {
	applyShellEnvironmentDelta,
	type CargoConfigs,
	type CargoCrate,
	type CargoWorkspace,
	cachedDevShell,
	cachedShellEnvironment,
	cargoConfigs,
	cargoLockReach,
	cargoWorkspace,
	DEV_SHELL,
	DIRTY,
	devShell,
	digest,
	EVERY_UNIT,
	fileKey,
	inputFiles,
	type LockReach,
	lockReach,
	SHELL_LIVE_PREFIXES,
	SHELL_LIVE_VARIABLES,
	SHELL_STABLE_VARIABLES,
	shellInstallable,
	shellVariables,
	stamp,
	type Tree,
	type TreeFile,
	taskCache,
	treeFiles,
	unitSelected,
	unshimmed,
	type WorkspaceMember,
	type WorkspaceUnit,
} from "./task-cache";
import { type RemoteHit, remoteTaskCache, taskCacheEnvironment } from "./task-cache-remote";

/** What `quest test` was asked for. */
export interface TestOptions {
	/** A directory in the repository. */
	root: string;
	tier: TaskTier;
	/** Pick every task of the tier, with no base. */
	all: boolean;
	/** Exact workspace members, even an empty set, in place of diff selection. */
	units?: ReadonlySet<string>;
	/** Run these tasks whatever their tier or the change, or null to pick by tier. */
	only: string[] | null;
	/** Keep only the picked tests carrying any of these tags, or null for all. */
	tags: string[] | null;
	/** The ref to diff against, or undefined for `$QUEST_LAND_BASE`, then `origin/<[repo] merge>`. */
	base: string | undefined;
	os: Host[];
	/** Stop every task at the first failure. */
	failFast: boolean;
	/**
	 * On a `pr` or `gate` run, finish the `fast` phase's tests before starting any `main` task, and skip those after a
	 * `fast` failure; false runs both phases at once, as other tiers always do.
	 */
	phases: boolean;
	/** Print the picked tasks as JSON instead of running them. */
	query: boolean;
	/** Print the hash of each part of this task's cache key instead of running anything; stands in for `only`. */
	explainKey?: string;
	/** The directory to copy each task's JUnit XML and metrics into, or undefined. */
	report: string | undefined;
	/** Take and record cached passes; false bypasses both local and remote caches. */
	cache: boolean;
	/** Take and record passes on disk unless false. */
	localCache?: boolean;
	/** Look up and, on protected CI, upload passes unless false. */
	remoteCache?: boolean;
}

/** Where `quest test` writes, what it runs with, and its clock. */
export interface TestIO {
	stdout(text: string): void;
	stderr(text: string): void;
	env: NodeJS.ProcessEnv;
	now(): number;
	/** This invocation of Quest, when the CLI owns the task gate. */
	entry?: string[];
	/** Fetch implementation for remote task cache requests, defaulting to global `fetch`. */
	fetch?: typeof globalThis.fetch;
	/** This host's CPU instruction-set features, defaulting to what the host reports. */
	cpuFeatures?: () => string[];
}

/** The operating system `platform` names, as a manifest's `os` writes it. */
export function nativeOs(platform: NodeJS.Platform = process.platform): Host {
	if (platform === "linux") return "linux";
	if (platform === "darwin") return "macos";
	if (platform === "win32") return "windows";
	throw new Error(`quest test supports linux, macos, and windows, not ${platform}`);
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
	const effective = () => (base === null ? { key: `extra-${setting}`, values: extra } : { key: setting, values: base });
	/** A binding's value, if it is the setting's list, then the rest of the binding. */
	const value = (key: string | undefined) => {
		if (key === setting || key === `extra-${setting}`) {
			if (key === setting) base ??= [];
			const found = key === setting ? base! : extra;
			if (tokens[p]?.kind === "string") found.push(...tokens[p]!.text.split(/\s+/));
			else if (at("[")) {
				for (p++; p < tokens.length && !at("]"); p++) if (tokens[p]!.kind === "string") found.push(tokens[p]!.text);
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
const KEYED_PREFIXES = ["CARGO_PROFILE_", "CARGO_BUILD_", "CARGO_TARGET_", "CARGO_RESOLVER_", "NEXTEST_"];

/**
 * The caller's variables carried into keyed tasks unrecorded: where it runs, as whom, and how Nix, Quest's gate,
 * and mbx reach their state and credentials. Disk-backed capture receives only the stable non-secret subset.
 */
const CARRIED_VARIABLES = [...SHELL_STABLE_VARIABLES, ...SHELL_LIVE_VARIABLES];

/** Why a task outside Nix is uncached: nothing pins the host's tools. */
const WITHOUT_NIX = "it runs without Nix, which pins none of its tools";

/** Whether `name` is `CI`, which a task with `ci = false` never gets; Windows ignores case. */
const isCi = (name: string) => (process.platform === "win32" ? name.toUpperCase() : name) === "CI";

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

/**
 * Whether `env` is a dev shell entered for the repository at `top` with its toolchain: one holding every variable of
 * that shell's derivation, `drv` if already evaluated, so `nix develop ../other` run here claims no checkout. Without
 * Nix, no other flake's shell can have been entered, and the marker alone names host tools, as the `justfile` sets it.
 */
export function inDevShell(
	env: NodeJS.ProcessEnv,
	top: string,
	{ name, drv, log }: { name: string; drv?: string; log?: NixLog } = { name: "default" },
): boolean {
	const shell = env[DEV_SHELL];
	if (!shell) return false;
	try {
		if (realpathSync(shell) !== realpathSync(top)) return false;
	} catch {
		return false;
	}
	const nix = which("nix", env);
	if (nix === undefined) return true;
	const exported = shellVariables(nix, drv ?? devShell({ nix, top, name, env, log }), env);
	return Object.entries(exported).every(([name, value]) => env[name] === value);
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

/** Everything a cache group's digest names, in the order it is hashed; a part left undefined stays out of the digest. */
interface KeyMaterial {
	version: number;
	system: string;
	cpu: string[] | undefined;
	shell: string;
	run: string;
	environment: [string, string][];
	variables: [string, string][];
	cargoConfig: Exclude<CargoConfigs, { uncached: string }>;
	junit: string | null;
	metrics: string | null;
	unit: unknown;
	files: string[][];
	after: (string | null)[];
}

/** Why quest.toml leaves `task` out of the cache, given the manifest's other `tasks`. */
function uncachedTask(task: ManifestTask, tasks: ManifestTask[]): string {
	if (task.kind === "setup") return "it is a setup step, which is never cached";
	if (!task.nix) return WITHOUT_NIX;
	if (task.tier === "weekly") return "it is a weekly test, which is never cached";
	if (task.tier === "nightly") return "it is a nightly test that does not set cache = true";
	if (task.metrics !== null) return "it declares metrics and does not set cache = true";
	const later = tasks.find((each) => each.after.includes(task.name));
	if (later !== undefined) return `${later.name} runs after it and it does not set cache = true`;
	return "it sets cache = false";
}

/** One line per part of a cache key, `<name> <part> <hash>`, naming variables and Cargo configs but no value. */
function explainKey(name: string, key: { digest: string; material: KeyMaterial }): string {
	const lines = [["digest", key.digest]];
	for (const [part, value] of Object.entries(key.material)) {
		lines.push([part, value === undefined ? "unset" : digest(value)]);
		if (part === "variables")
			for (const [variable, text] of key.material.variables) lines.push([`${part}:${variable}`, digest(text)]);
		if (part === "cargoConfig")
			for (const [origin, ...config] of key.material.cargoConfig) lines.push([`${part}:${origin}`, digest(config)]);
	}
	return lines.map((line) => `${name} ${line.join(" ")}\n`).join("");
}

/** Run, or with `query` or `explainKey` print about, the tasks `options` picks, returning the exit status. */
export async function test(options: TestOptions, io: TestIO): Promise<number> {
	const explained = options.explainKey;
	if (explained !== undefined) options = { ...options, only: [explained] };
	if (!options.query) {
		const host = nativeOs();
		const foreign = options.os.filter((os) => os !== host);
		if (foreign.length > 0)
			throw new Error(
				`quest test executes only this host's (${host}) tasks, not ${foreign.map((os) => `${os}'s`).join(" or ")}; --query lists any operating system's`,
			);
	}
	const top = git(options.root, ["rev-parse", "--show-toplevel"]);
	const manifest = readManifest(top);
	let base: string | null = null;
	let changed: string[] | null = null;
	if (!options.all && options.units === undefined) {
		const ref = options.base ?? (io.env.QUEST_LAND_BASE || `origin/${manifest.repo.merge}`);
		({ base, changed } = changes(top, ref));
		io.stderr(`quest: base ${ref} (${base.slice(0, 12)}), ${changed.length} changed paths\n`);
	}
	const pick = (os: Host[], only: string[] | null) =>
		pickTasks(manifest, { tier: options.tier, only, tags: options.tags, changed, os });
	// Checks --only against every requested operating system at once.
	const tasks = pick(options.os, options.only);
	const prerequisites = new Set(tasks.flatMap((task) => task.after));
	if (options.units !== undefined) {
		if (tasks.length === 0) throw new Error("explicit units need a workspace task");
		for (const task of tasks) {
			if (prerequisites.has(task.name)) {
				if (options.only?.includes(task.name))
					throw new Error(`cannot select units of ${task.name}: another requested task needs it in full`);
			} else if (task.workspace === null) throw new Error(`cannot select units of ${task.name}: it has no workspace`);
		}
		if (options.units.size === 0) {
			io.stderr("quest: no unit to run\n");
			return 0;
		}
	}
	const startedAt = io.now();

	if (options.query) {
		// Each operating system picks its own tasks, and what they run after.
		const include = options.os.flatMap((os) => {
			const here = (name: string) => manifest.tasks.some((task) => task.name === name && task.os.includes(os));
			return pick([os], options.only?.filter(here) ?? null).map((task) => ({
				task: task.name,
				os,
				tier: task.tier,
				tags: task.tags,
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
	const consent = explained === undefined ? hostMetricsConsent(io.env) : undefined;
	const capture = consent !== undefined;
	/** Each unit's record for the cache-savings log, by unit. */
	const savings = new Map<Unit, UnitSaving>();
	/** The workspace tasks the diff left some crates of out, and those crates' records for the cache-savings log. */
	const narrowed = new Set<string>();
	const deselected: UnitSaving[] = [];
	let devShellEvalMs: number | null = null;
	let devShellCaptureMs: number | null = null;
	let nixStats: NixLog | null = null;
	const logSavings = async (units: Unit[], outcomes?: ReadonlyMap<Unit, Outcome>) => {
		if (consent === undefined) return;
		// The tier's tasks the diff left out, whose savings a server rollup estimates from their history, and the units
		// it left out of the tasks that run, --only's included.
		const skipped =
			changed === null || options.only !== null
				? deselected
				: pickTasks(manifest, {
						tier: options.tier,
						only: null,
						tags: options.tags,
						changed: null,
						os: options.os,
					})
						.filter((each) => !tasks.some((task) => task.name === each.name))
						.map((each) => blankSaving({ unit: each.name, task: each.name, crate: null }, { outcome: "skipped-diff" }))
						.concat(deselected);
		const measured = units.flatMap((unit) => savings.get(unit) ?? []);
		// A baseline stands for the whole task, which a diff-narrowed run is not.
		const baselines = cargoBaselines(units, savings, outcomes).filter(({ task }) => !narrowed.has(task));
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
					units: [...measured, ...skipped].slice(0, HOST_METRICS_LIMITS.units),
					...(baselines.length === 0 ? {} : { cargoBaselines: baselines.slice(0, HOST_METRICS_LIMITS.cargoBaselines) }),
				},
				io.now(),
				io.env,
			),
		).catch(warnHostMetrics);
	};
	const nightly = io.env.QUEST_NIGHTLY_CHECKPOINT;
	if (tasks.length === 0) {
		if (nightly) throw new Error("Empty nightly suite");
		io.stderr("quest: no task to run\n");
		await logSavings([]);
		return 0;
	}

	// Every program is found before any task starts, so a missing one fails the run rather than one task.
	const problem = flakeProblem(workingTree(top), tasks);
	if (problem !== null) throw new Error(problem);
	const local = options.cache && options.localCache !== false;
	const remote = options.cache && options.remoteCache !== false && manifest.repo.taskCache !== null;
	const caching = explained !== undefined || ((local || remote) && tasks.some((task) => task.cache));
	// No child process, cached or not, can read the cache token or mint an Actions OIDC token.
	const taskEnv = taskCacheEnvironment(io.env);
	delete taskEnv.QUEST_NIGHTLY_CHECKPOINT;
	// What the run's Nix substitutes, by cache; the repository's own caches keep their names.
	if (capture && tasks.some((task) => task.nix))
		nixStats = nixLog(nixSetting(readFileSync(join(top, "flake.nix"), "utf8"), "substituters").values);
	// Walk back through prerequisites. Only shells that can contribute to a pass need a fingerprint.
	const fingerprint = new Set<string>();
	if (caching)
		for (const task of [...tasks].reverse())
			if (task.cache || task.name === explained || fingerprint.has(task.name)) {
				fingerprint.add(task.name);
				for (const before of task.after) fingerprint.add(before);
			}
	const callers: NodeJS.ProcessEnv = { ...taskEnv };
	delete callers.QUEST_BASE;
	// mbx's Cargo shim, which Quest's setup-mbx action names, goes back in front of the shell's Cargo.
	const shimFirst = (env: Record<string, string>): Record<string, string> =>
		io.env.MBX_CARGO_SHIM_DIR ? { ...env, PATH: `${io.env.MBX_CARGO_SHIM_DIR}${delimiter}${env.PATH ?? ""}` } : env;
	let nixExe: string | undefined;
	const nixProgram = () => (nixExe ??= requireProgram("nix", io.env));
	const log = nixStats ?? undefined;
	// A remote-only run neither trusts nor leaves a local shell delta. Credentials and session variables
	// always come from this run. Each digest names the keyed variables after applying caller overrides.
	const carried = Object.fromEntries(variables(taskEnv, CARRIED_VARIABLES, SHELL_LIVE_PREFIXES));
	const useCache = local && manifest.repo.shellEnvCache && io.env.QUEST_NO_SHELL_ENV_CACHE !== "1";
	const keyedVariables = (env: NodeJS.ProcessEnv) => variables(env, KEYED_VARIABLES, KEYED_PREFIXES, CARRIED_VARIABLES);
	const overrides = Object.fromEntries(keyedVariables(taskEnv));
	const captureShell = async (name: string) => {
		const target = { nix: nixProgram(), top, name, log };
		const started = io.now();
		const drv = await cachedDevShell({ ...target, env: taskEnv, patterns: shellPatterns(manifest.repo), useCache });
		const evaluated = io.now();
		devShellEvalMs = (devShellEvalMs ?? 0) + (evaluated - started);
		const { keyed, delta } = await cachedShellEnvironment({
			...target,
			drvPath: drv,
			env: io.env,
			liveCarried: carried,
			useCache,
		});
		devShellCaptureMs = (devShellCaptureMs ?? 0) + (io.now() - evaluated);
		const env = { ...shimFirst(keyed), ...overrides };
		return { drv, env, variables: keyedVariables(env), delta, bash: requireProgram("bash", env) };
	};
	const shellNames = [
		...new Set(
			tasks.flatMap((task) =>
				task.nix && fingerprint.has(task.name) && task.devShell !== null ? [task.devShell] : [],
			),
		),
	];
	const capturedShells = await Promise.all(shellNames.map(async (name) => [name, await captureShell(name)] as const));
	const shells = new Map<string, Awaited<ReturnType<typeof captureShell>>>(capturedShells);
	// An entered shell may match only one of the selected toolchains.
	const entered = new Map<string, boolean>();
	const direct = (name: string) => {
		if (!entered.has(name)) entered.set(name, inDevShell(taskEnv, top, { name, drv: shells.get(name)?.drv, log }));
		return entered.get(name)!;
	};
	// Task gates follow this run's signalling and take --metrics-out, which another Quest on PATH, such as a dev shell's
	// pinned one, may not. Windows finds only a `quest.exe` on PATH, never the shim a run from source puts there.
	const own = io.entry !== undefined;
	const [gateExe, ...gatePrefix] = own ? questExecutable(io.entry!) : [requireProgram("quest", io.env)];
	const bash = requireProgram("bash", io.env);
	// After the subcommand, where `quest gate` still unwraps `nix develop ... --command` to name the task's command.
	const nixFlags = nixStats === null ? [] : NIX_JSON_LOG;
	// `nix develop` puts the dev shell's tools first on PATH, so mbx's Cargo shim goes back in front there too.
	const inShell = (name: string, argv: string[]): string[] => [
		nixProgram(),
		"develop",
		...nixFlags,
		shellInstallable(top, name),
		"--command",
		...(io.env.MBX_CARGO_SHIM_DIR ? ["sh", "-c", SHIM_FIRST, "sh"] : []),
		...argv,
	];

	// Cargo's crate graph belongs to the toolchain that reported it. The host has its own graph too.
	const workspaces = new Map<string | null, CargoWorkspace>();
	for (const cargo of tasks) {
		if (cargo.workspace !== "cargo" || workspaces.has(cargo.devShell)) continue;
		const metadata = ["cargo", "metadata", "--locked", "--all-features", "--format-version", "1"];
		// The cache's digests read it, so it comes from the shell they name, in the environment a Cargo task gets: its
		// `environment`, and the registry credentials Cargo tasks in this shell pass. Inside `nix develop`, the task's
		// settings apply once the shell is entered, as a task's do.
		const passed = Object.fromEntries(
			variables(
				taskEnv,
				tasks.flatMap((task) => (task.workspace === "cargo" && task.devShell === cargo.devShell ? task.pass : [])),
			),
		);
		const keyedEnv = cargo.nix ? shells.get(cargo.devShell)?.env : undefined;
		const shelled = cargo.nix && !keyedEnv && !direct(cargo.devShell);
		const env = shelled ? taskEnv : { ...(keyedEnv ? { ...keyedEnv, ...passed } : taskEnv), ...cargo.environment };
		const assigned = Object.entries(cargo.environment).map(([name, value]) => `${name}=${value}`);
		const argv = shelled
			? inShell(cargo.devShell, [...(assigned.length === 0 ? [] : ["env", ...assigned]), ...metadata])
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
		workspaces.set(cargo.devShell, cargoWorkspace(result.stdout.trim().split("\n").pop()!, top));
	}
	// A JS workspace task's units are the packages the root package.json's workspaces list, read from the files Git
	// lists, as the cache's digests are.
	const listed = tasks.some((task) => task.workspace === "js")
		? git(top, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").filter(Boolean)
		: null;
	const js: JsWorkspace | null = listed === null ? null : jsWorkspace(top, listed);
	const workspaceUnit = (task: ManifestTask, member: WorkspaceMember): WorkspaceUnit => ({
		kind: task.workspace!,
		member,
		dirs: task.workspace === "js" ? js!.dirs : workspaces.get(task.devShell)!.dirs,
	});
	// A change selects the crates it reaches, --only included, unless the run takes every unit: with --all, or after a
	// change to the manifest or an invalidate_all path, which reaches every task.
	const wide =
		changed === null ||
		changed.some(
			(path) => path === MANIFEST_FILE || manifest.repo.invalidateAll.some((pattern) => matches(pattern, path)),
		);
	// A task also takes every crate when another task runs after it, which needs all its work, or when a change reached
	// it through the dev shell, whose tools build every crate, or through a task it runs after, such as generated code
	// no crate's files hold.
	const reached = changed === null ? null : reachedPaths(manifest.tasks, changed, shellPatterns(manifest.repo));
	const reachedWhole = (task: ManifestTask) => reached!.viaShell(task).size > 0 || reached!.viaProducers(task).size > 0;
	/** A lockfile's text at the base, or null where it has none. */
	const atBase = (path: string): string | null => {
		try {
			return git(top, ["show", `${base!}:${path}`]);
		} catch (error) {
			if (error instanceof GitError) return null;
			throw error;
		}
	};
	const atHead = (path: string): string | null =>
		existsSync(join(top, path)) ? readFileSync(join(top, path), "utf8") : null;
	// A changed lockfile selects only the units whose locked packages it changes, read once for each workspace.
	const cargoReach = new Map<string | null, LockReach>();
	let jsBase: JsWorkspace | null | undefined;
	const lockFor = (task: ManifestTask, members: readonly WorkspaceMember[]): LockReach => {
		if (task.workspace === "cargo") {
			if (!changed!.includes("Cargo.lock")) return EVERY_UNIT;
			let reach = cargoReach.get(task.devShell);
			if (reach === undefined) {
				reach = cargoLockReach(atBase("Cargo.lock"), atHead("Cargo.lock"), workspaces.get(task.devShell)!);
				cargoReach.set(task.devShell, reach);
			}
			return reach;
		}
		if (!changed!.includes("bun.lock")) return EVERY_UNIT;
		if (jsBase === undefined) jsBase = bunLockBase(top, listed!, atBase("bun.lock"));
		return lockReach(members, jsBase?.forTask(task) ?? null);
	};
	const selections = tasks.flatMap<Unit[]>((task) => {
		if (task.workspace === null) return [[{ task, member: null, name: task.name, digest: null }]];
		const all = task.workspace === "js" ? js!.forTask(task) : workspaces.get(task.devShell)!.crates;
		for (const name of Object.keys(task.unitInputs))
			if (!all.some((member) => member.name === name))
				throw new Error(`${MANIFEST_FILE}: ${task.name} unit_inputs names unknown unit ${name}`);
		const members = all.filter((member) => !task.excludeUnits.some((pattern) => unitMatches(pattern, member.name)));
		const explicit = prerequisites.has(task.name) ? undefined : options.units;
		let selected: WorkspaceMember[] = members;
		if (explicit !== undefined) {
			for (const name of explicit)
				if (!members.some((member) => member.name === name))
					throw new Error(`--unit ${name}: unknown or excluded unit of ${task.name}`);
			// Keep workspace order, since a Cargo selection has one batch key whatever order the caller used.
			selected = members.filter((member) => explicit.has(member.name));
		} else if (!wide && !prerequisites.has(task.name) && !reachedWhole(task)) {
			const lock = lockFor(task, members);
			selected = members.filter((member) =>
				unitSelected(task, manifest.repo.invalidateAll, workspaceUnit(task, member), changed!, lock),
			);
		}
		if (selected.length < members.length) {
			narrowed.add(task.name);
			const kind = task.workspace === "cargo" ? "crates" : "packages";
			io.stderr(`quest: ${task.name} selects ${selected.length} of ${members.length} ${kind}\n`);
			for (const member of members)
				if (explicit === undefined && !selected.includes(member))
					deselected.push(
						blankSaving(
							{ unit: `${task.name}:${member.name}`, task: task.name, crate: member.name },
							{ outcome: "skipped-diff" },
						),
					);
		}
		return selected.length === 0
			? []
			: [selected.map((member) => ({ task, member, name: `${task.name}:${member.name}`, digest: null }))];
	});
	const units = selections.flat();
	if (units.length === 0) {
		if (nightly) throw new Error("Empty nightly suite");
		io.stderr("quest: no unit to run\n");
		await logSavings([]);
		return 0;
	}
	// Each package ID goes to Cargo as one word of QUEST_CARGO_PACKAGES.
	for (const unit of units)
		if (unit.task.workspace === "cargo" && /\s/.test((unit.member as CargoCrate).id))
			throw new Error(
				`crate ${unit.member!.name}'s package ID holds whitespace, which QUEST_CARGO_PACKAGES cannot pass: ${(unit.member as CargoCrate).id}`,
			);

	const cache = caching && local && explained === undefined ? taskCache(io.env) : null;
	const lookups = new Map<Unit, { digest: string; lookedUpAt: string }>();
	const noteLookup = (groups: Unit[][]) => {
		if (!capture) return;
		const lookedUpAt = isoTime(io.now());
		for (const group of groups) for (const unit of group) lookups.set(unit, { digest: cacheKey(unit), lookedUpAt });
	};
	const hits = new Map<Unit, { result: TaskResult; latencyMs: number | null }>();
	// Cache groups the disk cache missed, with each unit's remote key.
	const remoteMisses: { group: Unit[]; keys: TaskUnit[] }[] = [];
	// Cargo unifies features across the selected crates. Its task must replay or execute that exact selection.
	const cacheGroups = selections
		.filter(([unit]) => fingerprint.has(unit!.task.name))
		.flatMap((batch) => (batch[0]!.task.workspace === "cargo" ? [batch] : batch.map((unit) => [unit])));
	// The build key is shared, while the cache still stores each crate's report and metrics individually.
	const cacheKey = (unit: Unit) =>
		unit.task.workspace === "cargo" ? digest([unit.digest, unit.member!.name]) : unit.digest!;
	/**
	 * The digest of everything a cache group reads in `files`, including the digests of the groups it runs after. For
	 * any listing but the run's start, as when checking a pass against what changed since, the Cargo configuration is
	 * read again rather than taken from the start.
	 */
	let digestOf:
		| ((
				group: Unit[],
				files: TreeFile[],
				prior: Map<Unit, string | null>,
		  ) => { digest: string; material: KeyMaterial } | { uncached: string })
		| null = null;
	/** The working tree as the run read it at its start, which every digest names. */
	let tree: Tree | null = null;
	if (caching) {
		const cargoInputs = new WeakMap<TreeFile[], Map<string, string>>();
		const cargoHomes = new Map<string, CargoConfigs>();
		// Read once, and only when a task keys on them, since a host may have no way to.
		let cpuFeatures: string[] | undefined;
		digestOf = (group, files, prior) => {
			const { task, member } = group[0]!;
			const isCargo = task.workspace === "cargo";
			const read = new Set<TreeFile>();
			for (const { member } of group)
				for (const file of inputFiles(
					task,
					files,
					manifest.repo.invalidateAll,
					member === null ? null : workspaceUnit(task, member),
				))
					read.add(file);
			// Tasks come after those they run after, whose digests each covers, since it may read what they wrote.
			const before = units.filter((each) => task.after.includes(each.task.name));
			const after = before.map((each) => prior.get(each) ?? null);
			if ([...read].some((file) => file.oid === DIRTY))
				return { uncached: "it reads a submodule with uncommitted changes" };
			const unlisted = group.flatMap(({ member }) => member?.unlisted ?? []);
			if (unlisted.length > 0)
				return {
					uncached: `cargo metadata lists no crate at ${[...new Set(unlisted)].join(", ")}, a path dependency it may build`,
				};
			// Nothing pins the host's tools, which is also why the manifest refuses `cache` on such a task.
			if (!task.nix) return { uncached: WITHOUT_NIX };
			// Cargo reads its configuration from the Cargo home the task runs with: the keyed environment's, then its
			// pass list's, then its environment table's.
			const shell = shells.get(task.devShell)!;
			const effective: NodeJS.ProcessEnv = {
				...shell.env,
				...Object.fromEntries(variables(taskEnv, task.pass)),
				...task.environment,
			};
			const cargoConfig = cargoConfigs(top, effective, files === tree!.files ? cargoHomes : undefined);
			if ("uncached" in cargoConfig) return cargoConfig;
			const uncachedBefore = before.find((each) => (prior.get(each) ?? null) === null);
			if (uncachedBefore !== undefined)
				return { uncached: `it runs after ${uncachedBefore.name}, whose inputs no digest names` };
			// Manifests outside the selection can still contribute features (e.g. workspace-wide unification).
			// Read them and the lockfile even if Git ignores them or the task's paths exclude them.
			let cargoGraph = isCargo ? cargoInputs.get(files)?.get(task.devShell) : undefined;
			if (isCargo && cargoGraph === undefined) {
				const cargoFiles = ["Cargo.lock", ...workspaces.get(task.devShell)!.manifests];
				cargoGraph = digest(cargoFiles.map((path) => [path, readFileSync(join(top, path), "utf8")]));
				if (!cargoInputs.has(files)) cargoInputs.set(files, new Map());
				cargoInputs.get(files)!.set(task.devShell, cargoGraph);
			}
			if (task.cpuFeatures) cpuFeatures ??= (io.cpuFeatures ?? hostCpuFeatures)();
			const material: KeyMaterial = {
				// The Cargo batch key supersedes the per-crate key without invalidating other task caches.
				version: isCargo ? 8 : 7,
				system: `${process.arch}-${process.platform}`,
				// Undefined, which JSON leaves out, keeps the keys of tasks that do not opt in.
				cpu: task.cpuFeatures ? cpuFeatures : undefined,
				shell: shell.drv,
				run: task.run,
				environment: Object.entries(task.environment).sort(),
				variables: task.ci ? shell.variables : shell.variables.filter(([name]) => !isCi(name)),
				// Read for each digest, so a pass is recorded only while the configuration it ran with still holds.
				cargoConfig,
				junit: task.junit,
				metrics: task.metrics,
				unit: isCargo
					? { kind: "cargo", crates: group.map(({ member }) => [member!.name, member!.packages]), cargoGraph }
					: member === null
						? null
						: { kind: task.workspace, name: member.name, packages: member.packages, manifest: null },
				files: files.filter((file) => read.has(file)).map(fileKey),
				after,
			};
			return { digest: digest(material), material };
		};
		tree = treeFiles(top);
		const digests = new Map<Unit, string | null>();
		const cached: Unit[][] = [];
		for (const group of cacheGroups) {
			const key = digestOf(group, tree.files, digests);
			for (const unit of group) {
				unit.digest = "digest" in key ? key.digest : null;
				digests.set(unit, unit.digest);
			}
			const { task } = group[0]!;
			if (task.name === explained) {
				const name = task.workspace === "cargo" ? task.name : group[0]!.name;
				// An uncached task's digest still enters those of the tasks after it, so its parts print too, or why it has none.
				const reasons = new Set<string>();
				if (!task.cache) reasons.add(uncachedTask(task, manifest.tasks));
				if ("uncached" in key) reasons.add(key.uncached);
				for (const reason of reasons) io.stdout(`${name} uncached ${reason}\n`);
				if ("digest" in key) {
					io.stdout(explainKey(name, key));
					if (task.workspace === "cargo")
						for (const unit of group) io.stdout(`${unit.name} digest ${cacheKey(unit)}\n`);
				}
				continue;
			}
			if (!task.cache) continue;
			if ("uncached" in key) {
				for (const unit of group) io.stderr(`quest: ${unit.name} is not cached, since ${key.uncached}\n`);
				continue;
			}
			cached.push(group);
		}
		if (explained !== undefined) return 0;
		// Every disk lookup at once, each group's units included.
		if (cache !== null) noteLookup(cached);
		const found =
			cache === null
				? null
				: await Promise.all(cached.map((group) => Promise.all(group.map((unit) => cache.get(cacheKey(unit))))));
		for (const [index, group] of cached.entries()) {
			const results = found?.[index];
			if (results?.every((hit) => hit !== undefined && validLocalJunit(hit))) {
				for (const [at, unit] of group.entries()) hits.set(unit, { result: results[at]!, latencyMs: null });
				continue;
			}
			if (!remote) continue;
			const keys = group.map((unit) => taskKey(unit, cacheKey(unit)));
			const unfit = group.find((_, index) => !taskNamesFit(keys[index]!));
			if (unfit === undefined) remoteMisses.push({ group, keys });
			else
				io.stderr(
					`quest: ${unfit.name} is not cached remotely, since its task or crate name does not fit the remote key\n`,
				);
		}
	}
	const remoteCache =
		remoteMisses.length === 0 ? null : await remoteTaskCache(top, manifest.repo.taskCache!, io, !local);
	if (remoteCache !== null) {
		noteLookup(remoteMisses.map(({ group }) => group));
		const found: (RemoteHit | null)[] = await remoteCache.lookup(remoteMisses.flatMap(({ keys }) => keys));
		let next = 0;
		// Like the disk cache, a group replays only when every unit in it hits.
		for (const { group } of remoteMisses) {
			const results = group.map(() => found[next++] ?? null);
			if (group.every((unit, index) => results[index] && validRemoteHit(unit.task, results[index].result)))
				for (const [index, unit] of group.entries()) hits.set(unit, results[index]!);
		}
	}
	// Walk back from misses and explicit setup requests. A miss may read what an indirect prerequisite
	// writes, even when the test in between replays a cached pass.
	const needed = new Set<string>();
	for (const unit of units) if (unit.task.kind === "test" && !hits.has(unit)) needed.add(unit.task.name);
	for (const task of [...tasks].reverse()) {
		if (task.kind === "setup" && options.only?.includes(task.name)) needed.add(task.name);
		if (needed.has(task.name)) for (const name of task.after) needed.add(name);
	}
	const omitSetup = (unit: Unit) => unit.task.kind === "setup" && !needed.has(unit.task.name);
	// The fast phase: the fast tests and the setup steps they run after, which a pr or gate run finishes first, each main
	// unit waiting on them as on its `after` tasks. Only for scheduling: digests read `after` alone, so a fast hit lets
	// main start at once. Cumulative tiers run everything, so a format failure never costs a nightly or release its
	// other signal.
	const fast = new Set<string>();
	if (options.phases && (options.tier === "pr" || options.tier === "gate"))
		for (const task of [...tasks].reverse())
			if (task.phase === "fast" || fast.has(task.name)) {
				fast.add(task.name);
				for (const name of task.after) fast.add(name);
			}
	// Fast units first, which keeps `after`'s order, since a fast test runs after no main one: a fast hit replays before
	// the scan reaches the main units it releases.
	const fastUnits = units.filter((unit) => fast.has(unit.task.name));
	const scheduled = [...fastUnits, ...units.filter((unit) => !fast.has(unit.task.name))];
	// A unit is keyed when its digest names a pass: a cached one's, or one a keyed unit's digest covers through
	// `after`, since what it writes under that digest must not vary either. Units come after those they run after.
	const keyed = new Set<Unit>();
	for (const unit of [...units].reverse())
		if (
			unit.digest !== null &&
			(unit.task.cache || [...keyed].some((each) => each.task.after.includes(unit.task.name)))
		)
			keyed.add(unit);
	// Unkeyed units keep the caller's environment. Reuse a matching entered shell or captured delta
	// when available, otherwise let Nix enter this particular shell. Resolve programs before starting tasks.
	type Runtime = { env: NodeJS.ProcessEnv } & ({ bash: string } | { develop: string });
	const unkeyed = new Map<string | null, Runtime>([[null, { env: callers, bash }]]);
	for (const unit of units) {
		if (omitSetup(unit)) continue;
		const { devShell, environment } = unit.task;
		if (!keyed.has(unit) && devShell !== null && !unkeyed.has(devShell)) {
			const delta = shells.get(devShell)?.delta;
			if (direct(devShell)) unkeyed.set(devShell, { env: callers, bash });
			else if (delta) {
				const env = shimFirst(applyShellEnvironmentDelta(unshimmed(callers), delta, top));
				unkeyed.set(devShell, { env, bash: requireProgram("bash", env) });
			} else {
				nixProgram();
				unkeyed.set(devShell, { env: callers, develop: devShell });
			}
		}
		if (Object.keys(environment).length > 0) {
			const runtime = keyed.has(unit) ? shells.get(devShell!)! : unkeyed.get(devShell)!;
			if ("bash" in runtime) requireProgram("env", runtime.env);
		}
	}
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
	const nested = io.env.QUEST_GATE_ADMITTED === "1";
	// Inside an enclosing process group, keep the supervisors in that group so they receive its first
	// signal. Task gates register their separate command groups with it. In an enclosing cgroup, each
	// task can use its own process group and its gate signals the command's child cgroup.
	const sharedGroup = nested && Boolean(io.env[GROUP_TREE]);
	const sharedScope = nested && process.platform === "linux" && questScope() !== undefined;
	const detached = process.platform !== "win32" && !sharedGroup;
	if (detached) quest[GROUP] = "1";
	// A batch runs keyed when any of its units is, so every pass it records ran in the environment its digest names.
	const runtimeOf = (batch: Unit[]): Runtime => {
		const { task } = batch[0]!;
		if (!batch.some((unit) => keyed.has(unit))) return unkeyed.get(task.devShell)!;
		const { env, bash } = shells.get(task.devShell!)!;
		return { env: { ...env, ...Object.fromEntries(variables(taskEnv, task.pass)) }, bash };
	};
	const envOf = (batch: Unit[], runtime: Runtime): NodeJS.ProcessEnv => {
		const { task } = batch[0]!;
		const members = batch.flatMap((unit) => (unit.member === null ? [] : [unit.member]));
		return {
			...(task.ci ? runtime.env : Object.fromEntries(Object.entries(runtime.env).filter(([name]) => !isCi(name)))),
			...quest,
			...(capture ? { QUEST_RUN_TASK: task.name } : {}),
			...(task.workspace === null ? {} : { QUEST_UNITS: members.map((member) => member.name).join(" ") }),
			...(task.workspace === "cargo"
				? { QUEST_CARGO_PACKAGES: members.map((member) => `-p ${(member as CargoCrate).id}`).join(" ") }
				: {}),
			...(task.workspace === "js"
				? { QUEST_BUN_FILTERS: members.map((member) => `--filter=${member.name}`).join(" ") }
				: {}),
		};
	};

	// A workspace task's batch prints under the task's name, a unit of its own under its own.
	const width = Math.max(...units.map((unit) => (unit.task.workspace === null ? unit.name : unit.task.name).length));
	const command = (batch: Unit[], runtime: Runtime): string[] => {
		const { task } = batch[0]!;
		// The environment applies inside the dev shell, so the gate and Nix keep the caller's PATH, and before the
		// task's Bash starts, so it reads a BASH_ENV the task sets. `env` sets it, since a launcher Bash would run an
		// inherited BASH_ENV a second time.
		const script = ["-eo", "pipefail", "-c", task.run];
		const assigned = Object.entries(task.environment).map(([name, value]) => `${name}=${value}`);
		const launch = assigned.length === 0 ? [] : ["env", ...assigned];
		if (!("develop" in runtime)) return [...launch, runtime.bash, ...script];
		// `envOf` stripped the caller's CI, but the dev shell may set it again.
		const unset = task.ci ? [] : ["env", "-u", "CI"];
		return inShell(runtime.develop, [...unset, ...launch, "bash", ...script]);
	};

	const outcomes = new Map<Unit, Outcome>();
	const running = new Map<Unit, ChildProcess>();
	/** How each unit that passed or ran got its outcome, for the summary: a cached pass, or its run's seconds. */
	const results = new Map<Unit, "hit" | string>();
	/** Each malformed report, by unit, which fails the run once its tasks finish. */
	const refused: string[] = [];
	let gateFailed = false;
	const writes: Promise<void>[] = [];
	let writeFailure: unknown;
	const publishPass = async (unit: Unit, key: string, pass: TaskResult, measured: UnitMetrics | null) => {
		const withResources: TaskResult = {
			...pass,
			resources: {
				provenance: "local",
				cpuMs: measured?.cpuMs ?? null,
				peakMemBytes: measured?.peakMemBytes ?? null,
				ioReadBytes: measured?.ioReadBytes ?? null,
				ioWriteBytes: measured?.ioWriteBytes ?? null,
			},
		};
		// Upload before writing locally so a refused publication leaves the pass uncached on disk for a retry (an
		// unavailable server only warns, so the pass still lands on disk). Resources go only while the consent lock is
		// held, so withdrawing consent mid-upload cannot send them.
		const upload = remoteCache?.upload;
		if (upload !== undefined) {
			let uploading = false;
			await consent?.(() => {
				uploading = true;
				return upload(taskKey(unit, key), withResources);
			}).catch((error: unknown) => {
				if (uploading) throw error;
				warnHostMetrics(error);
			});
			if (!uploading) await upload(taskKey(unit, key), pass);
		}
		if (cache === null) return;
		let publishing = false;
		await consent?.(() => {
			publishing = true;
			return cache.set(key, withResources);
		}).catch((error: unknown) => {
			if (publishing) throw error;
			warnHostMetrics(error);
		});
		if (!publishing) await cache.set(key, pass);
	};
	let stopping = false;
	// Where each unit's gate writes its measures for a consenting run, private to it; Windows gates measure none.
	let metricsDir: string | null = null;
	if (capture && own && process.platform !== "win32") {
		try {
			metricsDir = mkdtempSync(join(tmpdir(), "quest-test-"));
		} catch (error) {
			// The measures are optional, so a scratch directory that cannot be made must not fail the tasks.
			warnHostMetrics(error);
		}
	}
	const cancel = interrupts();
	let failFastKill: ReturnType<typeof setTimeout> | undefined;
	/** Signal each task's gate, or its whole group when this run owns the group. */
	const signalAll = (signal: NodeJS.Signals) => {
		for (const child of new Set(running.values())) {
			if (sharedScope || !detached || child.pid === undefined) child.kill(signal);
			else signalGroup(child.pid, signal);
		}
	};
	// A Linux cgroup owner signals the detached task gates, interrupting them itself when Ctrl-C reaches only
	// the terminal's foreground group. A second Ctrl-C reaches the owner, which kills the whole tree. When a
	// job-control shell gave this run a foreground group of its own, Ctrl-C misses the owner, so this run
	// relays each one to the gates, whose second one kills their own cgroups.
	let relay = false;
	const unfollow = follow(
		cancel,
		() => {
			stopping = true;
			relay = sharedScope && cancel.signal.reason === "SIGINT" && missedOwner(io.env);
			if (detached && (!sharedScope || relay)) signalAll(requested(cancel.signal));
		},
		() => {
			if (relay) signalAll(requested(cancel.signal));
			else if (detached && !sharedScope) signalAll(nested ? "SIGKILL" : requested(cancel.signal));
		},
	);
	try {
		await new Promise<void>((done) => {
			const schedule = () => {
				for (const unit of scheduled) {
					if (outcomes.has(unit) || running.has(unit)) continue;
					const { task } = unit;
					const before = units.filter(
						(each) => task.after.includes(each.task.name) || (!fast.has(task.name) && fastUnits.includes(each)),
					);
					const blocker = before.find((each) => {
						const outcome = outcomes.get(each);
						return outcome !== undefined && outcome !== "passed";
					});
					if (blocker !== undefined) {
						outcomes.set(unit, "skipped");
						io.stderr(`quest: ${unit.name} skipped, since ${blocker.task.name} did not pass\n`);
					} else if (!stopping && before.every((each) => outcomes.get(each) === "passed")) {
						// Preserve ordering through omitted steps when an earlier setup is still needed elsewhere.
						if (omitSetup(unit)) {
							outcomes.set(unit, "passed");
							continue;
						}
						// A workspace task's hits replay and its misses run together, sharing its reports.
						// A Cargo task has either all hits or all misses, preserving its package selection.
						if (task.workspace !== null && !clearReports(unit)) continue;
						const misses: Unit[] = [];
						for (const each of units) {
							if (each.task !== task || outcomes.has(each)) continue;
							const hit = hits.get(each);
							if (hit === undefined) misses.push(each);
							else replay(each, hit);
						}
						// A JS package's pass is its own run's exit, so a failing sibling costs it nothing. A task that
						// declares a report runs one batch, since concurrent runs would write over its one file.
						if (task.workspace === "js" && declared(task).length === 0) for (const miss of misses) start([miss]);
						else if (misses.length > 0) start(misses);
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
					// A nested gate can still be draining its task's cgroup or token holders after its wrapper exits.
					if (sharedScope || sharedGroup) failFastKill = setTimeout(() => signalAll("SIGTERM"), CANCEL_GRACE);
				}
			};
			/**
			 * Remove a workspace task's declared reports before any of its units replays or runs, so they hold only
			 * the batch that runs, never an earlier run's, failing its units when it cannot.
			 */
			const clearReports = (unit: Unit): boolean => {
				try {
					for (const { path } of declared(unit.task)) rmSync(join(top, path), { force: true });
					return true;
				} catch (error) {
					for (const each of units)
						if (each.task === unit.task)
							finish(each, "failed", `: cannot remove an earlier report: ${(error as Error).message}`);
					return false;
				}
			};
			/**
			 * Pass `unit` on a recorded pass of the same inputs, writing the reports it recorded under --report and,
			 * for a task of one unit, where the task declares them, so no earlier run's report stands in for them.
			 */
			const replay = (unit: Unit, hit: { result: TaskResult; latencyMs: number | null }) => {
				const destination = reportDir(report, unit);
				try {
					if (unit.task.workspace === null)
						for (const { path, name } of declared(unit.task)) {
							const file = join(top, path);
							rmSync(file, { force: true });
							const recorded = hit.result.reports.find((each) => each.name === name);
							if (recorded === undefined) continue;
							mkdirSync(dirname(file), { recursive: true });
							writeFileSync(file, Buffer.from(recorded.base64, "base64"));
						}
					if (destination !== null) {
						mkdirSync(destination, { recursive: true });
						for (const { name, base64 } of hit.result.reports)
							writeFileSync(join(destination, name), Buffer.from(base64, "base64"));
					}
				} catch (error) {
					finish(unit, "failed", `: cannot copy its cached reports: ${(error as Error).message}`);
					return;
				}
				const remoteHit = hit.latencyMs !== null;
				if (remoteHit && cache !== null)
					writes.push(
						cache.set(cacheKey(unit), hit.result).catch((error: unknown) => {
							writeFailure ??= error;
						}),
					);
				outcomes.set(unit, "passed");
				results.set(unit, "hit");
				if (capture) savings.set(unit, hitSaving(savingName(unit), lookups.get(unit)!, hit.result, hit.latencyMs));
				io.stderr(`quest: ${unit.name} passed, cached (hit)\n`);
			};
			/**
			 * The working tree as it stands, for checking a batch's passes against the digests the run's start read: each
			 * file then listed, hashed again only once its stamp moved, and each one since added, which may be read.
			 */
			const current = (): TreeFile[] => {
				const start = tree!;
				// A submodule's commit can move with no stamp changing, so a tree holding one is read again whole.
				if (start.files.some((file) => file.mode === "160000")) return treeFiles(top).files;
				// Staging or untracking a file leaves its stamp alone. Git's -t marks untracked paths with "? ".
				const listed = new Map<string, boolean>();
				const paths = git(top, ["ls-files", "-t", "-z", "--cached", "--others", "--exclude-standard"]);
				for (const line of paths.split("\0")) if (line !== "") listed.set(line.slice(2), line.startsWith("? "));
				const moved: { file: TreeFile; was: string }[] = [];
				const files = start.files.map((file) => {
					if (listed.get(file.path) !== !!file.untracked) return { ...file, oid: CHANGED };
					if (stamp(top, file.path) === start.stamps.get(file.path)) return file;
					const again = { ...file, oid: CHANGED };
					moved.push({ file: again, was: file.oid });
					return again;
				});
				// A file rewritten with the same bytes and mode, such as by a generator, keeps its id.
				const rehash = moved.filter(({ file }) => {
					if (!file.mode.startsWith("100") || file.path.includes("\n")) return false;
					const info = lstatSync(join(top, file.path), { throwIfNoEntry: false });
					return info?.isFile() === true && (info.mode & 0o100 ? "100755" : "100644") === file.mode;
				});
				if (rehash.length > 0) {
					const paths = rehash.map(({ file }) => file.path).join("\n");
					const oids = git(top, ["hash-object", "--no-filters", "--stdin-paths"], { input: paths }).split("\n");
					rehash.forEach(({ file, was }, index) => {
						if (oids[index] === was) file.oid = was;
					});
				}
				// Each file added since, staged or not, and each tracked one deleted when the run started, then restored.
				for (const path of listed.keys())
					if (!path.endsWith("/") && !start.stamps.has(path)) files.push({ path, mode: "100644", oid: CHANGED });
				for (const [path, was] of start.stamps)
					if (was === null && stamp(top, path) !== null) files.push({ path, mode: "100644", oid: CHANGED });
				return files;
			};
			/** The JS workspace read again from each listing a batch's passes are checked against, once per batch. */
			const rediscovered = new WeakMap<TreeFile[], JsWorkspace>();
			/** Why a unit's inputs no longer match its digest, including its prerequisites' inputs. */
			const changedSince = (unit: Unit, files: TreeFile[]): string | null => {
				const fresh = new Map<Unit, string | null>();
				const prerequisites = new Set<string>([unit.task.name]);
				for (const each of [...tasks].reverse())
					if (prerequisites.has(each.name)) for (const before of each.after) prerequisites.add(before);
				for (const group of cacheGroups) {
					const { task } = group[0]!;
					if (!prerequisites.has(task.name) || (task === unit.task && !group.includes(unit))) continue;
					const again = digestOf!(group, files, fresh);
					for (const each of group) fresh.set(each, "digest" in again ? again.digest : null);
				}
				if (fresh.get(unit) !== unit.digest) return "its inputs changed while it ran";
				// A JS package's digest names the lock packages discovery resolved, which an install meanwhile may
				// have changed under its tests.
				if (unit.task.workspace === "js" && stamp(top, "bun.lock") !== tree!.stamps.get("bun.lock")) {
					let workspace = rediscovered.get(files);
					if (workspace === undefined) {
						workspace = jsWorkspace(
							top,
							files.map(({ path }) => path),
						);
						rediscovered.set(files, workspace);
					}
					const again = workspace.forTask(unit.task).find(({ name }) => name === unit.member!.name);
					if (JSON.stringify(again?.packages) !== JSON.stringify(unit.member!.packages))
						return "its locked packages changed while it ran";
				}
				return null;
			};
			/** Run `batch`, one task's units, as one process: a whole task, or a workspace task's misses. */
			const start = (batch: Unit[]) => {
				const first = batch[0]!;
				const { task } = first;
				const outputs = declared(task);
				const workspaceTask = task.workspace !== null;
				if (!workspaceTask)
					try {
						for (const { path } of outputs) rmSync(join(top, path), { force: true });
					} catch (error) {
						finish(first, "failed", `: cannot remove an earlier report: ${(error as Error).message}`);
						return;
					}
				const started = io.now();
				const metricsOut = metricsDir === null ? null : join(metricsDir, `${units.indexOf(first)}.json`);
				const runtime = runtimeOf(batch);
				const argv = programCommand(
					gateExe!,
					[
						...gatePrefix,
						"gate",
						...(metricsOut === null ? [] : ["--metrics-out", metricsOut]),
						...command(batch, runtime),
					],
					io.env,
				);
				const label = workspaceTask
					? `${task.name} (${batch.map((unit) => unit.member!.name).join(", ")})`
					: first.name;
				io.stderr(`quest: ${label} started\n`);
				const child = spawn(argv.file, argv.args, {
					cwd: top,
					env: envOf(batch, runtime),
					stdio: ["ignore", "pipe", "pipe"],
					detached,
					windowsVerbatimArguments: argv.windowsVerbatimArguments,
				});
				for (const unit of batch) running.set(unit, child);
				const prefix = `${(workspaceTask ? task.name : first.name).padEnd(width)} | `;
				// Nix's JSON log of a unit run through `nix develop`, tallied and printed as its text. A task's own Nix
				// logging JSON to the same stderr counts too, its lines printed as text.
				const nixLine = nixStats !== null && "develop" in runtime ? nixStats.stream() : undefined;
				const lines = [prefixed(prefix, child.stdout!, io.stdout), prefixed(prefix, child.stderr!, io.stderr, nixLine)];
				let failure: string | null = null;
				child.on("error", (error) => {
					failure = error.message;
				});
				child.on("close", (code, signal) => {
					for (const flush of lines) flush();
					for (const unit of batch) running.delete(unit);
					const closed = io.now();
					const seconds = (closed - started) / 1000;
					for (const unit of batch) results.set(unit, `${seconds.toFixed(1)}s`);
					const status = failure ?? (code === 0 ? null : `exit ${code ?? signal}`);
					let problems: string[];
					let malformed: string[] = [];
					/** Each unit's reports: the task's own, or for a workspace task, the share of the batch's that names it. */
					let reports = new Map<Unit, TaskResult["reports"]>();
					try {
						const collected = collect(top, outputs, status === null, workspaceTask ? null : reportDir(report, first));
						({ problems, refused: malformed } = collected);
						if (!workspaceTask)
							reports.set(
								first,
								collected.valid.map(({ name, bytes }) => ({ name, base64: bytes.toString("base64") })),
							);
						// A failed run's report goes to --report too, so its failed tests reach Kixel Quest.
						else if (
							malformed.length === 0 &&
							((status === null && problems.length === 0) || collected.valid.some((each) => each.name === "junit.xml"))
						) {
							const attributed = attribute(batch, collected.valid, js?.packages ?? []);
							if ("problem" in attributed) problems.push(attributed.problem);
							else {
								reports = attributed.units;
								for (const [unit, each] of reports) {
									const destination = reportDir(report, unit);
									if (destination === null) continue;
									mkdirSync(destination, { recursive: true });
									for (const { name, base64 } of each)
										writeFileSync(join(destination, name), Buffer.from(base64, "base64"));
								}
								if (report !== null && attributed.batch !== null) {
									const destination = join(report, task.name);
									mkdirSync(destination, { recursive: true });
									writeFileSync(join(destination, "junit.xml"), attributed.batch);
								}
							}
						}
					} catch (error) {
						problems = [`cannot collect its reports: ${(error as Error).message}`];
					}
					const measured = metricsOut === null ? null : unitMeasures(metricsOut);
					// A batch's run is split evenly among its units, so a task's units add up to what it used.
					const share = (value: number | null) => (value === null ? null : value / batch.length);
					const unitMeasured: UnitMetrics | null =
						measured === null
							? null
							: {
									cpuMs: share(measured.cpuMs),
									peakMemBytes: measured.peakMemBytes,
									ioReadBytes: share(measured.ioReadBytes),
									ioWriteBytes: share(measured.ioWriteBytes),
								};
					const unitSeconds = seconds / batch.length;
					const passed = status === null && problems.length === 0;
					const save = (unit: Unit, digest: string | null) => {
						if (!capture) return;

						savings.set(unit, {
							...blankSaving(savingName(unit), {
								outcome: "ran",
								passed,
								finishedAt: isoTime(closed),
								lookedUpAt: lookups.get(unit)?.lookedUpAt ?? null,
								digest,
							}),
							seconds: unitSeconds,
							cpuMs: unitMeasured?.cpuMs ?? null,
							peakMemBytes: unitMeasured?.peakMemBytes ?? null,
							reportBytes: reportBytes(reports.get(unit) ?? []),
						});
					};
					// A malformed report fails the run, not the task, so the tasks after it still run.
					for (const each of malformed) {
						if (task.releaseGate) gateFailed = true;
						refused.push(`${label}: ${each}`);
						io.stderr(`quest: ${label} left out ${each}\n`);
					}
					if (passed) {
						// Even a read-only remote miss needs its inputs verified before logging a reusable pass.
						const writable = cache !== null || remoteCache?.upload !== undefined;
						const record = (unit: Unit) =>
							(writable || lookups.has(unit)) && task.cache && unit.digest !== null && malformed.length === 0;
						// Read once for the whole batch: a pass counts for the inputs the digest named only while nothing
						// changed them as the task ran, such as an edit saved meanwhile. Caught here, since a throw from
						// this handler would end the run while other tasks still run.
						let files: TreeFile[] | string | null = null;
						if (batch.some(record))
							try {
								files = current();
							} catch (error) {
								files = `its inputs could not be read again: ${(error as Error).message}`;
							}
						const recheck = (unit: Unit, files: TreeFile[]): string | null => {
							try {
								return changedSince(unit, files);
							} catch (error) {
								return `its inputs could not be read again: ${(error as Error).message}`;
							}
						};
						if (task.workspace === "cargo" && Array.isArray(files)) files = recheck(first, files);
						for (const unit of batch) {
							finish(unit, "passed", ` in ${seconds.toFixed(1)}s`);
							if (!record(unit)) {
								save(unit, null);
								continue;
							}
							const changed = Array.isArray(files) ? recheck(unit, files) : files;
							save(unit, changed === null ? (lookups.get(unit)?.digest ?? null) : null);
							if (!writable) continue;
							if (changed !== null) {
								io.stderr(`quest: ${unit.name} is not cached, since ${changed}\n`);
								continue;
							}
							// Caught at once, so a failed write fails the run once its tasks finish, not the process.
							writes.push(
								publishPass(
									unit,
									cacheKey(unit),
									{
										task: task.name,
										crate: unit.member?.name ?? null,
										seconds: unitSeconds,
										reports: reports.get(unit) ?? [],
									},
									unitMeasured,
								).catch((error: unknown) => {
									writeFailure ??= error;
								}),
							);
						}
					} else {
						const why = [...(status === null ? [] : [status]), ...problems].join("; ");
						// Decided once, since the batch's own first failure starts --fail-fast's stop.
						const outcome = stopping && status !== null ? "cancelled" : "failed";
						for (const unit of batch) {
							save(unit, lookups.get(unit)?.digest ?? null);
							finish(unit, outcome, ` in ${seconds.toFixed(1)}s: ${why}`);
						}
					}
					schedule();
				});
			};
			schedule();
		});
	} finally {
		clearTimeout(failFastKill);
		unfollow();
		cancel.close();
		try {
			if (metricsDir !== null) rmSync(metricsDir, { recursive: true, force: true });
		} catch (error) {
			warnHostMetrics(error);
		}
	}

	await Promise.all(writes);
	await logSavings(units, outcomes);
	if (writeFailure !== undefined)
		throw new Error(
			`cannot record a pass in the task cache: ${writeFailure instanceof Error ? writeFailure.message : String(writeFailure)}`,
		);

	const counts = new Map<Outcome, number>();
	const nightlySummary: string[] = [];
	let incomplete = false;
	for (const unit of units) {
		if (omitSetup(unit)) continue;
		const outcome = outcomes.get(unit) ?? "skipped";
		counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
		const result = results.get(unit);
		if (nightly) {
			if (unit.task.releaseGate) {
				if (outcome === "failed") gateFailed = true;
				else if (outcome !== "passed") incomplete = true;
			}
			nightlySummary.push(
				`- ${result === "hit" ? "cached" : result === undefined ? "skipped" : "ran"} \`${unit.name}\` · ${outcome}`,
			);
		}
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
	if (nightly) {
		appendFileSync(io.env.GITHUB_STEP_SUMMARY!, `${nightlySummary.join("\n")}\n`);
		if (gateFailed || !incomplete)
			appendFileSync(io.env.GITHUB_OUTPUT!, `checkpoint=${nightly} ${gateFailed ? "red" : "green"} ${io.now()}\n`);
	}
	return counts.has("failed") || counts.has("cancelled") || refused.length > 0 ? 1 : 0;
}

/** The id of a file changed or added since the run read the tree, which no digest names. */
const CHANGED = "changed";

const OUTCOMES = ["passed", "failed", "cancelled", "skipped"] as const;
type Outcome = (typeof OUTCOMES)[number];

/** What a task is cached and reported by: the task itself, or one crate or package of a workspace task. */
interface Unit {
	task: ManifestTask;
	member: WorkspaceMember | null;
	/** The task's name, then `:` and the member's for one member. */
	name: string;
	/** The digest of the inputs, shared by all the selected crates of a Cargo task. */
	digest: string | null;
}

const savingName = (unit: Unit) => ({ unit: unit.name, task: unit.task.name, crate: unit.member?.name ?? null });
const taskKey = (unit: Unit, digest: string): TaskUnit => ({
	task: unit.task.name,
	crate: unit.member?.name ?? null,
	digest,
});

function validLocalJunit(hit: TaskResult): boolean {
	const junit = hit.reports.find((each) => each.name === "junit.xml");
	if (junit === undefined) return true;
	const checked = junitReport(Buffer.from(junit.base64, "base64"));
	return checked.problem === null && checked.failedTests.length === 0;
}

/** A remote pass must carry every valid report the task declares, with no failed testcases. */
function validRemoteHit(task: ManifestTask, hit: TaskResult): boolean {
	const outputs = declared(task);
	return (
		hit.reports.length === outputs.length &&
		outputs.every(({ name }) => {
			const report = hit.reports.find((each) => each.name === name);
			if (report === undefined) return false;
			const bytes = Buffer.from(report.base64, "base64");
			if (name === "junit.xml") {
				const checked = junitReport(bytes);
				return checked.problem === null && checked.failedTests.length === 0;
			}
			return reportProblem(name, bytes) === null;
		})
	);
}

/** A whole workspace task is a baseline only when every expected member ran successfully. */
function cargoBaselines(
	units: Unit[],
	savings: ReadonlyMap<Unit, UnitSaving>,
	outcomes: ReadonlyMap<Unit, Outcome> | undefined,
): CargoBaseline[] {
	const incomplete = new Set<string>();
	const totals = new Map<string, CargoBaseline>();
	const add = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
	for (const unit of units) {
		if (unit.member === null) continue;
		const task = unit.task.name;
		const sample = savings.get(unit);
		if (sample?.outcome !== "ran" || outcomes?.get(unit) !== "passed") {
			incomplete.add(task);
			continue;
		}
		const total = totals.get(task) ?? { task, cpuMs: 0, seconds: 0 };
		total.cpuMs = add(total.cpuMs, sample.cpuMs);
		total.seconds = add(total.seconds, sample.seconds);
		totals.set(task, total);
	}
	return [...totals.values()].filter(({ task }) => !incomplete.has(task));
}

/** What a unit's gate measured, from the file its `--metrics-out` wrote, or null when it wrote none it could read. */
function unitMeasures(path: string): UnitMetrics | null {
	try {
		// This run's own gate wrote it (see `own`).
		return JSON.parse(readFileSync(path, "utf8")) as UnitMetrics;
	} catch (error) {
		// A gate that measured nothing, as one nested in an enclosing gate's scope, writes no file.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnHostMetrics(error);
		return null;
	}
}

/** Where `--report` copies reports: `<dir>/<task>` with one more segment for a package unit. */
function reportDir(report: string | null, unit: Unit): string | null {
	if (report === null) return null;
	return unit.member === null
		? join(report, unit.task.name)
		: join(report, unit.task.name, unitNameSegment(unit.member.name));
}

/** The reports `task` declares, each with the name `--report` gives its copy. */
function declared(task: ManifestTask): { path: string; name: "junit.xml" | "metrics.json" }[] {
	return [
		...(task.junit === null ? [] : [{ path: task.junit, name: "junit.xml" as const }]),
		...(task.metrics === null ? [] : [{ path: task.metrics, name: "metrics.json" as const }]),
	];
}

/** Nextest's JUnit suite prefix for workspace setup scripts, which belong to the Cargo batch rather than a crate. */
const CARGO_SETUP_SCRIPT_PREFIX = "@setup-script:";
/** Collision-free splitJunit key for Cargo nextest setup-script suites. */
const CARGO_SETUP_SCRIPT = Symbol("cargo-setup-script");

const isCargoSetupScript = (suite: string) =>
	suite.startsWith(CARGO_SETUP_SCRIPT_PREFIX) && suite.length > CARGO_SETUP_SCRIPT_PREFIX.length;

/**
 * Each unit's share of a workspace batch's reports, as a report of its own, empty where it has none: the testsuites of
 * its JUnit report whose test binary, as nextest names it (`crate` or `crate::target`), is the unit's crate, or, for a
 * JS package, whose test file, by its path from the repository root as Bun and Vitest run there name it, lies in the
 * package's directory; plus any Cargo nextest `@setup-script:<id>` suites as a batch-level report excluded from
 * per-crate caches; or why the report names a unit the batch did not run, such as a command that ignored the
 * selection.
 */
function attribute(
	batch: Unit[],
	valid: Collected["valid"],
	packages: readonly JsPackage[],
): { units: Map<Unit, TaskResult["reports"]>; batch: string | null } | { problem: string } {
	const junit = valid.find((each) => each.name === "junit.xml");
	if (junit === undefined) return { units: new Map(batch.map((unit) => [unit, []])), batch: null };
	const js = batch[0]!.task.workspace === "js";
	// Every package of the workspace, so a nested package's suites never pass for the package holding it.
	const dirs = packages.map(({ dir, name }) => [dir, name] as const);
	const owner = (suite: string): string | typeof CARGO_SETUP_SCRIPT => {
		if (!js) return isCargoSetupScript(suite) ? CARGO_SETUP_SCRIPT : suite.split("::")[0]!;
		const path = suite.replace(/^\.\//, "");
		let found: (typeof dirs)[number] | undefined;
		for (const each of dirs)
			if (path.startsWith(`${each[0]}/`) && (found === undefined || each[0].length > found[0].length)) found = each;
		return found?.[1] ?? suite;
	};
	const groups = splitJunit(decode(junit.bytes)!, owner);
	const names = new Set(batch.map((unit) => unit.member!.name));
	const strangers = [...groups.keys()].filter((name): name is string => typeof name === "string" && !names.has(name));
	if (strangers.length > 0)
		return {
			problem: js
				? `its JUnit report has tests of ${strangers.map((name) => JSON.stringify(name)).join(", ")}, outside the packages it was asked to run; a workspace command runs only the packages QUEST_BUN_FILTERS names, from the repository root`
				: `its JUnit report has tests of ${strangers.map((name) => JSON.stringify(name)).join(", ")}, which it was not asked to run; a workspace command runs only the crates QUEST_CARGO_PACKAGES names`,
		};
	return {
		units: new Map(
			batch.map((unit) => {
				const xml =
					groups.get(unit.member!.name) ?? '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites></testsuites>\n';
				return [unit, [{ name: "junit.xml", base64: Buffer.from(xml).toString("base64") }]];
			}),
		),
		batch: groups.get(CARGO_SETUP_SCRIPT) ?? null,
	};
}

/** What `collect` found wrong with a task's reports. */
interface Collected {
	/** What fails an exit-zero task: missing reports or failed testcases in its JUnit report. */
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
	exitZero: boolean,
	destination: string | null,
): Collected {
	const collected: Collected = { problems: [], refused: [], valid: [] };
	for (const { path, name } of outputs) {
		const file = join(top, path);
		if (!existsSync(file)) {
			if (exitZero) collected.problems.push(`it did not write ${path}`);
			continue;
		}
		const bytes = readFileSync(file);
		const junit = exitZero && name === "junit.xml" ? junitReport(bytes) : null;
		const problem = junit === null ? reportProblem(name, bytes) : junit.problem;
		if (problem !== null) {
			collected.refused.push(`${path} is malformed: ${problem}`);
			continue;
		}
		if (junit?.problem === null && junit.failedTests.length > 0) {
			const names = junit.failedTests.map((test) => JSON.stringify(test)).join(", ");
			collected.problems.push(`${path} records failed testcases: ${names}`);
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
