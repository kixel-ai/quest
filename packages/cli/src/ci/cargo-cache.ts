import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ManifestTask } from "@kixel-ai/quest-core/manifest-types";
import { matches } from "@kixel-ai/quest-core/paths";
import { parseToml } from "@kixel-ai/quest-core/toml";
import type { TreeFile } from "./task-tree";

/** The configuration files Cargo reads at the repository root. */
const CONFIG_NAMES = ["config", "config.toml"] as const;

type CargoConfig = [provenance: string, text: string];
export type CargoConfigs = CargoConfig[] | { uncached: string };

const OVERRIDDEN_LOCK = { uncached: "it uses a Cargo lockfile override" };
const CARGO_PATH_KEYS = new Set([
	"build-dir",
	"cainfo",
	"dep-info-basedir",
	"directory",
	"local-registry",
	"path",
	"proxy-cainfo",
	"root",
	"rustc-link-search",
	"target-dir",
]);

/** Linker switches that take no operand, so they cannot name a file. */
const OPERAND_FREE_LINKER_SWITCHES = new Set([
	"as-needed",
	"build-id",
	"export-dynamic",
	"gc-sections",
	"no-as-needed",
	"no-gc-sections",
	"no-undefined",
	"nostartfiles",
	"strip-all",
	"strip-debug",
]);

const NON_PORTABLE_ENV = {
	uncached: "its Cargo environment names non-portable compiler flags or a checkout-local path",
};

function missing(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

function readConfig(file: string, label: string, repository = false): CargoConfig | null | { uncached: string } {
	try {
		if (repository) {
			const stat = lstatSync(file);
			if (!stat.isFile() || stat.isSymbolicLink())
				return { uncached: `it cannot fingerprint the Cargo configuration at ${label}` };
		}
		return [label, readFileSync(file, "utf8")];
	} catch (error) {
		if (missing(error)) return null;
		return { uncached: `it cannot fingerprint the Cargo configuration at ${label}` };
	}
}

/** Cargo configuration text in precedence order. Includes are intentionally not followed. */
function discoverCargoConfigs(top: string, home: string | null): CargoConfigs {
	const dirs: [string, string][] = [];
	for (let dir = top, depth = 0; ; dir = dirname(dir), depth++) {
		dirs.push([depth === 0 ? "repo" : `parent:${depth}`, join(dir, ".cargo")]);
		if (dirname(dir) === dir) break;
	}
	if (home !== null) dirs.push(["home", home]);
	const canonicalHome =
		home === null
			? null
			: (() => {
					try {
						return realpathSync(home);
					} catch {
						return null;
					}
				})();
	const found: CargoConfig[] = [];
	const ancestorHomes = new Set<string>();
	for (const [origin, dir] of dirs) {
		let provenance = origin;
		let canonicalDir: string | null = null;
		try {
			canonicalDir = realpathSync(dir);
		} catch (error) {
			if (!missing(error)) return { uncached: `it cannot fingerprint the Cargo configuration at ${origin}` };
		}
		if (origin === "home" && canonicalDir !== null && ancestorHomes.has(canonicalDir)) continue;
		if (origin !== "home") {
			if (canonicalHome !== null && canonicalDir === canonicalHome) provenance = "home";
			if (canonicalDir !== null) ancestorHomes.add(canonicalDir);
		}
		for (const name of CONFIG_NAMES) {
			const result = readConfig(join(dir, name), `${provenance}:${name}`, origin === "repo");
			if (result === null) continue;
			if ("uncached" in result) return result;
			found.push(result);
		}
	}
	return found;
}

/** The Cargo configuration of the checkout and its ancestors, then Cargo's home. */
export function cargoConfigs(top: string, env: NodeJS.ProcessEnv, memo?: Map<string, CargoConfigs>): CargoConfigs {
	if (env.CARGO_RESOLVER_LOCKFILE_PATH !== undefined) return OVERRIDDEN_LOCK;
	const user = process.platform === "win32" ? env.USERPROFILE : env.HOME;
	const home = env.CARGO_HOME ? resolve(top, env.CARGO_HOME) : user ? resolve(top, user, ".cargo") : null;
	const key = home ?? "";
	let found = memo?.get(key);
	if (found === undefined) {
		found = discoverCargoConfigs(top, home);
		memo?.set(key, found);
	}
	return found;
}

/** Root Cargo config paths used for change selection. Includes force conservative whole-workspace selection. */
export function cargoIncludePaths(top: string): string[] | null {
	try {
		const directory = lstatSync(join(top, ".cargo"));
		if (!directory.isDirectory() || directory.isSymbolicLink()) return null;
	} catch (error) {
		if (!missing(error)) return null;
		return CONFIG_NAMES.map((name) => `.cargo/${name}`);
	}
	for (const name of CONFIG_NAMES) {
		const path = join(top, ".cargo", name);
		try {
			const stat = lstatSync(path);
			if (!stat.isFile() || stat.isSymbolicLink()) return null;
			const settings = parseToml(readFileSync(path, "utf8")) as Record<string, unknown>;
			if ("include" in settings) return null;
		} catch (error) {
			if (!missing(error)) return null;
		}
	}
	return CONFIG_NAMES.map((name) => `.cargo/${name}`);
}

function insideCheckout(top: string, value: string): boolean {
	const path = resolve(top, value);
	const rel = relative(top, path);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function pathIsLocal(top: string, value: string): boolean {
	return !isAbsolute(value) || insideCheckout(top, value);
}

function executableHasLocalPath(top: string, value: string): boolean {
	if (/\s/.test(value)) return true;
	return /[\\/]/.test(value) && pathIsLocal(top, value);
}

function targetHasLocalPath(top: string, value: string): boolean {
	return value.endsWith(".json") && pathIsLocal(top, value);
}

/** Whether `-C` option `option` is known to take no file path and depend on no host CPU feature. */
function portableCodegenOption(option: string): boolean {
	const linkArg = /^link-arg=(.*)$/.exec(option)?.[1];
	if (linkArg !== undefined) {
		// `-l:name` names a file and `-fuse-ld=/path` names a path, so only bare names pass.
		if (/^-l[\w+.-]+$/.test(linkArg)) return true;
		if (/^-fuse-ld=(?:bfd|gold|lld|mold)$/.test(linkArg)) return true;
		const linker = /^-Wl,--([\w-]+)$/.exec(linkArg)?.[1];
		return linker !== undefined && OPERAND_FREE_LINKER_SWITCHES.has(linker);
	}
	return /^(?:opt-level=(?:0|1|2|3|s|z)|debuginfo=(?:0|1|2|none|limited|full|line-directives-only|line-tables-only)|split-debuginfo=(?:off|packed|unpacked)|relocation-model=(?:static|pic|pie|dynamic-no-pic|ropi|rwpi|ropi-rwpi|default)|symbol-mangling-version=(?:legacy|v0)|(?:debug-assertions|overflow-checks|force-frame-pointers)(?:=(?:y|n|yes|no|on|off|true|false))?|panic=(?:unwind|abort)|lto(?:=(?:y|n|yes|no|on|off|true|false|thin|fat))?|codegen-units=[1-9]\d*|strip=(?:none|debuginfo|symbols)|instrument-coverage(?:=(?:y|n|yes|no|on|off|true|false|all|except-unused-generics|except-unused-functions))?|target-cpu=(?!native$)[\w-]+|target-feature=[+-][\w-]+(?:,[+-][\w-]+)*)$/.test(
		option,
	);
}

/**
 * Only an explicit allowlist of compiler flags is known never to read files or depend on the host CPU. Everything else
 * (including bare relative arguments like `-L libs` or `--sysroot sysroot`) fails closed.
 */
function portableCompilerFlags(value: unknown, encoded = false): boolean {
	const args =
		typeof value === "string"
			? encoded
				? value === ""
					? []
					: value.split("\x1f")
				: value.trim() === ""
					? []
					: value.trim().split(/\s+/)
			: value;
	if (!Array.isArray(args)) return false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (typeof arg !== "string" || arg === "") return false;
		const codegen = /^-C(.*)$/.exec(arg)?.[1];
		if (codegen !== undefined) {
			const option = codegen === "" ? args[++index] : codegen;
			if (typeof option !== "string" || !portableCodegenOption(option)) return false;
			continue;
		}
		const cfg = /^--(?:check-)?cfg(?:=(.*))?$/.exec(arg);
		if (cfg !== null) {
			if (cfg[1] === undefined) {
				const operand = args[++index];
				if (typeof operand !== "string" || operand === "" || /^[-@]/.test(operand)) return false;
			}
			continue;
		}
		const cap = /^--cap-lints(?:=(.*))?$/.exec(arg);
		if (cap !== null) {
			const level = cap[1] ?? args[++index];
			if (typeof level !== "string" || !/^(?:allow|warn|deny|forbid)$/.test(level)) return false;
			continue;
		}
		const lint = /^(?:-[ADFW]|--(?:allow|deny|forbid|warn)(?=$|=))=?(.+)?$/.exec(arg);
		if (lint === null) return false;
		if (arg.startsWith("--") && arg.includes("=")) {
			if (lint[1] === undefined || !/^[A-Za-z0-9_:-]+$/.test(lint[1])) return false;
		} else if (lint[1] !== undefined) {
			if (!/^[A-Za-z0-9_:-]+$/.test(lint[1])) return false;
		} else {
			const operand = args[++index];
			if (typeof operand !== "string" || !/^[A-Za-z0-9_:-]+$/.test(operand) || operand.startsWith("-")) return false;
		}
	}
	return true;
}

function nonEmptyValue(value: unknown): boolean {
	if (typeof value === "string") return value.trim().length > 0;
	if (Array.isArray(value)) return value.length > 0;
	return value !== undefined && value !== null;
}

function configHasLocalPath(value: unknown, key = "", top = ""): boolean {
	if (key === "rustflags" || key === "rustdocflags") return !portableCompilerFlags(value);
	if (key === "rustc-flags" || key === "rustc-cdylib-link-arg") return nonEmptyValue(value);
	if (key === "include") return value !== undefined;
	if (key === "patch" || key === "paths") return value !== undefined;
	if (typeof value === "string") {
		if (["linker", "runner", "rustc", "rustdoc"].includes(key) || key.endsWith("-wrapper"))
			return executableHasLocalPath(top, value);
		if (key === "target") return targetHasLocalPath(top, value);
		if (CARGO_PATH_KEYS.has(key) || key.endsWith("-path") || key.endsWith("_path")) return pathIsLocal(top, value);
		return false;
	}
	if (Array.isArray(value)) {
		if (["linker", "runner", "rustc", "rustdoc"].includes(key) || key.endsWith("-wrapper"))
			return value.length > 1 || value.some((item) => configHasLocalPath(item, key, top));
		return value.some((item) => configHasLocalPath(item, key, top));
	}
	if (value !== null && typeof value === "object")
		return Object.entries(value).some(
			([name, item]) => (name === "relative" && item === true) || configHasLocalPath(item, name, top),
		);
	return false;
}

/** Fail closed when Cargo environment variables carry non-portable flags or checkout-local paths. */
export function cargoEnvInputs(top: string, env: NodeJS.ProcessEnv): { uncached: string } | null {
	for (const [rawName, value] of Object.entries(env)) {
		if (value === undefined) continue;
		const name = rawName.toUpperCase();
		if (name === "CARGO_HOME" || name === "CARGO_TARGET_DIR" || name === "CARGO_BUILD_TARGET_DIR") continue;
		if (name === "CARGO_RESOLVER_LOCKFILE_PATH") return OVERRIDDEN_LOCK;
		if (name === "CARGO_ENCODED_RUSTFLAGS" || name === "CARGO_ENCODED_RUSTDOCFLAGS") {
			if (!portableCompilerFlags(value, true)) return NON_PORTABLE_ENV;
			continue;
		}
		if (
			name === "RUSTFLAGS" ||
			name === "RUSTDOCFLAGS" ||
			name === "CARGO_BUILD_RUSTFLAGS" ||
			name === "CARGO_BUILD_RUSTDOCFLAGS" ||
			/^CARGO_(?:TARGET|PROFILE)_.+_RUST(?:DOC)?FLAGS$/.test(name)
		) {
			if (!portableCompilerFlags(value)) return NON_PORTABLE_ENV;
			continue;
		}
		if (/^CARGO_TARGET_.+_(?:RUSTC_FLAGS|RUSTC_CDYLIB_LINK_ARG)$/.test(name)) {
			if (value.trim().length > 0) return NON_PORTABLE_ENV;
			continue;
		}
		if (
			name === "RUSTC" ||
			name === "RUSTDOC" ||
			name === "RUSTC_WRAPPER" ||
			name === "RUSTC_WORKSPACE_WRAPPER" ||
			name === "CARGO_BUILD_RUSTC" ||
			name === "CARGO_BUILD_RUSTDOC" ||
			name === "CARGO_BUILD_RUSTC_WRAPPER" ||
			name === "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER" ||
			/^CARGO_TARGET_.+_(?:LINKER|RUNNER)$/.test(name)
		) {
			if (executableHasLocalPath(top, value)) return NON_PORTABLE_ENV;
			continue;
		}
		if (name === "CARGO_BUILD_TARGET") {
			if (targetHasLocalPath(top, value)) return NON_PORTABLE_ENV;
			continue;
		}
		if (name === "CARGO_PATHS" || name === "CARGO_INCLUDE" || /^CARGO_(?:PATCH|INCLUDE)_/.test(name)) {
			if (value.trim().length > 0) return NON_PORTABLE_ENV;
			continue;
		}
		if (
			name === "CARGO_BUILD_BUILD_DIR" ||
			name === "CARGO_BUILD_DEP_INFO_BASEDIR" ||
			name === "CARGO_HTTP_CAINFO" ||
			name === "CARGO_HTTP_PROXY_CAINFO" ||
			/^CARGO_TARGET_.+_RUSTC_LINK_SEARCH$/.test(name) ||
			/^CARGO_.+_(?:PATH|DIRECTORY|LOCAL_REGISTRY|ROOT)$/.test(name)
		) {
			if (value !== "" && pathIsLocal(top, value)) return NON_PORTABLE_ENV;
		}
	}
	return null;
}

/** Cargo config paths are deliberately not guessed. Any checkout-local path or include disables caching. */
export function cargoConfigInputs(
	top: string,
	configs: Exclude<CargoConfigs, { uncached: string }>,
): string[][] | { uncached: string } {
	for (const [, text] of configs) {
		let settings: unknown;
		try {
			settings = parseToml(text);
		} catch {
			return { uncached: "it cannot parse the Cargo configuration" };
		}
		const resolver =
			settings !== null && typeof settings === "object" ? (settings as Record<string, unknown>).resolver : null;
		if (resolver !== null && typeof resolver === "object" && "lockfile-path" in resolver) return OVERRIDDEN_LOCK;
		if (configHasLocalPath(settings, "", top))
			return { uncached: "its Cargo configuration names an include or checkout-local path" };
	}
	return [];
}

const CARGO_PATTERN = /(?:^|\/)(?:Cargo\.(?:toml|lock)|\.cargo(?:\/.*)?)$/;
/** What makes a repository a Cargo one: a nested manifest may be only a fixture, but a lockfile marks a real workspace. */
export const CARGO_REPO_PATTERN = /^(?:Cargo\.toml|\.cargo\/config(?:\.toml)?)$|(?:^|\/)Cargo\.lock$/;
const RUST_PATTERN = /\.rs$|(?:^|\/)rust-toolchain(?:\.toml)?$/;

/**
 * A wrapper may run Cargo without naming it. Count Rust inputs as evidence only in a Cargo repository, since standalone
 * rustc and rustfmt never read Cargo's configuration.
 */
export function usesCargo(task: ManifestTask, files: Iterable<TreeFile>, hasCargoRepo: boolean): boolean {
	if (task.workspace === "cargo" || task.caches.includes("mbx") || /\b(?:cargo|mbx)\b/.test(task.run)) return true;
	if ([...Object.keys(task.environment), ...task.pass].some((name) => /^(?:CARGO_|RUST(?:DOC)?FLAGS$)/i.test(name)))
		return true;
	const coarseJs = task.workspace === "js" && task.unitScope !== "package";
	const patterns = [...(task.paths ?? []), ...task.inputs, ...Object.values(task.unitInputs).flat()];
	const suggestsCargo = (path: string) =>
		(CARGO_PATTERN.test(path) &&
			(!coarseJs || task.paths === null || patterns.some((pattern) => matches(pattern, path)))) ||
		(!coarseJs && hasCargoRepo && RUST_PATTERN.test(path));
	if (patterns.some(suggestsCargo)) return true;
	// A whole tree may hold a Rust fixture no task builds, but a lockfile marks a workspace something does.
	const read =
		task.paths === null && task.workspace === null ? (path: string) => CARGO_REPO_PATTERN.test(path) : suggestsCargo;
	for (const { path } of files) if (read(path)) return true;
	return false;
}
