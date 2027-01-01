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
	"dep-info-basedir",
	"directory",
	"linker",
	"local-registry",
	"lockfile-path",
	"proxy-cainfo",
	"runner",
	"root",
	"rustc",
	"rustc-cdylib-link-arg",
	"rustc-flags",
	"rustc-link-search",
	"rustc-wrapper",
	"rustc-workspace-wrapper",
	"rustdoc",
	"cainfo",
	"target",
	"target-dir",
	"path",
	"paths",
]);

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

function pathLikeFlag(value: unknown): boolean {
	if (typeof value === "string") return /[\\/.@]/.test(value);
	if (Array.isArray(value)) return value.some(pathLikeFlag);
	return false;
}

function configHasLocalPath(value: unknown, key = "", top = ""): boolean {
	if (key === "rustflags" || key === "rustdocflags" || key === "rustc-flags" || key === "rustc-cdylib-link-arg")
		return pathLikeFlag(value);
	if (key === "include") return value !== undefined;
	if (key === "[patch]" || key === "[paths]" || key === "patch" || key === "paths") return value !== undefined;
	if (typeof value === "string") {
		if (["linker", "runner", "rustc", "rustdoc"].includes(key) || key.endsWith("-wrapper")) {
			if (/\s/.test(value)) return true;
			return /[\\/]/.test(value) && (!isAbsolute(value) || insideCheckout(top, value));
		}
		if (key === "target") return value.endsWith(".json") && (!isAbsolute(value) || insideCheckout(top, value));
		if (CARGO_PATH_KEYS.has(key) || key.endsWith("-path") || key.endsWith("_path"))
			return !isAbsolute(value) || insideCheckout(top, value);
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
	if ([...Object.keys(task.environment), ...task.pass].some((name) => /^CARGO_/i.test(name))) return true;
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
