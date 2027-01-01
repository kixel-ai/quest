// Validate the small set of root files that mise tasks read. This deliberately keeps
// the cache boundary conservative instead of trying to emulate mise's configuration.
import { MANIFEST_FILE, MISE_FILES, type ReadFile } from "@kixel-ai/quest-core/manifest-types";
import { parseToml, TomlError } from "@kixel-ai/quest-core/toml";

type Table = Record<string, unknown>;
const isTable = (value: unknown): value is Table =>
	value !== null && typeof value === "object" && !Array.isArray(value);
const versions = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);

/** Backends whose lock entries carry a content checksum. */
const CHECKSUM_BACKENDS = ["core", "aqua", "github", "gitlab", "forgejo", "http"];
const unpinnedBackend = (name: string): boolean => {
	const backend = /^([^:/]+):/.exec(name)?.[1];
	return backend !== undefined && !CHECKSUM_BACKENDS.includes(backend);
};

const hostTool = (value: unknown): boolean =>
	versions(value).some((each) =>
		typeof each === "string"
			? /^(?:system$|path:)/.test(each)
			: isTable(each) && ("path" in each || hostTool(each.version ?? null)),
	);
const templated = (value: unknown): boolean => /\{\{|\{%/.test(JSON.stringify(value) ?? "");
const looseToolOption = (value: unknown): string | null => {
	for (const option of ["postinstall", "virtualenv"])
		if (versions(value).some((entry) => isTable(entry) && option in entry)) return option;
	return null;
};

function configProblem(config: Table): string | null {
	if ("env" in config) return "uses [env], which can read variables and files no digest names";
	const settings = isTable(config.settings) ? config.settings : {};
	if (settings.lockfile === false) return "sets settings.lockfile = false, so mise.lock does not pin the tools";
	if ("env_file" in settings) return "sets settings.env_file, which can read variables and files no digest names";
	if (templated(settings)) return "uses a template in settings, which can read what no digest names";
	if (isTable(config.hooks) && Object.keys(config.hooks).length > 0)
		return "uses hooks, which can change the environment without a digest name";
	for (const key of ["tools", "tool_alias"]) {
		if (templated(config[key])) return `uses a template in ${key}, which can read what no digest names`;
	}
	const tools = isTable(config.tools) ? config.tools : {};
	const host = Object.keys(tools).filter((name) => hostTool(tools[name]));
	if (host.length > 0) return `takes ${host.join(", ")} from the host, which mise.lock does not pin`;
	const loose = Object.entries(tools).flatMap(([name, value]) => {
		const option = looseToolOption(value);
		return option === null ? [] : [`${name}.${option}`];
	});
	if (loose.length > 0)
		return `sets ${loose.join(", ")}, which mise.lock does not pin; run the command in a [setup.*] step of ${MANIFEST_FILE}`;
	const aliases = isTable(config.tool_alias) ? config.tool_alias : {};
	const backends = [
		...Object.keys(tools),
		...Object.values(aliases).flatMap((value) => {
			const backend = isTable(value) ? value.backend : value;
			return typeof backend === "string" ? [backend] : [];
		}),
	].filter(unpinnedBackend);
	if (backends.length > 0)
		return `takes ${backends.join(", ")} from a backend mise.lock does not pin by checksum; use ${CHECKSUM_BACKENDS.map((each) => `${each}:`).join(", ")}, or install it in a [setup.*] step of ${MANIFEST_FILE}`;
	return null;
}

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

function movingRust(lock: Table): string[] {
	return Object.entries(isTable(lock.tools) ? lock.tools : {}).flatMap(([name, entries]) =>
		versions(entries).flatMap((entry) => {
			if (!isTable(entry) || (entry.backend ?? name) !== "core:rust") return [];
			const version = String(entry.version);
			return /^(?:\d+\.\d+\.\d+|(?:nightly|beta)-\d{4}-\d{2}-\d{2})$/.test(version) ? [] : [version];
		}),
	);
}

function lockProblem(lock: Table): string | null {
	const moving = movingRust(lock);
	if (moving.length > 0)
		return `locks rust at ${moving.join(", ")}, whose release changes; pin a release such as 1.90.0, or a dated channel such as nightly-2026-12-01`;
	const loose = Object.entries(isTable(lock.tools) ? lock.tools : {}).flatMap(([name, entries]) =>
		versions(entries).flatMap((entry) => {
			if (!isTable(entry)) return [name];
			const backend = typeof entry.backend === "string" ? entry.backend : name;
			if (!unpinnedBackend(backend) && checksummed(entry)) return [];
			return [backend === name ? name : `${name} (${backend})`];
		}),
	);
	return loose.length > 0
		? `takes ${[...new Set(loose)].join(", ")} from a backend mise.lock does not pin by checksum; use ${CHECKSUM_BACKENDS.map((each) => `${each}:`).join(", ")}, or install it in a [setup.*] step of ${MANIFEST_FILE}`
		: null;
}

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
			parsed = parseToml(file.text) as Table;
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
	if (rustLocked) {
		const file = read("rust-toolchain.toml");
		if (file?.kind === "file") {
			try {
				const parsed = parseToml(file.text) as Table;
				const toolchain = isTable(parsed.toolchain) ? parsed.toolchain : parsed;
				if (typeof toolchain.channel === "string" && !rustVersions.includes(toolchain.channel))
					return `${needed} rust-toolchain.toml selects ${toolchain.channel}, outside mise.lock's pinned Rust release`;
			} catch {
				// The regular toolchain checks report malformed files.
			}
		}
	}
	return null;
}
