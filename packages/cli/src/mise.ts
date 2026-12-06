import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { parse, stringify, TomlError, type TomlTable } from "smol-toml";
import { git } from "./git";
import { requireProgram } from "./program";
import { nixSystem } from "./task-cache";

type ToolOptions = { version_prefix?: string; bin?: string };
type Mapping = string | ({ backend: string } & ToolOptions);

const NIX_TO_MISE = new Map<string, Mapping>([
	["actionlint", "aqua:rhysd/actionlint"],
	["bun", "core:bun"],
	["bws", { backend: "github:bitwarden/sdk-sm", version_prefix: "bws-v" }],
	["cargo-audit", { backend: "github:RustSec/rustsec", version_prefix: "cargo-audit/v" }],
	["cargo-hakari", { backend: "github:guppy-rs/guppy", version_prefix: "cargo-hakari-" }],
	["direnv", { backend: "github:direnv/direnv", bin: "direnv" }],
	["gh", "aqua:cli/cli"],
	["jq", "aqua:jqlang/jq"],
	["just", "aqua:casey/just"],
	["nodejs", "core:node"],
	["ShellCheck", "aqua:koalaman/shellcheck"],
	["shellcheck", "aqua:koalaman/shellcheck"],
	["shfmt", "aqua:mvdan/sh"],
	["token-max", "github:kixel-ai/token-max"],
	["uv", "aqua:astral-sh/uv"],
	["zizmor", "aqua:zizmorcore/zizmor"],
]);

const IGNORED_PNAMES = new Set([
	// Bootstrap tools and the separately installed Quest, whose merge-driver pin need not be a release.
	"git",
	"mise",
	"nix",
	"quest",
	// Rust comes from rust-toolchain.toml, and Python environments from uv.
	"cargo",
	"clippy",
	"python",
	"python3",
	"rust-analyzer",
	"rust-bin",
	"rustc",
	"rustfmt",
	"rustup",
	// Host utilities, native libraries, and tools built for the Nix shell or the server.
	"bash",
	"cacert",
	"clickhouse",
	"coreutils",
	"curl",
	"findutils",
	"gawk",
	"gnugrep",
	"gnumake",
	"gnused",
	"gnutar",
	"gzip",
	"nixfmt",
	"openssl",
	"pkg-config",
	"time",
	"treefmt",
	"tzdata",
	"unzip",
	"util-linux",
	"xz",
	"zlib",
	"zstd",
]);

const DEFAULT_PLATFORMS = ["linux-x64", "linux-arm64", "macos-arm64", "windows-x64"];
const SHELL_INPUTS = `shell: map
  (p: { pname = p.pname or null; version = p.version or null; name = p.name or null; })
  ((shell.nativeBuildInputs or []) ++ (shell.buildInputs or []))`;

type Tool = { backend: string; version: string; options: ToolOptions };

/** Classify Nix shell inputs and derive the exact mise requests. */
export function mappedTools(inputs: unknown): Map<string, Tool> {
	if (!Array.isArray(inputs)) throw new Error("nix eval did not return a list of dev shell packages");
	const tools = new Map<string, Tool>();
	const unknown = new Set<string>();
	for (const input of inputs) {
		const { pname, version, name } = input as { pname: unknown; version: unknown; name: unknown };
		// Wrappers made with writeShellScriptBin have a name but no pname.
		if (pname === null) continue;
		if (typeof pname !== "string" || pname === "") throw new Error(`invalid dev shell package pname: ${name}`);
		if (IGNORED_PNAMES.has(pname)) continue;
		const mapping = NIX_TO_MISE.get(pname);
		if (!mapping) {
			unknown.add(pname);
			continue;
		}
		if (typeof version !== "string" || !version.trim())
			throw new Error(`dev shell package ${pname} has no version`);
		const { backend, ...options } = typeof mapping === "string" ? { backend: mapping } : mapping;
		const key = backend.startsWith("core:") ? backend.slice("core:".length) : backend;
		const tool = { backend, version, options };
		if (tools.has(key) && !isDeepStrictEqual(tools.get(key), tool))
			throw new Error(`dev shell has conflicting versions for mise tool ${key}`);
		tools.set(key, tool);
	}
	if (unknown.size > 0)
		throw new Error(`unclassified dev shell packages: ${[...unknown].sort().join(", ")}; classify them in Quest`);
	return new Map([...tools].sort(([a], [b]) => a.localeCompare(b, "en")));
}

function requests(tools: ReadonlyMap<string, Tool>): TomlTable {
	const wanted: TomlTable = Object.create(null);
	for (const [name, { version, options }] of tools)
		wanted[name] =
			Object.keys(options).length > 0 ? Object.assign(Object.create(null), { version }, options) : version;
	return wanted;
}

// A line that looks like a table header can be inside a multiline value.
function parses(text: string): boolean {
	try {
		parse(text);
		return true;
	} catch (error) {
		if (error instanceof TomlError) return false;
		throw error;
	}
}

/** Replace the tools declarations while preserving the rest of the TOML source. */
export function withTools(text: string | undefined, tools: ReadonlyMap<string, Tool>): string {
	const wanted = requests(tools);
	if (text === undefined) return stringify({ settings: { lockfile_platforms: DEFAULT_PLATFORMS }, tools: wanted });
	const config = parse(text);
	if (isDeepStrictEqual(config.tools, wanted)) return text;
	const parts: string[] = [];
	let start = 0;
	let inTable = false;
	const keep = (part: string) => {
		if (Object.hasOwn(parse(part), "tools")) {
			// Preserve standalone comments and whitespace after the tools declaration.
			const lines = part.split(/(?<=\n)/);
			let footer = lines.length;
			while (footer > 0 && /^[ \t]*(?:#|\s*$)/.test(lines[footer - 1]!)) footer--;
			return lines.slice(footer).join("");
		}
		return part;
	};
	for (const line of text.matchAll(/^[ \t]*[^ \t#\r\n][^\r\n]*/gm)) {
		const header = line[0].trimStart().startsWith("[") && parses(line[0]);
		if ((header || !inTable) && parses(text.slice(start, line.index))) {
			parts.push(keep(text.slice(start, line.index)));
			start = line.index;
			inTable ||= header;
		}
	}
	parts.push(keep(text.slice(start)));
	const rest = parts.join("");
	const newline = text.includes("\r\n") ? "\r\n" : "\n";
	const separator =
		rest === "" || rest.endsWith(newline + newline) ? "" : rest.endsWith(newline) ? newline : newline + newline;
	return rest + separator + stringify({ tools: wanted }).replaceAll("\n", newline);
}

function table(value: unknown): value is TomlTable {
	return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === null;
}

/** Verify that the lock covers exactly the derived versions, backends, and options. */
export function checkLock(text: string, tools: ReadonlyMap<string, Tool>): void {
	const lock = parse(text);
	const entries = lock.tools ?? Object.create(null);
	if (!table(entries)) throw new Error("mise.lock has an invalid tools table");
	for (const [name, { backend, version, options }] of tools) {
		const versions = entries[name];
		const entry = Array.isArray(versions) && versions.length === 1 ? versions[0] : undefined;
		// mise records resolution options in the lock. bin only names the installed file.
		const { bin: _, ...resolution } = options;
		if (
			!table(entry) ||
			entry.version !== version ||
			entry.backend !== backend ||
			(entry.options !== undefined && !table(entry.options)) ||
			!isDeepStrictEqual({ ...entry.options }, resolution) ||
			(lock.lockfile_version !== undefined &&
				lock.lockfile_version !== 0 &&
				!isDeepStrictEqual(entry.specifiers, [version]))
		)
			throw new Error(`mise.lock does not lock ${name}@${version} with its configured backend and options`);
		const platforms = Object.entries(entry).filter(([key]) => key.startsWith("platforms."));
		if (
			platforms.length === 0 ||
			platforms.some(([, info]) => !table(info) || typeof info.url !== "string" || !info.url)
		)
			throw new Error(`mise.lock has missing download URLs for ${name}@${version}`);
	}
	const stale = Object.keys(entries).filter((name) => !tools.has(name));
	if (stale.length > 0) throw new Error(`mise.lock has stale tools: ${stale.join(", ")}`);
}

function readFile(path: string): string | undefined {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat === undefined) return undefined;
	if (!stat.isFile()) throw new Error(`expected a regular file at ${path}`);
	return readFileSync(path, "utf8");
}

function lockedPlatforms(config: string, override: string | undefined): string {
	const settings = parse(config).settings;
	const configured = table(settings) ? settings.lockfile_platforms : undefined;
	const platforms =
		override === undefined ? (configured ?? DEFAULT_PLATFORMS) : override.split(",").map((s) => s.trim());
	if (
		!Array.isArray(platforms) ||
		!platforms.length ||
		platforms.some((p) => typeof p !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(p))
	)
		throw new Error("expected a nonempty list of mise platforms such as linux-x64,macos-arm64");
	return platforms.join(",");
}

type Options = { check?: boolean; lock: boolean; platform?: string; shell: string };

/** Sync the repository's mise files from its flake, or verify them without reaching the network. */
export function mise(root: string, options: Options, env: NodeJS.ProcessEnv): void {
	const top = git(root, ["rev-parse", "--show-toplevel"]);
	const { shell, check, lock } = options;
	if (!/^[A-Za-z0-9_-]+$/.test(shell)) throw new Error("expected a dev shell name, such as default");
	if (!lstatSync(join(top, "flake.nix"), { throwIfNoEntry: false })?.isFile())
		throw new Error(`no flake.nix at repository root ${top}`);
	const target = `devShells.${nixSystem()}.${shell}`;
	const nix = requireProgram("nix", env);
	// Nix's --offline prefers cached inputs but still attempts a download on a miss.
	const offline = [
		"--offline",
		"--option",
		"substitute",
		"false",
		"--option",
		"max-jobs",
		"0",
		"--option",
		"builders",
		"",
	];
	const proxy = "http://127.0.0.1:0";
	const result = spawnSync(
		nix,
		["eval", "--no-update-lock-file", ...(check ? offline : []), "--json", `.#${target}`, "--apply", SHELL_INPUTS],
		{
			cwd: top,
			env: check
				? {
						...env,
						http_proxy: proxy,
						https_proxy: proxy,
						all_proxy: proxy,
						no_proxy: "",
						NO_PROXY: "",
						GIT_ALLOW_PROTOCOL: "file",
					}
				: env,
			stdio: ["ignore", "pipe", "pipe"],
			encoding: "utf8",
		},
	);
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(`nix eval ${target} failed${check ? " with cached inputs" : ""}: ${result.stderr.trim()}`);
	const tools = mappedTools(JSON.parse(result.stdout));

	if (check) {
		try {
			const config = readFile(join(top, "mise.toml"));
			if (config === undefined) throw new Error("mise.toml is missing");
			if (!isDeepStrictEqual(parse(config).tools, requests(tools)))
				throw new Error(`mise.toml [tools] differs from ${target} in flake.nix`);
			if (lock) {
				const text = readFile(join(top, "mise.lock"));
				if (text === undefined) throw new Error("mise.lock is missing");
				checkLock(text, tools);
			}
		} catch (error) {
			let checkout = false;
			try {
				checkout =
					JSON.parse(readFileSync(join(top, "package.json"), "utf8")).repository === "github:kixel-ai/quest";
			} catch {
				// Only Quest's own package manifest changes the regeneration command.
			}
			const command = `${checkout ? "bun run --silent " : ""}quest mise${shell === "default" ? "" : ` --shell ${shell}`}${lock ? "" : " --no-lock"}`;
			throw new Error(`${(error as Error).message}\nRegenerate from the repository root with \`${command}\`.`);
		}
		return;
	}

	const marker = resolve(top, git(top, ["rev-parse", "--git-path", "quest-mise.lock"]));
	writeFileSync(marker, `${process.pid}\n`, { flag: "wx" });
	try {
		sync(top, tools, options, env);
	} finally {
		rmSync(marker);
	}
}

function sync(top: string, tools: ReadonlyMap<string, Tool>, options: Options, env: NodeJS.ProcessEnv): void {
	const configPath = join(top, "mise.toml");
	const lockPath = join(top, "mise.lock");
	const config = readFile(configPath);
	const next = withTools(config, tools);
	if (!options.lock) {
		if (next !== config) writeFileSync(configPath, next);
		return;
	}

	const program = requireProgram("mise", env);
	const platforms = lockedPlatforms(next, options.platform);
	const previousLock = readFile(lockPath);
	try {
		if (next !== config) writeFileSync(configPath, next);
		const result = spawnSync(program, ["-y", "-C", top, "lock", "--platform", platforms], {
			cwd: top,
			env,
			stdio: ["ignore", "inherit", "inherit"],
		});
		if (result.error) throw result.error;
		if (result.status !== 0) throw new Error(`mise lock failed (${result.signal ?? result.status})`);
		// mise leaves the old lock untouched when there are no tools to lock.
		if (tools.size === 0 && readFile(lockPath) === previousLock) writeFileSync(lockPath, "# No tools to lock.\n");
		const text = readFile(lockPath);
		if (text === undefined) throw new Error("mise lock did not create mise.lock");
		checkLock(text, tools);
	} catch (error) {
		for (const [path, previous] of [
			[configPath, config],
			[lockPath, previousLock],
		] as const) {
			if (readFile(path) === previous) continue;
			if (previous === undefined) rmSync(path, { force: true });
			else writeFileSync(path, previous);
		}
		throw error;
	}
}
