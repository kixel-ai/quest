// `workspace = "js"`'s units: the packages the root `package.json` lists in `workspaces`, each with the directories,
// cross-tree files, and `bun.lock` packages its tests read.
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import type { ManifestTask } from "@kixel-ai/quest-core/manifest";
import { matches } from "@kixel-ai/quest-core/paths";
import { isNpmPackageName } from "@kixel-ai/quest-protocol/unit-name";
import { jsResolver } from "./js-resolve";
import { type JsSource, jsSource } from "./js-source";
import { isTestEntry, type WorkspaceMember } from "./task-cache";
import type { TreeFile } from "./task-tree";

/** A path a source builds from its own location that may lead anywhere under a directory holding its package. */
interface ComputedPath {
	file: string;
	line: number;
	/** That directory, from the repository root, or `""` for the root. */
	under: string;
	/** The workspace package holding the source, if one does. */
	owner: { name: string; dir: string } | null;
}

/** One package of a JS workspace and everything its tests read. */
export interface JsPackage extends WorkspaceMember {
	/** Its own directory, from the repository root. */
	dir: string;
	/** The paths that may read what no inference names, so the task must declare it. */
	computed: ComputedPath[];
}

/** A JS workspace's packages, and every directory a file belongs to the package of: each one's own and its `bench/`. */
export interface JsWorkspace {
	packages: JsPackage[];
	dirs: string[];
	/** The packages as a task's tests read them, following each source its `inputs` and `unit_inputs` name too. */
	forTask(task: Pick<ManifestTask, "inputs" | "unitInputs" | "exclude">): JsPackage[];
}

const DEPENDENCIES = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
/** The dependencies a package's dependents load too: all but its dev-dependencies. */
const RUNTIME = ["dependencies", "peerDependencies", "optionalDependencies"] as const;
const SOURCES = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
/** The TypeScript sources a JavaScript specifier's extension may name. */
const TYPED: Record<string, string[]> = {
	".js": [".ts", ".tsx"],
	".jsx": [".tsx"],
	".mjs": [".mts"],
	".cjs": [".cts"],
};
type Manifest = Partial<Record<(typeof DEPENDENCIES)[number], Record<string, string>>> & {
	name?: unknown;
	workspaces?: unknown;
};

/** The whitespace JSON allows between tokens. */
const JSON_SPACE = new Set([" ", "\t", "\n", "\r"]);

/** `bun.lock`'s text as JSON: Bun writes trailing commas, which JSON refuses, and no comments. */
export function parseBunLock(text: string): unknown {
	// One pass, copying the text between the trailing commas it drops.
	const kept: string[] = [];
	let from = 0;
	let inString = false;
	for (let at = 0; at < text.length; at++) {
		const c = text[at];
		if (inString) {
			if (c === "\\") at++;
			else if (c === '"') inString = false;
		} else if (c === '"') inString = true;
		else if (c === ",") {
			let next = at + 1;
			while (next < text.length && JSON_SPACE.has(text[next]!)) next++;
			if (text[next] === "}" || text[next] === "]") {
				kept.push(text.slice(from, at));
				from = at + 1;
			}
		}
	}
	kept.push(text.slice(from));
	return JSON.parse(kept.join(""));
}

interface Lock {
	workspaces: Record<string, Partial<Record<(typeof DEPENDENCIES)[number], Record<string, string>>>>;
	/** The patch file of each package Bun patches as it installs it. */
	patchedDependencies?: Record<string, string>;
	/** Each installed package by its key, the names of the packages it is nested under then its own, `/`-joined. */
	packages: Record<string, [string, ...unknown[]]>;
}

/** A lock key's package names: `a/@s/b/c` is `a`, `@s/b`, and `c`. */
function keyNames(key: string): string[] {
	const names: string[] = [];
	const parts = key.split("/");
	for (let at = 0; at < parts.length; at++)
		names.push(parts[at]!.startsWith("@") ? `${parts[at]}/${parts[++at]}` : parts[at]!);
	return names;
}

/**
 * The directories `pattern`, a `workspaces` entry, names, from those holding a listed `package.json`, each with whether
 * a glob matched it.
 */
function expand(pattern: string, manifests: readonly string[]): { dir: string; glob: boolean }[] {
	const entry = posix.normalize(pattern.replace(/^\.\//, "")).replace(/\/$/, "");
	if (entry === "." || entry === "" || entry.startsWith("../") || entry === ".." || posix.isAbsolute(entry))
		throw new Error(`the root package.json's workspace ${JSON.stringify(pattern)} is not a directory inside it`);
	if (/[!{}[\]]/.test(entry))
		throw new Error(
			`the root package.json's workspace ${JSON.stringify(pattern)} uses a pattern workspace = "js" does not read; list directories or use * and ** globs`,
		);
	if (!/[*?]/.test(entry)) {
		if (!manifests.includes(`${entry}/package.json`))
			throw new Error(`the root package.json's workspace ${entry} has no package.json`);
		return [{ dir: entry, glob: false }];
	}
	const source = entry
		.split("/")
		.map((segment) =>
			segment === "**"
				? "(?:[^/]+/)*"
				: `${segment
						.replace(/[.+^${}()|\\]/g, "\\$&")
						.replace(/\*/g, "[^/]*")
						.replace(/\?/g, "[^/]")}/`,
		)
		.join("");
	const regex = new RegExp(`^${source}package\\.json$`);
	return manifests
		.filter((path) => regex.test(path) && !path.split("/").includes("node_modules"))
		.map((path) => ({ dir: posix.dirname(path), glob: true }));
}

/**
 * The packages of the JS workspace at `top`, whose files Git lists as `listed`: those the root `package.json`'s
 * `workspaces` names, each with what a walk of everything its tests load finds: its directory and those of the workspace
 * packages it depends on through any kind of dependency, and what those depend on without their dev-dependencies; the
 * files its sources name or import outside its tree, following each source file among them from there; and each
 * `bun.lock` package those packages resolve to, the root package's included, since Bun hoists them where every package
 * resolves them. A `bun.lock` that disagrees with a manifest is an error, as `bun install --frozen-lockfile` would find
 * it. With `baseLock`, another revision's `bun.lock` text, each package resolves through it instead, with the
 * dependencies it declares for each package.
 */
export function jsWorkspace(top: string, listed: readonly string[], baseLock?: string): JsWorkspace {
	const read = (path: string): string => readFileSync(join(top, path), "utf8");
	const json = (path: string): Manifest => {
		try {
			return JSON.parse(read(path)) as Manifest;
		} catch (error) {
			throw new Error(`cannot read ${path}: ${(error as Error).message}`);
		}
	};
	const root = json("package.json");
	const entries = Array.isArray(root.workspaces)
		? root.workspaces
		: (root.workspaces as { packages?: unknown } | undefined)?.packages;
	if (!Array.isArray(entries) || entries.some((each) => typeof each !== "string"))
		throw new Error('workspace = "js" needs a list of workspaces in the root package.json');
	const files = listed.filter((path) => existsSync(join(top, path)));
	const manifests = files.filter((path) => path === "package.json" || path.endsWith("/package.json"));
	const found = new Map<string, boolean>();
	for (const { dir, glob } of (entries as string[]).flatMap((entry) => expand(entry, manifests)))
		found.set(dir, (found.get(dir) ?? true) && glob);
	const dirs = [...found.keys()].sort();

	if (baseLock === undefined && !files.includes("bun.lock"))
		throw new Error('workspace = "js" reads bun.lock, which the repository lacks');
	let lock: Lock;
	try {
		lock = parseBunLock(baseLock ?? read("bun.lock")) as Lock;
	} catch (error) {
		throw new Error(`cannot read bun.lock: ${(error as Error).message}`);
	}
	if (typeof lock?.workspaces !== "object" || typeof lock.packages !== "object")
		throw new Error("bun.lock has no workspaces and packages; only Bun's text lockfile is read");
	/** A manifest with its dependencies as `bun.lock` declares them, which for a base's lockfile are the base's. */
	const declared = (dir: string, manifest: Manifest): Manifest =>
		baseLock === undefined
			? manifest
			: {
					...manifest,
					...Object.fromEntries(DEPENDENCIES.map((field) => [field, lock.workspaces[dir]?.[field]])),
				};
	Object.assign(root, declared("", root));

	const members = new Map<string, { dir: string; manifest: Manifest }>();
	for (const dir of ["", ...dirs]) {
		const manifest = declared(dir, json(dir === "" ? "package.json" : `${dir}/package.json`));
		// A glob may match an unnamed manifest, such as a fixture's, which Bun leaves out of the workspace too.
		if (dir !== "" && found.get(dir) && typeof manifest.name !== "string") continue;
		// A package new since the base, which its lockfile lacks, declares nothing there.
		const locked = baseLock === undefined ? lock.workspaces[dir] : manifest;
		const where = dir === "" ? "the root package" : `workspace ${dir}`;
		if (locked === undefined) throw new Error(`bun.lock lacks ${where}; run bun install`);
		for (const field of DEPENDENCIES) {
			const sorted = (deps: Record<string, string> | undefined) => JSON.stringify(Object.entries(deps ?? {}).sort());
			if (sorted(manifest[field]) !== sorted(locked[field]))
				throw new Error(`bun.lock's ${field} of ${where} differ from its package.json; run bun install`);
		}
		if (dir === "") continue;
		const name = manifest.name;
		if (typeof name !== "string") throw new Error(`workspace ${dir}'s package.json names no package`);
		if (!isNpmPackageName(name))
			throw new Error(
				`workspace ${dir}'s package ${JSON.stringify(name)} is not a valid npm package name, which takes lowercase letters, digits, and - . _ and one @scope/`,
			);
		const other = members.get(name);
		if (other !== undefined) throw new Error(`workspaces ${other.dir} and ${dir} both name package ${name}`);
		members.set(name, { dir, manifest });
	}

	const byDir = new Map([...members].map(([name, { dir }]) => [dir, name]));
	/** The package whose directory most closely holds `path`. */
	const owner = (path: string): string | undefined => {
		for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) {
			const name = byDir.get(path.slice(0, at));
			if (name !== undefined) return name;
		}
		return undefined;
	};
	/** `path`, which a package in `dir` names, from the repository root. */
	const fromRoot = (dir: string, path: string): string =>
		isAbsolute(path) ? relative(top, path).split(sep).join("/") : posix.join(dir, path).replace(/(?<=.)\/$/, "");
	/** The path a `file:` or `link:` dependency of a package in `dir` names, or null for another kind. */
	const localPath = (dir: string, spec: string): string | null => {
		const path = /^(?:file|link):(.+)$/.exec(spec)?.[1];
		return path === undefined ? null : fromRoot(dir, path);
	};
	/**
	 * The workspace package that the dependency `dep` of a package in `dir`, declared as `spec`, links: by name, or by the
	 * name or path `spec` gives, which installs it under the alias `dep`. Undefined for a lock package.
	 */
	const linked = (dir: string, dep: string, spec: string): string | undefined => {
		const local = localPath(dir, spec);
		if (local !== null) return byDir.get(local);
		if (spec.startsWith("npm:")) return undefined;
		const target = spec.startsWith("workspace:") ? spec.slice("workspace:".length) : "";
		if (/^[./]/.test(target)) return byDir.get(fromRoot(dir, target));
		const name = /^(@?[^@]+)@/.exec(target)?.[1] ?? (members.has(target) ? target : dep);
		return members.has(name) ? name : undefined;
	};
	/**
	 * Each lock entry the dependencies of `from` resolve to, recursively, as its key and `name@version integrity`,
	 * `\0`-joined. The key names the package it is nested under, so two nested resolutions swapping owners still differ.
	 */
	const resolved = new Set<string>();
	/** The directory in the repository that an entry, as `resolved` names it, installs. */
	const installs = new Map<string, string>();
	const resolve = (
		scope: string[],
		deps: Record<string, string>,
		required: boolean,
		owner: string,
		member?: string,
	) => {
		for (const [dep, spec] of Object.entries(deps)) {
			if (member !== undefined ? linked(members.get(member)!.dir, dep, spec) !== undefined : members.has(dep)) continue;
			let key: string | undefined;
			for (let depth = scope.length; depth >= 0 && key === undefined; depth--) {
				const candidate = [...scope.slice(0, depth), dep].join("/");
				if (lock.packages[candidate] !== undefined) key = candidate;
			}
			if (key === undefined) {
				if (required) throw new Error(`bun.lock has no package ${dep}, which ${owner} depends on; run bun install`);
				continue;
			}
			const entry = lock.packages[key]!;
			// An npm entry is `[name@version, registry, info, integrity]`; a git, tarball, or path one puts its info
			// first, `[name@spec, info, hash]`. Its strings name what it resolved to.
			const id = entry.filter((each) => typeof each === "string" && each !== "").join(" ");
			if (resolved.has(`${key}\0${id}`)) continue;
			resolved.add(`${key}\0${id}`);
			const local = /@(file:.+)$/.exec(entry[0])?.[1];
			if (local !== undefined) installs.set(`${key}\0${id}`, localPath("", local)!);
			const meta = (entry.slice(1).find((each) => typeof each === "object" && each !== null) ?? {}) as Partial<
				Record<(typeof DEPENDENCIES)[number], Record<string, string>>
			>;
			const names = keyNames(key);
			resolve(names, meta.dependencies ?? {}, true, entry[0]);
			resolve(names, meta.optionalDependencies ?? {}, false, entry[0]);
			resolve(names, meta.peerDependencies ?? {}, false, entry[0]);
		}
	};
	for (const field of DEPENDENCIES)
		resolve(
			[],
			root[field] ?? {},
			field !== "optionalDependencies" && field !== "peerDependencies",
			"the root package",
		);
	/** The root's hoisted lock entries, resolved once, which every package's closure starts from. */
	const hoisted = [...resolved];
	/**
	 * The lock entries each workspace package loads through the given fields, plus the root's hoisted ones and those an
	 * import reaches undeclared, each from the package importing it.
	 */
	const external = (
		loads: Map<string, readonly (typeof DEPENDENCIES)[number][]>,
		undeclared: [importer: string | undefined, name: string][],
	): string[] => {
		resolved.clear();
		for (const each of hoisted) resolved.add(each);
		for (const [name, fields] of loads)
			for (const field of fields)
				resolve(
					[name],
					members.get(name)!.manifest[field] ?? {},
					field === "dependencies" || field === "devDependencies",
					name,
					name,
				);
		for (const [importer, name] of undeclared)
			resolve(
				importer === undefined ? [] : [importer],
				{ [name]: "*" },
				false,
				importer ?? "the root package",
				importer,
			);
		return [...resolved];
	};

	const sources = new Set(files.filter((path) => SOURCES.some((ext) => path.endsWith(ext))));
	/**
	 * The source file an import of `path` loads, if one is listed: itself, with an extension or as a directory's index,
	 * or, as Bun and TypeScript resolve a `.js` specifier, its TypeScript source.
	 */
	const sourceAt = (path: string): string | undefined => {
		const stem = path.replace(/\.(?:js|jsx|mjs|cjs)$/, "");
		const typed = stem === path ? [] : TYPED[path.slice(stem.length)]!.map((ext) => `${stem}${ext}`);
		return [
			path,
			...typed,
			...SOURCES.map((ext) => `${path}${ext}`),
			...SOURCES.map((ext) => `${path}/index${ext}`),
		].find((each) => sources.has(each));
	};

	const texts = new Map<string, string | null>();
	const resolver = jsResolver(
		(path) => {
			let text = texts.get(path);
			if (text === undefined) {
				text = statSync(join(top, path), { throwIfNoEntry: false })?.isFile() ? read(path) : null;
				texts.set(path, text);
			}
			return text;
		},
		(name) => members.get(name)?.dir,
	);
	const parsed = new Map<string, JsSource>();
	const sourceOf = (file: string): JsSource => {
		let source = parsed.get(file);
		if (source === undefined) {
			source = jsSource(file, read(file));
			parsed.set(file, source);
		}
		return source;
	};

	/** What some source files read outside the package they were followed from. */
	interface Found {
		reads: Set<string>;
		/** The workspace packages owning the sources among `reads`. */
		reached: Set<string>;
		/** Each package a source imports by name, where `followed` sources lie outside the package. */
		imports: { importer: string | undefined; name: string; followed: boolean }[];
		computed: ComputedPath[];
		/** Paths outside the repository, which no digest can name. */
		unlisted: Set<string>;
	}
	/**
	 * What `seeds` read outside the package in `dir`: each path they name or import, and each source file among those but
	 * another package's test entry files, followed from there. `followed` seeds lie outside it themselves.
	 */
	const scan = (dir: string, seeds: readonly string[], followed = false): Found => {
		const found: Found = { reads: new Set(), reached: new Set(), imports: [], computed: [], unlisted: new Set() };
		const inside = (path: string) => path === dir || path.startsWith(`${dir}/`);
		const outside = (path: string) => path === ".." || path.startsWith("../");
		/** Whether `path` is a directory holding the package. */
		const holds = (path: string) => path === "." || dir.startsWith(`${path}/`);
		const queue = seeds.map((file) => ({ file, followed }));
		const seen = new Set(seeds);
		const name = (at: string) => {
			const path = posix.normalize(at).replace(/\/$/, "");
			// An installed package is covered by the lockfile.
			if (outside(path) || holds(path) || inside(path) || path.split("/").includes("node_modules")) return;
			found.reads.add(path);
			// A `.js` specifier may load a TypeScript source, which its stem matches even once deleted.
			const stem = path.replace(/\.(?:js|jsx|mjs|cjs)$/, "");
			if (stem !== path) found.reads.add(stem);
			const source = sourceAt(path);
			if (source === undefined || inside(source)) return;
			const from = owner(source);
			if (from !== undefined && isTestEntry(source)) return;
			found.reads.add(source);
			if (from !== undefined) found.reached.add(from);
			if (!seen.has(source)) {
				seen.add(source);
				queue.push({ file: source, followed: true });
			}
		};
		/** Each directory whose sources were all followed, since a path may lead to any of them. */
		const entered = new Set<string>();
		while (queue.length > 0) {
			const { file, followed } = queue.pop()!;
			const at = posix.dirname(file);
			const importer = owner(file);
			const source = sourceOf(file);
			const prefixes = source.prefixes.map((prefix) => ({ ...resolver.open(file, prefix.text), ...prefix }));
			const resolutions = [
				resolver.config(at),
				...source.specifiers.map((specifier) => resolver.resolve(file, specifier)),
				...prefixes,
				...prefixes.map(({ text }) => ({
					paths: [],
					packages: [...members.keys()].filter((each) => each.startsWith(text)),
				})),
			];
			for (const { paths, packages } of resolutions) {
				for (const path of paths) {
					if (outside(posix.normalize(path)) && existsSync(join(top, path))) found.unlisted.add(posix.normalize(path));
					name(path);
				}
				for (const each of packages) if (each !== importer) found.imports.push({ importer, name: each, followed });
			}
			for (const path of source.relative) name(posix.join(at, path));
			const led = [
				...source.built,
				...prefixes.flatMap(({ directories, line }) =>
					directories.map((each) => ({ path: posix.normalize(each).replace(/(?<=.)\/$/, ""), open: true, line })),
				),
			];
			const compute = (line: number, under: string) =>
				found.computed.push({
					file,
					line,
					under,
					owner: importer === undefined ? null : { name: importer, dir: members.get(importer)!.dir },
				});
			// How far a `..` after the unknown part climbs depends on that part, so it may lead anywhere.
			for (const { climbs, line } of prefixes) if (climbs) compute(line, "");
			for (const { path, line, open } of led)
				if (outside(path) || holds(path)) compute(line, outside(path) || path === "." ? "" : path);
				else {
					name(path);
					// Any source there may load, and loads what it names in turn.
					if (open && !entered.has(path)) {
						entered.add(path);
						for (const each of sources) if (each.startsWith(`${path}/`)) name(each);
					}
				}
		}
		return found;
	};
	// What each package's sources read outside it, less its bench/ and test entry files, which only its own tests run,
	// and what those read. A package nested in its directory keeps its own test entry files.
	const scanned = new Map(
		[...members].map(([name, { dir }]) => {
			const own = [...sources].filter(
				(path) => path.startsWith(`${dir}/`) && (!isTestEntry(path) || owner(path) === name),
			);
			const testOnly = (path: string) => path.startsWith(`${dir}/bench/`) || isTestEntry(path);
			return [
				name,
				{
					shared: scan(
						dir,
						own.filter((path) => !testOnly(path)),
					),
					local: scan(dir, own.filter(testOnly)),
				},
			];
		}),
	);

	/**
	 * The package `self` and everything its tests load: one walk, which treats every workspace package it meets alike,
	 * however it meets it. `inputs` are the files the task declares for every package, and `declared` those it declares
	 * for one and its dependents, whose sources are followed as if a literal named them.
	 */
	const walk = (self: string, inputs: readonly string[], declared: (name: string) => readonly string[]): JsPackage => {
		const { dir } = members.get(self)!;
		// What it loads lock packages through: its own dependencies of every kind, and the others' runtime ones.
		const loads = new Map<string, readonly (typeof DEPENDENCIES)[number][]>();
		// The packages it loads whole, rather than only the files a path reaches: those a dependency or an import names.
		const whole = new Set<string>();
		const reads = new Set<string>();
		const unlisted = new Set<string>();
		const computed: ComputedPath[] = [];
		const undeclared: [importer: string | undefined, name: string][] = [];
		/** A file or directory something installs from, which the digest can name only if Git lists it. */
		const installed = (path: string) => {
			if (byDir.has(path)) return;
			if (files.some((file) => file === path || file.startsWith(`${path}/`))) reads.add(path);
			else unlisted.add(path);
		};
		const load = (name: string, entire: boolean, fields: readonly (typeof DEPENDENCIES)[number][] = RUNTIME) => {
			if (!loads.has(name)) {
				loads.set(name, fields);
				const { dir, manifest } = members.get(name)!;
				for (const [dep, spec] of fields.flatMap((field) => Object.entries(manifest[field] ?? {}))) {
					const target = linked(dir, dep, spec);
					const path = localPath(dir, spec);
					if (target !== undefined) load(target, true);
					else if (path !== null) installed(path);
				}
				follow(declared(name));
			}
			if (!entire || whole.has(name)) return;
			whole.add(name);
			absorb(scanned.get(name)!.shared);
		};
		const follow = (paths: readonly string[]) => {
			for (const from of new Set(paths.map(owner))) if (from !== undefined) load(from, false);
			const seeds = paths.filter((path) => sources.has(path));
			if (seeds.length > 0) absorb(scan(dir, seeds, true));
		};
		const absorb = (found: Found) => {
			for (const path of found.reads) reads.add(path);
			for (const path of found.unlisted) unlisted.add(path);
			computed.push(...found.computed);
			for (const from of found.reached) load(from, false);
			for (const { importer, name, followed } of found.imports) {
				const from = importer === undefined ? null : members.get(importer)!;
				if (from !== null) {
					// Loading the importer loads its runtime dependencies, and `self` its dev-dependencies too. What a
					// dependency's own test helpers import through its dev-dependencies, a dependent never loads.
					if (RUNTIME.some((field) => from.manifest[field]?.[name] !== undefined)) continue;
					if (from.manifest.devDependencies?.[name] !== undefined && (importer === self || !followed)) continue;
				}
				const spec = (from?.manifest ?? root).devDependencies?.[name] ?? "*";
				const target = linked(from?.dir ?? "", name, spec);
				if (target !== undefined) load(target, true);
				else undeclared.push([importer, name]);
			}
		};
		load(self, true, DEPENDENCIES);
		absorb(scanned.get(self)!.local);
		follow(inputs);
		const packages = external(loads, undeclared).sort();
		for (const field of DEPENDENCIES)
			for (const spec of Object.values(root[field] ?? {})) {
				const path = localPath("", spec);
				if (path !== null) installed(path);
			}
		for (const each of packages) if (installs.has(each)) installed(installs.get(each)!);
		for (const patch of Object.values(lock.patchedDependencies ?? {})) installed(fromRoot("", patch));
		return {
			name: self,
			dir,
			units: [...loads.keys()],
			dirs: [...whole].map((each) => members.get(each)!.dir).sort(),
			local: [`${dir}/bench`],
			testsIn: dir,
			reads: [...reads].sort(),
			packages,
			unlisted: [...unlisted].sort(),
			computed,
		};
	};
	const names = [...members.keys()].sort();
	const packages = names.map((name) => walk(name, [], () => []));
	const all = new Set<string>();
	for (const { dir } of members.values()) {
		all.add(dir);
		all.add(`${dir}/bench`);
	}
	return {
		packages,
		dirs: [...all].sort(),
		forTask({ inputs, unitInputs, exclude }) {
			const named = (patterns: readonly string[]) =>
				patterns.length === 0
					? []
					: files.filter(
							(path) => patterns.some((each) => matches(each, path)) && !exclude.some((each) => matches(each, path)),
						);
			const common = named(inputs);
			// Each declaration read once, including those of excluded members a selected package still uses.
			const declared = new Map(Object.entries(unitInputs).map(([name, patterns]) => [name, named(patterns)]));
			if (common.length === 0 && [...declared.values()].every((paths) => paths.length === 0)) return packages;
			return names.map((name) => walk(name, common, (each) => declared.get(each) ?? []));
		},
	};
}

/**
 * The workspace at `top` resolved through `base`, its `bun.lock` text at the change's base, for telling which packages
 * a lockfile change reaches; null, reaching every package, where the base has none, or either lockfile does not read or
 * differs outside its packages and workspaces, as in overrides, patches, or format, which can change any package.
 */
export function bunLockBase(top: string, listed: readonly string[], base: string | null): JsWorkspace | null {
	if (base === null) return null;
	const rest = (text: string): string => {
		const { packages: _packages, workspaces: _workspaces, ...others } = parseBunLock(text) as Record<string, unknown>;
		return JSON.stringify(others);
	};
	try {
		if (rest(base) !== rest(readFileSync(join(top, "bun.lock"), "utf8"))) return null;
		return jsWorkspace(top, listed, base);
	} catch {
		return null;
	}
}

/**
 * Why `member`'s digest cannot name all its tests read, or null: a source builds a path that may lead anywhere under a
 * directory holding its package, such as `join(import.meta.dir, "../../..", name)`, and `task` declares nothing there.
 * Only the author knows where such a path leads, so one declared file under that directory and outside the package, in
 * the task's `inputs` or in the `unit_inputs` of `member` or of the source's package, says the declarations name it all.
 */
export function undeclaredPath(
	task: Pick<ManifestTask, "name" | "kind" | "inputs" | "unitInputs" | "exclude">,
	member: JsPackage,
	files: readonly TreeFile[],
): string | null {
	const checked = new Set<string>();
	for (const { file, line, under, owner } of member.computed) {
		const key = `${under}\0${owner?.name}`;
		if (checked.has(key)) continue;
		checked.add(key);
		const declared = [
			...task.inputs,
			...(task.unitInputs[member.name] ?? []),
			...(owner === null ? [] : (task.unitInputs[owner.name] ?? [])),
		];
		const homes = [member.dir, owner?.dir ?? member.dir];
		const covered = files.some(
			({ path }) =>
				(under === "" || path.startsWith(`${under}/`)) &&
				!homes.some((dir) => path.startsWith(`${dir}/`)) &&
				declared.some((pattern) => matches(pattern, path)) &&
				!task.exclude.some((pattern) => matches(pattern, path)),
		);
		if (!covered)
			return `${file}:${line} builds a path under ${under === "" ? "the repository root" : `${under}/`} at run time; list what it reads under [tests.${task.name}.unit_inputs] as ${JSON.stringify(member.name)} = [...], or write it as one relative literal`;
	}
	return null;
}
