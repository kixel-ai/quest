// Validate the small set of root files that mise tasks read. Keep this separate from mise execution so `quest check`
// does not load the task cache.
import { MANIFEST_FILE, MISE_FILES, type ReadFile } from "@kixel-ai/quest-core/manifest";
import { parseToml, TomlError } from "@kixel-ai/quest-core/toml";

type Table = Record<string, unknown>;

const isTable = (value: unknown): value is Table =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The mise.toml tables a mise task may rely on. Any other, such as `[env]`, can read files and variables no digest
 * names, and `quest.toml`'s own `environment` sets a task's variables.
 */
const TABLES = ["min_version", "settings", "tasks", "tool_alias", "tools"];

/**
 * The settings a mise task may rely on: each only shapes how mise downloads, verifies, or prints. Any other may take a
 * version or tool from the host or a file no digest names, run a command, or build a tool with the host's compiler.
 */
const SETTINGS = new Set([
	"always_keep_download",
	"aqua.cosign",
	"aqua.github_attestations",
	"aqua.minisign",
	"aqua.slsa",
	"color",
	"disable_hints",
	"experimental",
	"fetch_remote_versions_timeout",
	"github.github_attestations",
	"github.slsa",
	"github_attestations",
	"http_download_timeout",
	"http_retries",
	"http_timeout",
	"jobs",
	"locked",
	"locked_verify_provenance",
	"minimum_release_age",
	"node.verify",
	"paranoid",
	"pin",
	"python.github_attestations",
	"quiet",
	"slsa",
	"terminal_progress",
	"verbose",
]);

/** The dotted names of the settings in `table`, such as `python.uv_venv_auto`. */
const settingNames = (table: Table, prefix = ""): string[] =>
	Object.entries(table).flatMap(([key, value]) =>
		isTable(value) ? settingNames(value, `${prefix}${key}.`) : [`${prefix}${key}`],
	);

/** The backends whose downloads mise.lock pins by checksum. Others, such as `npm:`, resolve or build more as they install. */
const BACKENDS = ["core", "aqua", "github", "gitlab", "forgejo", "http"];

/** Whether `name`, a tool or backend, names a backend mise.lock does not pin; a bare tool's is in the lock. */
const unpinned = (name: string): boolean => {
	const backend = /^([^:/]+):/.exec(name)?.[1];
	return backend !== undefined && !BACKENDS.includes(backend);
};

/** Every version `[tools]` asks of one tool. */
const versions = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);

/** Whether a `[tools]` value takes the host's own copy, which mise accepts even when locked and no lock entry pins. */
const hostTool = (value: unknown): boolean =>
	versions(value).some((each) =>
		typeof each === "string"
			? /^(?:system$|path:)/.test(each)
			: isTable(each) && ("path" in each || hostTool(each.version ?? null)),
	);

/** The options of a `[tools]` value that reach past what mise.lock pins: a command, and a directory of the checkout. */
const looseOptions = (value: unknown): string[] =>
	["postinstall", "virtualenv"].filter((key) => versions(value).some((each) => isTable(each) && key in each));

/** Whether `value` holds a template, which mise renders with the caller's variables and the output of commands. */
const templated = (value: unknown): boolean => /\{\{|\{%/.test(JSON.stringify(value) ?? "");

/** Whether a mise.lock entry pins each download by checksum, or is Rust, whose rustup verifies its own. */
function checksummed(entry: Table): boolean {
	if (entry.backend === "core:rust") return true;
	const platforms = Object.entries(entry).flatMap(([key, value]) =>
		key.startsWith("platforms.") ? [value] : key === "platforms" && isTable(value) ? Object.values(value) : [],
	);
	return (
		platforms.length > 0 &&
		platforms.every((each) => isTable(each) && typeof each.checksum === "string" && each.checksum !== "")
	);
}

/** What is wrong with mise.toml's `config` for a task whose digest names only its bytes and mise.lock's, or null. */
function configProblem(config: Table): string | null {
	const settings = config.settings ?? {};
	const other = [
		...Object.keys(config).filter((key) => !TABLES.includes(key)),
		...(isTable(settings) ? settingNames(settings, "settings.") : ["settings"]).filter(
			(name) =>
				!SETTINGS.has(name.slice("settings.".length)) &&
				// The lock is needed, so only turning it off is refused.
				!(name === "settings.lockfile" && isTable(settings) && settings.lockfile === true),
		),
	];
	if (other.length > 0)
		return `sets ${other.join(", ")}, which no digest names; it may set only ${TABLES.join(", ")}, and settings that only shape how mise downloads, verifies, or prints, and a task's variables belong in ${MANIFEST_FILE}'s \`environment\``;
	const tools = isTable(config.tools) ? config.tools : {};
	const aliases = isTable(config.tool_alias) ? config.tool_alias : {};
	const dynamic = ["settings", "tool_alias", "tools"].filter((key) => templated(config[key]));
	if (dynamic.length > 0)
		return `uses a template in ${dynamic.join(", ")}, which can read what no digest names; write the value out`;
	const host = Object.keys(tools).filter((name) => hostTool(tools[name]));
	if (host.length > 0) return `takes ${host.join(", ")} from the host, which mise.lock does not pin`;
	const loose = Object.entries(tools).flatMap(([name, value]) => looseOptions(value).map((key) => `${name}.${key}`));
	if (loose.length > 0)
		return `sets ${loose.join(", ")}, which mise.lock does not pin; run the command in a [setup.*] step of ${MANIFEST_FILE}`;
	const backends = [
		...Object.keys(tools),
		...Object.values(aliases).flatMap((alias) => {
			const backend = isTable(alias) ? alias.backend : alias;
			return typeof backend === "string" ? [backend] : [];
		}),
	].filter(unpinned);
	return backends.length > 0 ? `takes ${unpinnedTools(backends)}` : null;
}

const unpinnedTools = (names: string[]) =>
	`${names.join(", ")} from a backend mise.lock does not pin by checksum; use ${BACKENDS.map((each) => `${each}:`).join(", ")}, or install it in a [setup.*] step of ${MANIFEST_FILE}`;

/** The Rust channels `lock` holds by name, as mise 2026.11.6 locks `stable`, whose release moves under one lock. */
const movingRust = (lock: Table): string[] =>
	Object.entries(isTable(lock.tools) ? lock.tools : {}).flatMap(([name, entries]) =>
		versions(entries).flatMap((entry) => {
			if (!isTable(entry) || (entry.backend ?? name) !== "core:rust") return [];
			const version = String(entry.version);
			return /^(?:\d+\.\d+\.\d+|(?:nightly|beta)-\d{4}-\d{2}-\d{2})$/.test(version) ? [] : [version];
		}),
	);

/** What `lock`, a parsed mise.lock, leaves unpinned, or null. mise's registry gives a bare name's backend only here. */
function lockProblem(lock: Table): string | null {
	const moving = movingRust(lock);
	if (moving.length > 0)
		return `locks rust at ${moving.join(", ")}, whose release changes; pin a release such as 1.90.0, or a dated channel such as nightly-2026-12-01`;
	const loose = Object.entries(isTable(lock.tools) ? lock.tools : {}).flatMap(([name, entries]) =>
		versions(entries).flatMap((entry) => {
			if (!isTable(entry)) return [name];
			const backend = typeof entry.backend === "string" ? entry.backend : name;
			if (!unpinned(backend) && checksummed(entry)) return [];
			return [backend === name ? name : `${name} (${backend})`];
		}),
	);
	return loose.length > 0 ? `takes ${unpinnedTools([...new Set(loose)])}` : null;
}

/** Why `users`, the tasks that use mise, cannot run with the root files `read` finds, or null when they can. */
export function miseProblem(read: ReadFile, users: string[]): string | null {
	if (users.length === 0) return null;
	const needed = `${MANIFEST_FILE}: mise is needed by ${users.join(", ")}, but`;
	let rustLocked = false;
	const rustVersions: string[] = [];
	for (const path of MISE_FILES) {
		const file = read(path);
		if (file === null) return `${needed} there is no ${path} at its root; \`mise lock\` writes mise.lock`;
		if (file.kind === "link") return `${needed} ${path} is a symlink, not a regular file at its root`;
		let parsed: Table;
		try {
			parsed = parseToml(file.text);
		} catch (error) {
			if (!(error instanceof TomlError)) throw error;
			return `${needed} ${path} does not parse: ${error.message}`;
		}
		const problem = path === "mise.toml" ? configProblem(parsed) : lockProblem(parsed);
		if (problem !== null) return `${needed} ${path} ${problem}`;
		if (path === "mise.lock")
			for (const [name, entries] of Object.entries(isTable(parsed.tools) ? parsed.tools : {}))
				for (const entry of versions(entries))
					if (isTable(entry) && (entry.backend ?? name) === "core:rust") {
						rustLocked = true;
						rustVersions.push(String(entry.version));
					}
	}
	let rustToolchain: ReturnType<ReadFile> | null = null;
	try {
		rustToolchain = read("rust-toolchain.toml");
	} catch {
		// Older ReadFile callers expose only the two mise roots.
	}
	if (rustLocked && rustToolchain?.kind === "file") {
		let channel: string | undefined;
		try {
			const parsed = parseToml(rustToolchain.text) as Table;
			const toolchain = isTable(parsed.toolchain) ? parsed.toolchain : parsed;
			if (typeof toolchain.channel === "string") channel = toolchain.channel;
		} catch {
			// A malformed toolchain file is handled by the normal manifest/toolchain checks.
		}
		if (channel !== undefined && !rustVersions.includes(channel))
			return `${needed} rust-toolchain.toml selects ${channel}, outside mise.lock's pinned Rust release`;
	}
	return null;
}
