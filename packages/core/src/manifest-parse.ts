import {
	HOST,
	type Host,
	type Platform,
	TASK_ARCHES,
	TASK_PLATFORMS,
	TASK_TIERS,
	type TaskArch,
	type TaskTier,
} from "@kixel-ai/quest-protocol/constants";
import { TASK_VISIBILITIES } from "@kixel-ai/quest-protocol/task-cache";
import { BYTES_EXPECTED, parseBytes } from "./bytes";
import { DECISION_OWNERS, REVIEW_POLICIES } from "./manifest-decisions";
import {
	CACHE_SCOPES,
	type CacheScope,
	header,
	isTable,
	type LandGenerated,
	type LandingCheck,
	MANIFEST_FILE,
	type ManifestFmt,
	type ManifestGate,
	type ManifestLand,
	type ManifestRepo,
	type ManifestSource,
	type ManifestTask,
	type ParsedManifest,
	platformParts,
	possibleAfter,
	type ReadFile,
	TABLE,
	TASK_PHASES,
	type Table,
	type TaskPhase,
	TOOLCHAINS,
	type Toolchain,
	WORKSPACES,
} from "./manifest-types";
import {
	checkAfter,
	checkReleaseGate,
	checkReports,
	nameProblem,
	RESERVED,
	selectsWorkspace,
	VARIABLE,
} from "./manifest-validate";
import { matches, patternError } from "./paths";
import { parseToml, TomlError } from "./toml";

const validPlatform = (value: string): value is Platform => TASK_PLATFORMS.includes(value as Platform);
/** What a task targets unless told otherwise; `linux/armv7` is opt-in, since few hosts execute it. */
const DEFAULT_PLATFORMS = TASK_PLATFORMS.filter((p) => p !== "linux/armv7");

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
/** A unit name pattern: a Cargo package or npm package name's characters, and wildcards. */
const UNIT_PATTERN = /^[A-Za-z0-9_@/.*?-]+$/;
const REPO_KEYS = [
	"merge",
	"stable",
	"cache",
	"task_cache",
	"invalidate_all",
	"shell",
	"shell_env_cache",
	"ci",
	"auto_merge",
	"decisions",
	"review",
	"conventional_titles",
	"os",
	"arch",
	"platforms",
	"primary",
	"include",
	"toolchain",
];
const SETUP_KEYS = [
	"run",
	"after",
	"exclude",
	"inputs",
	"caches",
	"cpus",
	"memory",
	"os",
	"arch",
	"platforms",
	"capabilities",
	"nix",
	"toolchain",
	"dev_shell",
	"workspace",
	"exclude_units",
	"unit_inputs",
	"unit_scope",
	"unit_after",
	"environment",
	"pass",
	"ci",
	"junit",
	"metrics",
	"outputs",
	"cpu_features",
];
const TEST_KEYS = [...SETUP_KEYS, "tier", "phase", "tags", "paths", "cache", "release_gate"];
const FMT_KEYS = ["run", "nix", "toolchain", "os", "environment"];
const GENERATED_KEYS = ["paths", "command", "on_failure_units"];
const LANDING_CHECK_KEYS = ["workflow", "artifact", "file"];
/** A landing check's name, which its quests' file names and branches carry. */
const LANDING_CHECK = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Reads typed values out of the parsed TOML, noting each problem under the table it came from. */
class Reader {
	readonly problems: string[] = [];
	source = MANIFEST_FILE;

	problem(where: string, message: string): void {
		this.problems.push(`${this.source}: ${where}: ${message}`);
	}

	/** Note each key of `table` outside `known`. */
	keys(where: string, table: Table, known: readonly string[]): void {
		for (const key of Object.keys(table)) if (!known.includes(key)) this.problem(where, `unknown key \`${key}\``);
	}

	string(where: string, value: unknown): string | undefined {
		if (typeof value === "string" && value.trim() !== "") return value;
		this.problem(where, "expected a non-empty string");
		return undefined;
	}

	boolean(where: string, value: unknown): boolean | undefined {
		if (typeof value === "boolean") return value;
		this.problem(where, "expected true or false");
		return undefined;
	}

	/** A positive whole number. */
	count(where: string, value: unknown): number | null {
		if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
		this.problem(where, "expected a positive whole number");
		return null;
	}

	/** A size in bytes. */
	bytes(where: string, value: unknown): number | null {
		const bytes = typeof value === "string" ? parseBytes(value) : null;
		if (bytes === null) this.problem(where, BYTES_EXPECTED);
		return bytes;
	}

	/** A list of distinct strings, each of which `check` accepts or explains. */
	list(where: string, value: unknown, check: (item: string) => string | null): string[] {
		if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
			this.problem(where, "expected a list of strings");
			return [];
		}
		const items = value as string[];
		for (const item of items) {
			const error = check(item);
			if (error !== null) this.problem(where, `\`${item}\`: ${error}`);
		}
		const repeated = items.filter((item, index) => items.indexOf(item) !== index);
		for (const item of new Set(repeated)) this.problem(where, `\`${item}\` is listed twice`);
		return items;
	}

	patterns(where: string, value: unknown): string[] {
		return this.list(where, value, patternError);
	}

	labels(where: string, value: unknown): string[] {
		return this.list(where, value, (item) => (LABEL.test(item) ? null : "expected letters, digits, `_`, `.`, or `-`"));
	}

	/** A file path from the repository root. */
	file(where: string, value: unknown): string | null {
		const path = this.string(where, value);
		if (path === undefined) return null;
		const error = /[*?]/.test(path) || path.endsWith("/") ? "expected a file path, not a pattern" : patternError(path);
		if (error !== null) this.problem(where, error);
		return path;
	}
}

/** How to read `commit`, through a `git` that returns a command's output and throws when it fails. */
export function commitReader(git: (args: string[]) => string, commit: string): ReadFile {
	return (path) => {
		const entry = git(["ls-tree", "--full-tree", commit, "--", path]);
		if (entry === "") return null;
		const oid = /^100\d+ blob (\w+)\t/.exec(entry)?.[1];
		return oid === undefined ? { kind: "link" } : { kind: "file", text: git(["cat-file", "blob", oid]) };
	};
}

const textReader =
	(text: string): ReadFile =>
	(path) =>
		path === MANIFEST_FILE ? { kind: "file", text } : null;

/** Parse a self-contained document. Includes require loadQuestManifest. */
export function parseQuestManifest(text: string): ParsedManifest {
	return loadQuestManifest(textReader(text));
}

/** The TOML of `file`, or an empty table once its problem is noted. */
function document(read: Reader, file: ManifestSource): Table {
	if (file === null) read.problems.push(`${read.source}: there is no such file`);
	else if (file.kind === "link") read.problems.push(`${read.source}: must be a regular file, not a symlink`);
	else {
		try {
			return parseToml(file.text);
		} catch (error) {
			if (!(error instanceof TomlError)) throw error;
			read.problems.push(`${read.source}: ${error.message}`);
		}
	}
	return {};
}

/** Paths to prefetch for asynchronous tree readers. The loader reports any errors. */
export function manifestIncludes(text: string): string[] {
	const read = new Reader();
	return readRepo(read, document(read, { kind: "file", text }).repo ?? {}).include;
}

/**
 * Parse and validate a repository's `quest.toml` and the manifests it includes, which hold only tests and setup steps:
 * the TOML, every key and value, and that each `after` and `unit_after` entry names a declared test a run of this one's tier includes, or
 * a setup step (the only kind a setup step may name), that declares `outputs` or runs on every platform this one does,
 * without a cycle, and that no release-gating test runs after a `release_gate = false` one.
 */
export function loadQuestManifest(readFile: ReadFile): ParsedManifest {
	const read = new Reader();
	const root = document(read, readFile(MANIFEST_FILE));
	read.keys("top level", root, ["repo", "tests", "setup", "fmt", "land", "gate"]);
	const repo = readRepo(read, root.repo ?? {});
	const fmt = root.fmt === undefined ? null : readFmt(read, root.fmt, repo.toolchain);
	const land = readLand(read, root.land ?? {});
	const gate = readGate(read, root.gate ?? {});
	const tasks: ManifestTask[] = [];
	/** The tests whose `cache` is the default, which depends on whether another task runs after them. */
	const settle: ManifestTask[] = [];
	/** The tests whose own table sets `cache = "remote"`. */
	const shared = new Set<ManifestTask>();
	const files = new Map([[MANIFEST_FILE, root]]);
	for (const path of repo.include) {
		read.source = path;
		const part = document(read, readFile(path));
		read.keys("top level", part, ["tests", "setup"]);
		files.set(path, part);
	}
	for (const kind of ["test", "setup"] as const)
		for (const [source, file] of files) {
			read.source = source;
			const tables = file[TABLE[kind]] ?? {};
			if (!isTable(tables)) {
				read.problem(TABLE[kind], `expected a table of \`[${TABLE[kind]}.<name>]\` tables`);
				continue;
			}
			for (const [name, table] of Object.entries(tables)) {
				const task = readTask(read, kind, name, table, repo, source);
				if (task === null) continue;
				// One name space, so an `after` entry names one task.
				const previous = tasks.find((other) => other.name === name);
				if (previous) {
					read.problem(
						header(task),
						previous.sourceFile === source
							? `[tests.${name}] has the same name; a setup step needs its own`
							: `duplicate task from ${previous.sourceFile}`,
					);
					continue;
				}
				tasks.push(task);
				if (gate.requireMemory && task.phase === "main" && (table as Table).memory === undefined)
					read.problem(header(task), "missing `memory`, which [gate] require_memory asks of each main-phase test");
				if ((table as Table).cache === "remote") {
					shared.add(task);
					if (repo.taskCache === null)
						read.problem(
							`${header(task)} cache`,
							'cache = "remote" requires [repo] task_cache = "public" or "private"',
						);
				}
				if (task.cpuFeatures && task.toolchain === "host")
					read.problem(`${header(task)} cpu_features`, "a host task has no digest to name the host's CPU features in");
				if (task.cache && task.toolchain === "host")
					read.problem(
						`${header(task)} cache`,
						"nothing pins the host's own tools, so its result cannot be reused; pin them with Nix or mise",
					);
				else if (task.cache && task.tier === "weekly")
					read.problem(
						`${header(task)} cache`,
						"a weekly test must run again on the same code, so its result cannot be reused",
					);
				else if (task.cache && task.outputs.length > 0)
					read.problem(`${header(task)} cache`, "a reused result would leave its `outputs` unwritten");
				// A result reused for a task others run after would leave them without the files it writes.
				else if (kind === "test" && (table as Table).cache === undefined) settle.push(task);
			}
		}
	const producers = new Set(tasks.flatMap(possibleAfter));
	for (const task of settle) if (producers.has(task.name)) task.cache = false;
	// What a mise prerequisite wrote came from a host no digest names in full, so its consumers' passes stay there too
	// unless their own tables share them.
	const byName = new Map(tasks.map((task) => [task.name, task]));
	const usesMise = (task: ManifestTask, seen = new Set<string>()): boolean =>
		task.toolchain === "mise" ||
		possibleAfter(task).some((name) => {
			const before = byName.get(name);
			if (before === undefined || seen.has(name)) return false;
			seen.add(name);
			return usesMise(before, seen);
		});
	for (const task of tasks) if (task.cache === "remote" && !shared.has(task) && usesMise(task)) task.cache = "local";
	if (land.generated !== null) {
		read.source = MANIFEST_FILE;
		const where = "[land.generated] on_failure_units";
		for (const unit of land.generated.onFailureUnits) {
			const [name = "", member, extra] = unit.split(":", 3);
			const task = byName.get(name);
			if (unit.trim() === "") continue; // readGenerated already reported it.
			if (member === "" && extra === undefined) read.problem(where, `\`${unit}\` needs a member name after the colon`);
			// Use the same alphabet as failedUnit in land-watch-red.
			else if (!/^[a-zA-Z0-9._@/-]+(?::[a-zA-Z0-9._@/-]+)?$/.test(unit))
				read.problem(where, `\`${unit}\` must be a unit or unit:member`);
			else if (task === undefined) {
				// The queue may report checks outside quest.toml. Catch likely typos before exact matching drops them.
				const close = tasks.find((t) => t.kind === "test" && oneTypo(name, t.name));
				if (close) read.problem(where, `no test is named \`${name}\`. Did you mean \`${close.name}\`?`);
			} else if (task.kind !== "test") read.problem(where, `no test is named \`${name}\``);
			else if (member !== undefined && task.workspace === null)
				read.problem(where, `\`${unit}\` names a member but \`${name}\` has no workspace`);
		}
	}
	checkAfter(read, tasks);
	checkReleaseGate(read, tasks);
	checkReports(read, tasks);
	return read.problems.length > 0
		? { ok: false, problems: read.problems }
		: { ok: true, manifest: { repo, tasks, fmt, land, gate } };
}

/** Why `path` cannot name an artifact or an included manifest, or null when it can. */
function artifactPath(path: string): string | null {
	return (
		patternError(path) ??
		(path.includes(":") || path.includes("\0") || path.split("/").some((part) => /^\.git[. ]*$/i.test(part))
			? "expected a repository-relative path outside Git metadata"
			: null)
	);
}

/** The platforms `table` targets through `platforms`, or `os` and `arch`, or else `defaults`. */
function readPlatforms(
	read: Reader,
	where: string,
	table: Table,
	nix: boolean,
	defaults: readonly Platform[],
): Platform[] {
	const noted = read.problems.length;
	const list = <T extends string>(key: string, choices: readonly T[]): T[] => {
		const items = read.list(`${where} ${key}`, table[key], (item) =>
			choices.includes(item as T) ? null : `expected one of ${choices.join(", ")}`,
		);
		return items.filter((item): item is T => choices.includes(item as T));
	};
	let targets: Platform[];
	if (table.platforms !== undefined) {
		if (table.os !== undefined || table.arch !== undefined) read.problem(where, "cannot mix platforms with os or arch");
		targets = list("platforms", TASK_PLATFORMS);
	} else if (table.os !== undefined || table.arch !== undefined) {
		const os = table.os === undefined ? HOST.filter((host) => !nix || host !== "windows") : list("os", HOST);
		const arch: TaskArch[] =
			table.arch === undefined ? TASK_ARCHES.filter((a) => a !== "armv7") : list("arch", TASK_ARCHES);
		if (table.os !== undefined && table.arch !== undefined)
			for (const system of os)
				for (const cpu of arch)
					if (!validPlatform(`${system}/${cpu}`)) read.problem(where, `unsupported platform ${system}/${cpu}`);
		targets = TASK_PLATFORMS.filter((p) => {
			const [system, cpu] = platformParts(p);
			return os.includes(system) && arch.includes(cpu);
		});
	} else targets = defaults.filter((p) => !nix || !p.startsWith("windows/"));
	if (targets.length === 0 && read.problems.length === noted) read.problem(where, "names no supported platform");
	if (nix && targets.some((p) => p.startsWith("windows/")))
		read.problem(
			`${where} ${table.os === undefined ? "platforms" : "os"}`,
			"Nix does not run on windows; set `nix = false` for a task that runs there",
		);
	return TASK_PLATFORMS.filter((p) => targets.includes(p));
}

function readRepo(read: Reader, table: unknown): ManifestRepo {
	const repo: ManifestRepo = {
		merge: "main",
		stable: "stable",
		cache: [],
		taskCache: null,
		invalidateAll: [],
		shell: [],
		shellEnvCache: true,
		ci: true,
		autoMerge: true,
		decisions: "maintainer",
		review: "sized",
		conventionalTitles: null,
		platforms: [...DEFAULT_PLATFORMS],
		primary: "linux/aarch64",
		include: [],
		toolchain: "nix",
	};
	if (!isTable(table)) {
		read.problem("repo", "expected a table");
		return repo;
	}
	read.keys("[repo]", table, REPO_KEYS);
	if (table.merge !== undefined) repo.merge = read.string("[repo] merge", table.merge) ?? repo.merge;
	if (table.stable !== undefined) repo.stable = read.string("[repo] stable", table.stable) ?? repo.stable;
	if (table.cache !== undefined) repo.cache = read.labels("[repo] cache", table.cache);
	if (table.task_cache !== undefined) {
		const value = TASK_VISIBILITIES.find((each) => each === table.task_cache);
		if (value !== undefined) repo.taskCache = value;
		else read.problem("[repo] task_cache", 'expected "public" or "private"');
	}
	if (table.invalidate_all !== undefined)
		repo.invalidateAll = read.patterns("[repo] invalidate_all", table.invalidate_all);
	if (table.shell !== undefined) repo.shell = read.patterns("[repo] shell", table.shell);
	if (table.shell_env_cache !== undefined)
		repo.shellEnvCache = read.boolean("[repo] shell_env_cache", table.shell_env_cache) ?? repo.shellEnvCache;
	if (table.ci !== undefined) repo.ci = read.boolean("[repo] ci", table.ci) ?? repo.ci;
	if (table.auto_merge !== undefined)
		repo.autoMerge = read.boolean("[repo] auto_merge", table.auto_merge) ?? repo.autoMerge;
	if (table.decisions !== undefined) {
		const value = DECISION_OWNERS.find((each) => each === table.decisions);
		if (value !== undefined) repo.decisions = value;
		else read.problem("[repo] decisions", 'expected "maintainer" or "orchestrator"');
	}
	if (table.review !== undefined) {
		const value = REVIEW_POLICIES.find((each) => each === table.review);
		if (value !== undefined) repo.review = value;
		else read.problem("[repo] review", 'expected "sized" or "guarded"');
	}
	if (table.conventional_titles !== undefined)
		repo.conventionalTitles = read.boolean("[repo] conventional_titles", table.conventional_titles) ?? null;
	repo.toolchain = readToolchain(read, "[repo]", table, repo.toolchain);
	if (table.include !== undefined) {
		const validate = (path: string) =>
			artifactPath(path) ??
			// Its name marks it to whatever guards or watches manifests by path, as the root's does.
			(!path.endsWith(`/${MANIFEST_FILE}`) || /[*?]/.test(path)
				? `expected the path of a ${MANIFEST_FILE} in a directory below the root`
				: null);
		repo.include = read
			.list("[repo] include", table.include, validate)
			.filter((path, index, all) => validate(path) === null && all.indexOf(path) === index);
	}
	const noted = read.problems.length;
	repo.platforms = readPlatforms(read, "[repo]", table, false, DEFAULT_PLATFORMS);
	if (table.primary !== undefined) {
		const primary = read.string("[repo] primary", table.primary);
		if (primary !== undefined && validPlatform(primary)) repo.primary = primary;
		else if (primary !== undefined) read.problem("[repo] primary", `expected one of ${TASK_PLATFORMS.join(", ")}`);
	}
	if (read.problems.length === noted && !repo.platforms.includes(repo.primary))
		read.problem("[repo] primary", `${repo.primary} is outside the repository's platforms`);
	return repo;
}

/**
 * Why the base whose tree `readFile` reads lands no PR without a maintainer's pick, or null when it does or has no
 * `quest.toml`. An invalid manifest may hide the opt-out, so it counts as one.
 */
export function autoMergeOptOut(readFile: ReadFile): string | null {
	if (readFile(MANIFEST_FILE) === null) return null;
	const parsed = loadQuestManifest(readFile);
	if (!parsed.ok) return `the base's ${MANIFEST_FILE} is invalid: ${parsed.problems.join("; ")}`;
	return parsed.manifest.repo.autoMerge ? null : `the base's ${MANIFEST_FILE} sets [repo] auto_merge = false`;
}

/** The configs release-plz reads at a repository's root, whose changelogs and bumps come from conventional titles. */
const RELEASE_PLZ_FILES = ["release-plz.toml", ".release-plz.toml"];
/** The root files {@link conventionalTitles} reads, for a caller that fetches them first. */
export const TITLE_POLICY_FILES: readonly string[] = [MANIFEST_FILE, ...RELEASE_PLZ_FILES];

/**
 * What makes the base whose tree `readFile` reads require Conventional Commits PR titles, or null when nothing does:
 * `[repo] conventional_titles` when set, else a release-plz config. A setting nothing can read may be an opt-in, so it
 * counts as one. Other mistakes in the manifest decide nothing here.
 */
export function conventionalTitles(readFile: ReadFile): string | null {
	const source = readFile(MANIFEST_FILE);
	if (source !== null) {
		const invalid = `the invalid [repo] conventional_titles in ${MANIFEST_FILE}`;
		if (source.kind === "link") return invalid;
		let repo: unknown;
		try {
			repo = parseToml(source.text).repo;
		} catch (error) {
			if (error instanceof TomlError) return invalid;
			throw error;
		}
		if (repo !== undefined && !isTable(repo)) return invalid;
		const value = repo?.conventional_titles;
		if (value === false) return null;
		if (value === true) return `[repo] conventional_titles in ${MANIFEST_FILE}`;
		if (value !== undefined) return invalid;
	}
	return RELEASE_PLZ_FILES.find((path) => readFile(path) !== null) ?? null;
}

/** The branch PRs merge into, and the one it promotes into. */
export interface RepoBranches {
	merge: string;
	stable: string;
}

/** The branch promoting `[repo] merge` into `[repo] stable`, which only its refresh job writes. */
export const PROMOTION = "quest-sync/main-to-stable";
/** The branch syncing `[repo] stable` back into `[repo] merge`. */
export const BACK_SYNC = "quest-sync/stable-to-main";

/**
 * The branches `[repo] merge` and `[repo] stable` name in the `quest.toml` text `manifest` (`main` and `stable` without
 * them, or without a file), or null when it is not TOML or either is not a branch name. Only these keys are read, so a
 * manifest written for another quest release still names them.
 */
export function repoBranches(manifest: string | null): RepoBranches | null {
	let repo: unknown;
	try {
		repo = manifest === null ? undefined : parseToml(manifest).repo;
	} catch (error) {
		if (error instanceof TomlError) return null;
		throw error;
	}
	const defaults = (parseQuestManifest("") as { ok: true; manifest: { repo: RepoBranches } }).manifest.repo;
	const { merge = defaults.merge, stable = defaults.stable } = (repo ?? {}) as Record<string, unknown>;
	const named = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
	return named(merge) && named(stable) ? { merge, stable } : null;
}

/** A table's `toolchain`, or its `nix` shorthand. */
function readToolchain(read: Reader, where: string, table: Table, otherwise: Toolchain): Toolchain {
	const nix = table.nix === undefined ? undefined : read.boolean(`${where} nix`, table.nix);
	const short = nix === undefined ? undefined : nix ? "nix" : "host";
	if (table.toolchain === undefined) return short ?? otherwise;
	const toolchain = TOOLCHAINS.find((each) => each === table.toolchain);
	if (toolchain === undefined) read.problem(`${where} toolchain`, 'expected "nix", "mise", or "host"');
	else if (nix !== undefined && nix !== (toolchain === "nix"))
		read.problem(`${where} nix`, `\`nix = ${nix}\` conflicts with \`toolchain = "${toolchain}"\``);
	return toolchain ?? short ?? otherwise;
}

/** A test's `cache`: a scope, or true for its toolchain's default one. */
function readCache(read: Reader, where: string, value: unknown, toolchain: Toolchain): CacheScope | false {
	if (typeof value === "boolean") return value && (toolchain === "mise" ? "local" : "remote");
	const scope = CACHE_SCOPES.find((each) => each === value);
	if (scope === undefined) read.problem(where, 'expected true, false, "local", or "remote"');
	return scope ?? false;
}

/** The keys a task and `[fmt]` share: its script, toolchain, where, and variables. */
function readCommand(
	read: Reader,
	where: string,
	table: Table,
	/** The variables the caller sets itself, which `environment` cannot replace. */
	reserved: readonly string[],
	defaults: Platform[] = DEFAULT_PLATFORMS,
	otherwise: Toolchain = "nix",
): { run: string; toolchain: Toolchain; os: Host[]; platforms: Platform[]; environment: Record<string, string> } {
	const field = (key: string) => `${where} ${key}`;
	let run: string | undefined;
	if (table.run === undefined) read.problem(where, "missing `run`");
	else run = read.string(field("run"), table.run);

	const toolchain = readToolchain(read, where, table, otherwise);
	const nix = toolchain === "nix";
	const platforms = readPlatforms(read, where, table, nix, defaults);
	const os = HOST.filter((host) => platforms.some((p) => platformParts(p)[0] === host));
	const environment: Record<string, string> = {};
	if (table.environment !== undefined) {
		if (!isTable(table.environment)) read.problem(field("environment"), "expected a table of strings");
		else
			for (const [key, value] of Object.entries(table.environment)) {
				const problem = nameProblem(key, reserved);
				if (problem !== null) read.problem(field("environment"), problem);
				if (typeof value !== "string") read.problem(field("environment"), `\`${key}\` is not a string`);
				else environment[key] = value;
			}
	}
	return { run: run ?? "", toolchain, os, platforms, environment };
}

function readGate(read: Reader, table: unknown): ManifestGate {
	if (!isTable(table)) {
		read.problem("[gate]", "expected a table");
		return { requireMemory: false };
	}
	read.keys("[gate]", table, ["require_memory"]);
	const { require_memory: value } = table;
	return { requireMemory: value !== undefined && (read.boolean("[gate] require_memory", value) ?? false) };
}

function readLand(read: Reader, table: unknown): ManifestLand {
	if (!isTable(table)) {
		read.problem("[land]", "expected a table");
		return { generated: null, pruneEmptyEpics: true, landingChecks: [] };
	}
	read.keys("[land]", table, ["generated", "prune_empty_epics", "landing_checks"]);
	const pruneEmptyEpics =
		table.prune_empty_epics === undefined
			? true
			: (read.boolean("[land] prune_empty_epics", table.prune_empty_epics) ?? true);
	return {
		generated: readGenerated(read, table.generated),
		pruneEmptyEpics,
		landingChecks: readLandingChecks(read, table.landing_checks),
	};
}

function readLandingChecks(read: Reader, tables: unknown): LandingCheck[] {
	if (tables === undefined) return [];
	if (!isTable(tables)) {
		read.problem("[land.landing_checks]", "expected a table of `[land.landing_checks.<name>]` tables");
		return [];
	}
	const checks: LandingCheck[] = [];
	for (const [name, table] of Object.entries(tables)) {
		const where = `[land.landing_checks.${name}]`;
		if (!LANDING_CHECK.test(name)) read.problem(where, "expected a lowercase kebab-case name");
		if (!isTable(table)) {
			read.problem(where, "expected a table");
			continue;
		}
		read.keys(where, table, LANDING_CHECK_KEYS);
		const field = (key: string) => `${where} ${key}`;
		let workflow = "";
		if (table.workflow === undefined) read.problem(where, "missing `workflow`");
		else {
			workflow = read.string(field("workflow"), table.workflow) ?? "";
			if (workflow && !/^[\w.-]+\.ya?ml$/.test(workflow))
				read.problem(
					field("workflow"),
					"expected a workflow file name under .github/workflows/, such as `landing.yml`",
				);
		}
		let artifact = "";
		if (table.artifact === undefined) read.problem(where, "missing `artifact`");
		else {
			artifact = read.string(field("artifact"), table.artifact) ?? "";
			// The characters `actions/upload-artifact` refuses in a name.
			if (/[":<>|*?\\/\r\n]/.test(artifact)) read.problem(field("artifact"), "is not a name an artifact can take");
		}
		let file = "";
		if (table.file === undefined) read.problem(where, "missing `file`");
		else file = read.file(field("file"), table.file) ?? "";
		checks.push({ name, workflow, artifact, file });
	}
	return checks;
}

/** Short language codes (js vs rs, js-check vs rs-check) and numbered shards can name parallel checks. */
function checkFamily(name: string): string {
	return name.replace(/(^|[-_])[a-z]{1,2}(?=$|[-_])/gi, "$1@").replace(/\d+/g, "#");
}

/** A single insertion, deletion, substitution, or adjacent swap in distinct task names. */
function oneTypo(a: string, b: string): boolean {
	if (Math.abs(a.length - b.length) > 1 || checkFamily(a) === checkFamily(b)) return false;
	let i = 0;
	while (i < a.length && a[i] === b[i]) i++;
	if (a.length > b.length) return a.slice(i + 1) === b.slice(i);
	if (a.length < b.length) return a.slice(i) === b.slice(i + 1);
	return (
		a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && b[i] === a[i + 1] && a.slice(i + 2) === b.slice(i + 2))
	);
}

function readGenerated(read: Reader, generated: unknown): LandGenerated | null {
	if (generated === undefined) return null;
	if (!isTable(generated)) {
		read.problem("[land.generated]", "expected a table");
		return null;
	}
	read.keys("[land.generated]", generated, GENERATED_KEYS);
	const where = (key: string) => `[land.generated] ${key}`;
	let paths: string[] = [];
	if (generated.paths === undefined) read.problem("[land.generated]", "missing `paths`");
	else {
		// Exact paths, since the watcher's validator allows a change to exactly these and nothing a pattern might reach.
		const error = (path: string) =>
			/[*?]/.test(path) || path.endsWith("/")
				? "expected a file or directory path, not a pattern"
				: path.split("/").includes(".git")
					? "names Git's own metadata"
					: patternError(path);
		paths = read.list(where("paths"), generated.paths, error);
		if (Array.isArray(generated.paths) && generated.paths.length === 0) read.problem(where("paths"), "names no path");
		const valid = paths.filter((path) => error(path) === null);
		for (const path of valid)
			if (valid.some((other) => other !== path && path.startsWith(`${other}/`)))
				read.problem(where("paths"), `\`${path}\` lies under another listed path`);
	}
	let command: string[] = [];
	if (generated.command === undefined) read.problem("[land.generated]", "missing `command`");
	else if (
		!Array.isArray(generated.command) ||
		generated.command.length === 0 ||
		generated.command.some((arg) => typeof arg !== "string")
	)
		read.problem(where("command"), "expected a non-empty list of strings, the command's argv");
	else {
		command = generated.command as string[];
		if (command[0]!.trim() === "") read.problem(where("command"), "names no program");
	}
	let onFailureUnits: string[] = [];
	if (generated.on_failure_units !== undefined)
		onFailureUnits = read.list(where("on_failure_units"), generated.on_failure_units, (unit) =>
			unit.trim() === "" ? "expected a non-empty string" : null,
		);
	return { paths, command, onFailureUnits };
}

function readFmt(read: Reader, table: unknown, otherwise: Toolchain): ManifestFmt | null {
	if (!isTable(table)) {
		read.problem("[fmt]", "expected a table");
		return null;
	}
	read.keys("[fmt]", table, FMT_KEYS);
	// A formatter without an explicit target keeps the pre-platform behavior: every native Nix host.
	const { run, toolchain, os, environment } = readCommand(read, "[fmt]", table, [], DEFAULT_PLATFORMS, otherwise);
	return { run, toolchain, os, environment };
}

function readTask(
	read: Reader,
	kind: ManifestTask["kind"],
	name: string,
	table: unknown,
	/** `[repo]`, whose `ci` and toolchain a task's own table overrides. */
	repo: Pick<ManifestRepo, "ci" | "platforms" | "toolchain">,
	sourceFile: string,
): ManifestTask | null {
	const where = header({ kind, name });
	if (!NAME.test(name)) read.problem(where, "a task name holds only letters, digits, `_`, and `-`");
	if (!isTable(table)) {
		read.problem(where, "expected a table");
		return null;
	}
	read.keys(where, table, kind === "test" ? TEST_KEYS : SETUP_KEYS);
	const field = (key: string) => `${where} ${key}`;

	let tier: TaskTier | undefined;
	if (kind === "test") {
		if (table.tier === undefined) read.problem(where, "missing `tier`");
		else if (TASK_TIERS.includes(table.tier as TaskTier)) tier = table.tier as TaskTier;
		else read.problem(field("tier"), `expected one of ${TASK_TIERS.join(", ")}`);
	}
	let phase: TaskPhase = "main";
	if (kind === "test" && table.phase !== undefined) {
		const value = TASK_PHASES.find((each) => each === table.phase);
		if (value !== undefined) phase = value;
		else read.problem(field("phase"), `expected one of ${TASK_PHASES.join(", ")}`);
	}
	const { run, toolchain, os, platforms, environment } = readCommand(
		read,
		where,
		table,
		RESERVED,
		repo.platforms,
		repo.toolchain,
	);
	let devShell = "default";
	if (table.dev_shell !== undefined) {
		if (toolchain !== "nix") read.problem(field("dev_shell"), "applies only to a task that runs in Nix");
		else if (typeof table.dev_shell !== "string" || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(table.dev_shell))
			read.problem(field("dev_shell"), "expected a single Nix attribute name, such as `rust`");
		else devShell = table.dev_shell;
	}

	const list = (key: string, parse: (where: string, value: unknown) => string[]) =>
		table[key] === undefined ? [] : parse(field(key), table[key]);
	const task: ManifestTask = {
		name,
		kind,
		tier: kind === "setup" ? null : (tier ?? "pr"),
		phase: kind === "setup" ? null : phase,
		tags: list("tags", (where, value) => {
			const tags = read.labels(where, value);
			if (Array.isArray(value) && value.length === 0) read.problem(where, "expected at least one tag");
			return tags;
		}),
		run,
		after: list("after", (where, value) => read.list(where, value, () => null)),
		// A setup step's own inputs select only its consumers, through `after`.
		paths: kind === "setup" ? [] : table.paths === undefined ? null : read.patterns(field("paths"), table.paths),
		exclude: list("exclude", (where, value) => read.patterns(where, value)),
		inputs: list("inputs", (where, value) => read.patterns(where, value)),
		caches: list("caches", (where, value) => read.labels(where, value)),
		cpus: table.cpus === undefined ? null : read.count(field("cpus"), table.cpus),
		memory: table.memory === undefined ? null : read.bytes(field("memory"), table.memory),
		os,
		platforms,
		scoped: table.platforms !== undefined || table.os !== undefined || table.arch !== undefined,
		outputs: list("outputs", (where, value) => read.list(where, value, artifactPath)),
		sourceFile,
		capabilities: list("capabilities", (where, value) => read.labels(where, value)),
		...(toolchain === "nix" ? { toolchain, devShell } : { toolchain, devShell: null }),
		workspace: null,
		excludeUnits: [],
		unitInputs: Object.create(null),
		unitScope: "coarse",
		unitAfter: Object.create(null),
		// A test's default is settled once every task's `after` is known. A nightly or weekly test, such as a benchmark
		// or a live interop suite, must run again on the same code, and metrics describe the run that wrote them: a
		// reused pass would skip each. A deterministic nightly test may still opt in, so a `main` nightly's passes serve
		// the release gate. A setup step writes files its consumers read, which a reused pass would not restore.
		cache:
			kind === "setup"
				? false
				: readCache(
						read,
						field("cache"),
						table.cache ??
							(toolchain !== "host" &&
								tier !== "nightly" &&
								tier !== "weekly" &&
								table.metrics === undefined &&
								(table.outputs === undefined || (Array.isArray(table.outputs) && table.outputs.length === 0))),
						toolchain,
					),
		cpuFeatures:
			table.cpu_features === undefined ? false : (read.boolean(field("cpu_features"), table.cpu_features) ?? false),
		releaseGate: kind === "test" && tier !== "weekly",
		environment,
		pass: list("pass", (where, value) =>
			read.list(where, value, (item) =>
				!VARIABLE.test(item)
					? "is not a variable name"
					: RESERVED.includes(item)
						? `quest test sets \`${item}\` itself`
						: null,
			),
		),
		ci: table.ci === undefined ? repo.ci : (read.boolean(field("ci"), table.ci) ?? repo.ci),
		junit: table.junit === undefined ? null : read.file(field("junit"), table.junit),
		metrics: table.metrics === undefined ? null : read.file(field("metrics"), table.metrics),
	};
	for (const key of ["paths", "inputs"] as const)
		for (const path of task[key] ?? []) {
			if (/[*?]/.test(path)) continue;
			const excluded = task.exclude.find((pattern) => matches(pattern, path));
			if (excluded !== undefined) read.problem(field(key), `\`${path}\` is excluded by \`${excluded}\``);
		}
	// A task that strips `CI` cannot also ask for it.
	if (!task.ci) {
		const from =
			table.ci === undefined ? "`[repo] ci = false` strips; set `ci = true` here to keep it" : "`ci = false` strips";
		if (task.pass.some((name) => name.toUpperCase() === "CI"))
			read.problem(field("pass"), `names \`CI\`, which ${from}`);
		if (Object.keys(task.environment).some((name) => name.toUpperCase() === "CI"))
			read.problem(field("environment"), `sets \`CI\`, which ${from}`);
	}
	if (toolchain === "host" && task.pass.length > 0)
		read.problem(field("pass"), "host tasks already receive the caller's environment");
	const assigned = new Set(Object.keys(environment).map((name) => name.toUpperCase()));
	for (const name of task.pass)
		if (assigned.has(name.toUpperCase())) read.problem(field("pass"), `\`${name}\` is also set by \`environment\``);
	if (kind === "test" && table.release_gate !== undefined) {
		const gate = read.boolean(field("release_gate"), table.release_gate);
		if (tier !== "nightly")
			read.problem(
				field("release_gate"),
				"applies only to a nightly test: pr, gate, and release-gate tests always gate a release, and weekly tests never do",
			);
		else if (gate !== undefined) task.releaseGate = gate;
	}
	if (table.workspace !== undefined) {
		const kind = WORKSPACES.find((each) => each === table.workspace);
		if (kind !== undefined) task.workspace = kind;
		else read.problem(field("workspace"), 'expected "cargo" or "js"');
	}
	if (table.exclude_units !== undefined) {
		task.excludeUnits = read.list(field("exclude_units"), table.exclude_units, (item) =>
			UNIT_PATTERN.test(item) ? null : "expected a unit name, with `*` and `?` wildcards",
		);
		if (task.workspace === null) read.problem(field("exclude_units"), "applies only to a task with `workspace`");
	}
	if (table.unit_inputs !== undefined) {
		const at = field("unit_inputs");
		if (task.workspace === null) read.problem(at, "applies only to a task with `workspace`");
		if (!isTable(table.unit_inputs)) read.problem(at, "expected a table of input patterns by unit name");
		else
			for (const [name, patterns] of Object.entries(table.unit_inputs)) {
				if (read.string(at, name) === undefined) continue;
				task.unitInputs[name] = read.patterns(`${at} ${name}`, patterns);
				if (Array.isArray(patterns) && patterns.length === 0)
					read.problem(`${at} ${name}`, "expected at least one pattern");
			}
	}
	if (table.unit_scope !== undefined) {
		const at = field("unit_scope");
		const scope = read.string(at, table.unit_scope);
		if (scope !== undefined) {
			if (scope !== "package") read.problem(at, 'expected "package"');
			else task.unitScope = scope;
		}
		if (task.workspace !== "js") read.problem(at, 'applies only to a task with workspace = "js"');
	}
	for (const [unit, patterns] of Object.entries(task.unitInputs))
		for (const path of patterns) {
			if (/[*?]/.test(path)) continue;
			const excluded = task.exclude.find((pattern) => matches(pattern, path));
			if (excluded !== undefined)
				read.problem(`${field("unit_inputs")} ${unit}`, `\`${path}\` is excluded by \`${excluded}\``);
		}
	if (table.unit_after !== undefined) {
		const at = field("unit_after");
		if (task.workspace === null) read.problem(at, "applies only to a task with `workspace`");
		if (!isTable(table.unit_after)) read.problem(at, "expected a table of task names by unit name");
		else
			for (const [name, after] of Object.entries(table.unit_after)) {
				if (read.string(at, name) === undefined) continue;
				task.unitAfter[name] = read.list(`${at} ${name}`, after, () => null);
				if (Array.isArray(after) && after.length === 0) read.problem(`${at} ${name}`, "expected at least one task");
			}
	}
	if (
		Array.isArray(table.paths) &&
		table.paths.length === 0 &&
		task.inputs.length === 0 &&
		task.after.length === 0 &&
		Object.keys(task.unitInputs).length === 0 &&
		Object.keys(task.unitAfter).length === 0 &&
		task.workspace === null
	)
		read.problem(
			field("paths"),
			"selects no files on diffs. Omit paths to run on any change, or list at least one pattern",
		);
	if (task.workspace !== null) {
		const cargo = task.workspace === "cargo";
		if (selectsWorkspace(run, task.workspace))
			read.problem(
				field("run"),
				`selects the whole workspace without referencing $${cargo ? "QUEST_CARGO_PACKAGES" : "QUEST_BUN_FILTERS"} or $QUEST_UNITS`,
			);
		// Each unit's pass needs its own metrics, which one run of several units cannot attribute.
		if (task.metrics !== null)
			read.problem(field("metrics"), "a workspace task runs many units at once, so no metrics file can be one unit's");
	}
	return task;
}
