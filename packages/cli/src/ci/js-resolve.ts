// Where a module specifier leads, as Bun and TypeScript resolve one: through the nearest enclosing `tsconfig.json`, its
// `extends` and `paths`, and the nearest `package.json`'s `imports`.

import { posix } from "node:path";

/** What resolving a specifier, or a directory's configuration, reads. */
interface Reads {
	/** Each path it reads, or would once it exists, since a file added there changes what it resolves to. */
	paths: string[];
	/** Each package it names, which a workspace member or `bun.lock` holds. */
	packages: string[];
}

export interface JsResolver {
	/** What the configuration that sources in `dir` resolve through reads. */
	config(dir: string): Reads;
	/** Each place `specifier`, in the source at `file`, may lead. */
	resolve(file: string, specifier: string): Reads;
	/**
	 * What a specifier starting with `prefix` and ending in a part known only at run time may read: the files deciding
	 * where it leads and the packages it may name, and each directory it may load any source of.
	 */
	open(file: string, prefix: string): Reads & { directories: string[] };
}

/** Path aliases by their pattern, each with its targets in order. */
type Aliases = Record<string, string[]>;

/** A `tsconfig.json`'s settings that decide where a specifier leads, each with the directory it is relative to. */
interface Settings {
	baseUrl?: { dir: string; path: string };
	paths?: { dir: string; aliases: Aliases };
}

const CONFIG_DIR = "$" + "{configDir}";

const isTable = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/** The package a bare specifier names: `@s/a` in `@s/a/b`. Null for a built-in module or a URL. */
function packageName(specifier: string): string | null {
	const name = /^(?:@[^/]+\/)?[^/]+/.exec(specifier)?.[0];
	return name === undefined || /[:#]|^\.|^@[^/]*$/.test(name) ? null : name;
}

/** The targets the pattern in `aliases` matching `specifier` best gives it: the exact one, else the longest prefix. */
function aliased(aliases: Record<string, unknown>, specifier: string): { targets: unknown; rest: string } | null {
	if (Object.hasOwn(aliases, specifier)) return { targets: aliases[specifier], rest: "" };
	let best: { pattern: string; prefix: string; rest: string } | null = null;
	for (const pattern of Object.keys(aliases)) {
		const star = pattern.indexOf("*");
		if (star < 0) continue;
		const prefix = pattern.slice(0, star);
		const suffix = pattern.slice(star + 1);
		if (specifier.length < prefix.length + suffix.length) continue;
		if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
		if (best === null || prefix.length > best.prefix.length)
			best = { pattern, prefix, rest: specifier.slice(prefix.length, specifier.length - suffix.length) };
	}
	return best === null ? null : { targets: aliases[best.pattern], rest: best.rest };
}

/** The directory holding every path that starts with `known`, whose last `..` may be a whole segment of one. */
function holding(known: string): string {
	return /(?:^|\/)\.\.$/.test(known) ? known : posix.dirname(`${known}x`);
}

/** The directory holding every path the targets in `aliases` give a specifier starting with `prefix`. */
function aliasedDirectories(aliases: Record<string, unknown>, prefix: string): string[] {
	return Object.entries(aliases).flatMap(([pattern, targets]) => {
		const head = pattern.split("*", 1)[0]!;
		if (!head.startsWith(prefix) && (head === pattern || !prefix.startsWith(head))) return [];
		const rest = prefix.slice(head.length);
		return strings(targets).map((target) => {
			const star = target.indexOf("*");
			return holding(star < 0 ? target : target.slice(0, star) + rest);
		});
	});
}

/** Every string in `value`, such as an `imports` target's under each condition. */
function strings(value: unknown): string[] {
	if (typeof value === "string") return [value];
	return value !== null && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
}

/**
 * A resolver of the specifiers in a checkout, whose `read` gives the text of a file, or null without one, and whose
 * `member` gives the directory of the workspace package of a name.
 */
export function jsResolver(
	read: (path: string) => string | null,
	member: (name: string) => string | undefined,
): JsResolver {
	/** What `base`, another configuration a file in `dir` extends, may name. */
	const extended = (dir: string, base: string): Reads => {
		const files = (path: string) => (path.endsWith(".json") ? [path] : [path, `${path}.json`]);
		if (/^\.{1,2}(?:\/|$)/.test(base)) return { paths: files(posix.join(dir, base)), packages: [] };
		const name = packageName(base);
		if (name === null) return { paths: [], packages: [] };
		const home = member(name);
		// An installed package's configuration, whose bytes bun.lock pins, sets no path of this repository.
		if (home === undefined) return { paths: [], packages: [name] };
		const rest = base.slice(name.length + 1);
		return { paths: files(posix.join(home, rest === "" ? "tsconfig.json" : rest)), packages: [name] };
	};
	const load = (path: string, reads: Reads, seen: ReadonlySet<string>): Settings => {
		const text = seen.has(path) ? null : read(path);
		if (text === null) return {};
		let config: unknown;
		try {
			config = Bun.JSONC.parse(text);
		} catch {
			// No tool reads settings from a malformed file, and its bytes are keyed, so mending it changes the digest.
			return {};
		}
		if (!isTable(config)) return {};
		const dir = posix.dirname(path);
		const settings: Settings = {};
		for (const base of [config.extends].flat()) {
			if (typeof base !== "string") continue;
			const found = extended(dir, base);
			reads.paths.push(...found.paths);
			reads.packages.push(...found.packages);
			const target = found.paths.find((each) => read(each) !== null);
			if (target !== undefined) Object.assign(settings, load(target, reads, new Set([...seen, path])));
		}
		const options = isTable(config.compilerOptions) ? config.compilerOptions : {};
		if (typeof options.baseUrl === "string") settings.baseUrl = { dir, path: options.baseUrl };
		if (isTable(options.paths))
			settings.paths = {
				dir,
				aliases: Object.fromEntries(
					Object.entries(options.paths).map(([pattern, targets]) => [pattern, strings(targets)]),
				),
			};
		return settings;
	};

	interface Config extends Reads {
		baseUrl: string | null;
		aliases: Aliases;
	}
	const configs = new Map<string, Config>();
	const configOf = (dir: string): Config => {
		const known = configs.get(dir);
		if (known !== undefined) return known;
		const own = ["tsconfig.json", "jsconfig.json"].map((name) => posix.join(dir, name));
		const path = own.find((each) => read(each) !== null);
		let config: Config;
		if (path !== undefined) {
			const reads: Reads = { paths: own.slice(0, own.indexOf(path) + 1), packages: [] };
			const { baseUrl, paths } = load(path, reads, new Set());
			const at = (from: string, to: string) =>
				posix.normalize(
					to.startsWith(CONFIG_DIR) ? posix.join(dir, to.slice(CONFIG_DIR.length)) : posix.join(from, to),
				);
			const base = baseUrl === undefined ? null : at(baseUrl.dir, baseUrl.path);
			config = {
				...reads,
				baseUrl: base,
				aliases: Object.fromEntries(
					Object.entries(paths?.aliases ?? {}).map(([pattern, targets]) => [
						pattern,
						targets.map((target) => at(base ?? paths!.dir, target)),
					]),
				),
			};
		} else if (dir === ".") config = { paths: own, packages: [], baseUrl: null, aliases: {} };
		else {
			const above = configOf(posix.dirname(dir));
			config = { ...above, paths: [...own, ...above.paths] };
		}
		configs.set(dir, config);
		return config;
	};

	/** The nearest `package.json` above `dir`, its import map, and each place a nearer one would be. */
	const importMap = (dir: string): { paths: string[]; at: string; imports: Record<string, unknown> } => {
		const paths: string[] = [];
		for (let at = dir; ; at = posix.dirname(at)) {
			const path = posix.join(at, "package.json");
			paths.push(path);
			const text = read(path);
			if (text === null && at !== ".") continue;
			let imports: unknown;
			try {
				({ imports } = JSON.parse(text ?? "{}"));
			} catch {
				// A fixture's malformed manifest maps nothing.
			}
			return { paths, at, imports: isTable(imports) ? imports : {} };
		}
	};
	const resolve = (file: string, specifier: string): Reads => {
		const dir = posix.dirname(file);
		if (/^\.{1,2}(?:\/|$)/.test(specifier))
			return { paths: [posix.join(dir, specifier.replace(/[?#].*$/, ""))], packages: [] };
		const { aliases, baseUrl } = configOf(dir);
		const paths: string[] = [];
		const packages: string[] = [];
		const alias = aliased(aliases, specifier);
		if (alias !== null) paths.push(...strings(alias.targets).map((target) => target.replace("*", () => alias.rest)));
		if (specifier.startsWith("#")) {
			const map = importMap(dir);
			paths.push(...map.paths);
			const found = aliased(map.imports, specifier);
			for (const target of found === null ? [] : strings(found.targets)) {
				const to = target.replaceAll("*", () => found!.rest);
				const name = packageName(to);
				if (to.startsWith("./")) paths.push(posix.join(map.at, to));
				else if (name !== null) packages.push(name);
			}
			return { paths, packages };
		}
		// A base URL's file needs no name npm would take.
		if (baseUrl !== null) paths.push(posix.join(baseUrl, specifier));
		const name = packageName(specifier);
		if (name !== null) packages.push(name);
		return { paths, packages };
	};
	const open = (file: string, prefix: string): Reads & { directories: string[] } => {
		const dir = posix.dirname(file);
		const { aliases, baseUrl } = configOf(dir);
		const directories = aliasedDirectories(aliases, prefix);
		if (prefix.startsWith("#")) {
			const map = importMap(dir);
			const targets = aliasedDirectories(map.imports, prefix);
			const named = targets.flatMap((target) => (target.startsWith(".") ? [] : (packageName(target) ?? [])));
			directories.push(
				...targets.filter((target) => target.startsWith(".")).map((target) => posix.join(map.at, target)),
			);
			return { paths: map.paths, packages: named, directories };
		}
		if (baseUrl !== null) directories.push(posix.join(baseUrl, holding(prefix)));
		const name = prefix.includes("/") ? packageName(prefix) : null;
		return { paths: [], packages: name === null ? [] : [name], directories };
	};
	return { config: configOf, resolve, open };
}
