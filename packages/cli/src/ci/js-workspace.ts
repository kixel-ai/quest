// `workspace = "js"`'s units: the packages the root `package.json` lists in `workspaces`, each with the directories,
// cross-tree files, and `bun.lock` packages its tests read.
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { matches } from "@kixel-ai/quest-core/paths";
import type { ManifestTask } from "@kixel-ai/quest-manifest/manifest";
import { isNpmPackageName } from "@kixel-ai/quest-protocol/unit-name";
import { isTestEntry, type WorkspaceMember } from "./task-cache";

/** One package of a JS workspace and everything its tests read. */
export interface JsPackage extends WorkspaceMember {
	/** Its own directory, from the repository root. */
	dir: string;
}

/** A JS workspace's packages, and every directory a file belongs to the package of: each one's own and its `bench/`. */
export interface JsWorkspace {
	packages: JsPackage[];
	dirs: string[];
	/** Include the runtime resolutions of packages whose files this task's unit_inputs reach. */
	forTask(task: Pick<ManifestTask, "unitInputs" | "exclude">): JsPackage[];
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
/** A string literal climbing out of its file's directory, like a test reading another tree's source or fixture. */
const ESCAPING = /["'`]((?:\.\.\/)+[^"'`$?\s]*)/g;
/** Any relative string literal, which a source file followed from another tree resolves from its own directory. */
const RELATIVE = /["'`](\.\.?\/[^"'`$?\s]*)/g;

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
 * `workspaces` names, each with its directory and those of the workspace packages it depends on through any kind of
 * dependency, and what those depend on without their dev-dependencies; the files its sources name outside its tree,
 * following each source file it names from there; and each `bun.lock` package its closure resolves to, the root
 * package's included, since Bun hoists them where every package resolves them. A `bun.lock` that disagrees with a
 * manifest is an error, as `bun install --frozen-lockfile` would find it. With `baseLock`, another revision's `bun.lock`
 * text, each package resolves through it instead, with the dependencies it declares for each package.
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
	/**
	 * The workspace package that `from`'s dependency `dep`, declared as `spec`, links: by name, or by the path a
	 * `workspace:` spec names, which installs it under the alias `dep`. Undefined for a lock package.
	 */
	const linked = (from: string, dep: string, spec: string): string | undefined => {
		const target = spec.startsWith("workspace:") ? spec.slice("workspace:".length) : null;
		if (target !== null && (target.startsWith(".") || target.startsWith("/")))
			return byDir.get(posix.normalize(posix.join(members.get(from)!.dir, target)).replace(/\/$/, ""));
		if (target === null && spec.startsWith("npm:")) return undefined;
		return members.has(dep) ? dep : undefined;
	};
	/** The workspace packages `name` loads: itself, and through `fields`, then each one's runtime dependencies. */
	const internal = (name: string, fields: readonly (typeof DEPENDENCIES)[number][]): Set<string> => {
		const seen = new Set<string>([name]);
		const visit = (each: string, through: readonly (typeof DEPENDENCIES)[number][]) => {
			for (const field of through)
				for (const [dep, spec] of Object.entries(members.get(each)!.manifest[field] ?? {})) {
					const target = linked(each, dep, spec);
					if (target !== undefined && !seen.has(target)) {
						seen.add(target);
						visit(target, RUNTIME);
					}
				}
		};
		visit(name, fields);
		return seen;
	};
	/**
	 * Each lock entry the dependencies of `from` resolve to, recursively, as its key and `name@version integrity`,
	 * `\0`-joined. The key names the package it is nested under, so two nested resolutions swapping owners still differ.
	 */
	const resolved = new Set<string>();
	const resolve = (
		scope: string[],
		deps: Record<string, string>,
		required: boolean,
		owner: string,
		member?: string,
	) => {
		for (const [dep, spec] of Object.entries(deps)) {
			if (member !== undefined ? linked(member, dep, spec) !== undefined : members.has(dep)) continue;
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
	/** The lock entries each workspace package loads through the given fields, plus the root's hoisted ones. */
	const external = (loads: Map<string, readonly (typeof DEPENDENCIES)[number][]>): string[] => {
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

	/** Each source file's literals `pattern` matches, read and matched once however many packages reach the file. */
	const literals = new Map<RegExp, Map<string, string[]>>();
	const literalsOf = (file: string, pattern: RegExp): string[] => {
		let byFile = literals.get(pattern);
		if (byFile === undefined) {
			byFile = new Map();
			literals.set(pattern, byFile);
		}
		let found = byFile.get(file);
		if (found === undefined) {
			found = [...read(file).matchAll(pattern)].map(([, literal]) => literal!);
			byFile.set(file, found);
		}
		return found;
	};

	/**
	 * What `seeds`, source files of the package in `dir`, read outside it: each path a relative literal names, and each
	 * source file it reaches but another package's test entry files, followed through its own relative imports; and the
	 * workspace packages owning those.
	 */
	const scan = (dir: string, seeds: string[]): { reads: Set<string>; reached: Set<string> } => {
		const reads = new Set<string>();
		const reached = new Set<string>();
		const inside = (path: string) => path === dir || path.startsWith(`${dir}/`);
		const queue = seeds.map((file) => ({ file, pattern: ESCAPING }));
		const followed = new Set<string>();
		while (queue.length > 0) {
			const { file, pattern } = queue.pop()!;
			for (const literal of literalsOf(file, pattern)) {
				const path = posix.normalize(posix.join(posix.dirname(file), literal)).replace(/\/$/, "");
				// Outside the repository, the repository or an ancestor of the package, the package itself, or an
				// installed package, which the lockfile covers.
				if (
					path === "." ||
					path === ".." ||
					path.startsWith("../") ||
					path.split("/").includes("node_modules") ||
					inside(path) ||
					dir.startsWith(`${path}/`)
				)
					continue;
				reads.add(path);
				// A `.js` specifier may load a TypeScript source, which its stem matches even once deleted.
				const stem = path.replace(/\.(?:js|jsx|mjs|cjs)$/, "");
				if (stem !== path) reads.add(stem);
				const source = sourceAt(path);
				if (source === undefined || inside(source)) continue;
				const from = owner(source);
				if (from !== undefined && isTestEntry(source)) continue;
				reads.add(source);
				if (from !== undefined) reached.add(from);
				if (!followed.has(source)) {
					followed.add(source);
					queue.push({ file: source, pattern: RELATIVE });
				}
			}
		}
		return { reads, reached };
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

	const packages = [...members].map(([name, { dir }]): JsPackage => {
		const { shared, local } = scanned.get(name)!;
		const reads = new Set(local.reads);
		const reached = new Set(local.reached);
		// Each workspace package it loads whole: those it depends on, and those that the packages whose files it
		// reaches depend on. Each one's sources load what they read outside it too.
		const whole = internal(name, DEPENDENCIES);
		for (const each of whole) {
			const theirs = each === name ? shared : scanned.get(each)!.shared;
			for (const path of theirs.reads) reads.add(path);
			for (const from of theirs.reached) {
				reached.add(from);
				for (const dep of internal(from, RUNTIME)) if (dep !== from) whole.add(dep);
			}
		}
		for (const from of local.reached) for (const dep of internal(from, RUNTIME)) if (dep !== from) whole.add(dep);
		// What it loads lock packages through: its own dependencies of every kind, and the others' runtime ones.
		const loads = new Map<string, readonly (typeof DEPENDENCIES)[number][]>([[name, DEPENDENCIES]]);
		for (const each of [...whole, ...reached]) if (!loads.has(each)) loads.set(each, RUNTIME);
		return {
			name,
			dir,
			units: [...loads.keys()],
			dirs: [...whole].map((each) => members.get(each)!.dir).sort(),
			local: [`${dir}/bench`],
			testsIn: dir,
			reads: [...reads].sort(),
			packages: external(loads).sort(),
			unlisted: [],
		};
	});
	const all = new Set<string>();
	for (const { dir } of members.values()) {
		all.add(dir);
		all.add(`${dir}/bench`);
	}
	packages.sort((a, b) => (a.name < b.name ? -1 : 1));
	return {
		packages,
		dirs: [...all].sort(),
		forTask({ unitInputs, exclude }) {
			// Resolve each declaration once, including those of excluded members a selected package still uses.
			const extra = new Map<string, string[]>();
			for (const [name, patterns] of Object.entries(unitInputs)) {
				const loads = new Map<string, typeof RUNTIME>();
				for (const path of files) {
					if (!patterns.some((p) => matches(p, path)) || exclude.some((p) => matches(p, path))) continue;
					const from = owner(path);
					if (from === undefined || loads.has(from)) continue;
					for (const dep of internal(from, RUNTIME)) loads.set(dep, RUNTIME);
				}
				if (loads.size > 0) extra.set(name, external(loads));
			}
			if (extra.size === 0) return packages;
			return packages.map((member) => {
				const locks = member.units.flatMap((name) => extra.get(name) ?? []);
				return locks.length === 0
					? member
					: { ...member, packages: [...new Set([...member.packages, ...locks])].sort() };
			});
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
