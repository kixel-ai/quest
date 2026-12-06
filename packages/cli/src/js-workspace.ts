// `workspace = "js"`'s units: the packages the root `package.json` lists in `workspaces`, each with the directories,
// cross-tree files, and `bun.lock` packages its tests read.
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

import { isPackageUnitName } from "@kixel-ai/quest-core/core";
import type { WorkspaceMember } from "./task-cache";

/** One package of a JS workspace and everything its tests read. */
export interface JsPackage extends WorkspaceMember {
	/** Its own directory, from the repository root. */
	dir: string;
}

/** A JS workspace's packages, and every directory a file belongs to the package of: each one's own and its `bench/`. */
export interface JsWorkspace {
	packages: JsPackage[];
	dirs: string[];
}

const DEPENDENCIES = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
/** The dependencies a package's dependents load too: all but its dev-dependencies. */
const RUNTIME = ["dependencies", "peerDependencies", "optionalDependencies"] as const;
const SOURCES = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
/** A string literal climbing out of its file's directory, like a test reading another tree's source or fixture. */
const ESCAPING = /["'`]((?:\.\.\/)+[^"'`$?\s]*)/g;
/** Any relative string literal, which a source file followed from another tree resolves from its own directory. */
const RELATIVE = /["'`](\.\.?\/[^"'`$?\s]*)/g;

type Manifest = Partial<Record<(typeof DEPENDENCIES)[number], Record<string, string>>> & {
	name?: unknown;
	workspaces?: unknown;
};

/** `bun.lock`'s text as JSON: Bun writes trailing commas, which JSON refuses, and no comments. */
export function parseBunLock(text: string): unknown {
	let out = "";
	let inString = false;
	for (let at = 0; at < text.length; at++) {
		const c = text[at]!;
		if (inString) {
			out += c;
			if (c === "\\") out += text[++at] ?? "";
			else if (c === '"') inString = false;
			continue;
		}
		if (c === '"') inString = true;
		else if (c === ",") {
			const next = text.slice(at + 1).match(/^\s*(.)/)?.[1];
			if (next === "}" || next === "]") continue;
		}
		out += c;
	}
	return JSON.parse(out);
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

/** The directories `pattern`, a `workspaces` entry, names, from those holding a listed `package.json`. */
function expand(pattern: string, manifests: readonly string[]): string[] {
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
		return [entry];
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
		.map((path) => posix.dirname(path));
}

/**
 * The packages of the JS workspace at `top`, whose files Git lists as `listed`: those the root `package.json`'s
 * `workspaces` names, each with its directory and those of the workspace packages it depends on through any kind of
 * dependency, and what those depend on without their dev-dependencies; the files its sources name outside its tree,
 * following each source file it names from there; and each `bun.lock` package its closure resolves to, the root
 * package's included, since Bun hoists them where every package resolves them. A `bun.lock` that disagrees with a
 * manifest is an error, as `bun install --frozen-lockfile` would find it.
 */
export function jsWorkspace(top: string, listed: readonly string[]): JsWorkspace {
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
	const dirs = [...new Set((entries as string[]).flatMap((entry) => expand(entry, manifests)))].sort();

	if (!files.includes("bun.lock")) throw new Error('workspace = "js" reads bun.lock, which the repository lacks');
	let lock: Lock;
	try {
		lock = parseBunLock(read("bun.lock")) as Lock;
	} catch (error) {
		throw new Error(`cannot read bun.lock: ${(error as Error).message}`);
	}
	if (typeof lock?.workspaces !== "object" || typeof lock.packages !== "object")
		throw new Error("bun.lock has no workspaces and packages; only Bun's text lockfile is read");

	const members = new Map<string, { dir: string; manifest: Manifest }>();
	for (const dir of ["", ...dirs]) {
		const manifest = json(dir === "" ? "package.json" : `${dir}/package.json`);
		const locked = lock.workspaces[dir];
		const where = dir === "" ? "the root package" : `workspace ${dir}`;
		if (locked === undefined) throw new Error(`bun.lock lacks ${where}; run bun install`);
		for (const field of DEPENDENCIES) {
			const sorted = (deps: Record<string, string> | undefined) =>
				JSON.stringify(Object.entries(deps ?? {}).sort());
			if (sorted(manifest[field]) !== sorted(locked[field]))
				throw new Error(`bun.lock's ${field} of ${where} differ from its package.json; run bun install`);
		}
		if (dir === "") continue;
		const name = manifest.name;
		if (typeof name !== "string") throw new Error(`workspace ${dir}'s package.json names no package`);
		if (!isPackageUnitName(name))
			throw new Error(
				`workspace ${dir}'s package ${JSON.stringify(name)} is not a valid npm package name, which takes lowercase letters, digits, and - . _ and one @scope/`,
			);
		const other = members.get(name);
		if (other !== undefined) throw new Error(`workspaces ${other.dir} and ${dir} both name package ${name}`);
		members.set(name, { dir, manifest });
	}

	const owner = (path: string): string | undefined => {
		let found: string | undefined;
		for (const [name, { dir }] of members)
			if (path.startsWith(`${dir}/`) && (found === undefined || dir.length > members.get(found)!.dir.length))
				found = name;
		return found;
	};
	/** The workspace packages `name` loads: itself, and through `fields`, then each one's runtime dependencies. */
	const internal = (name: string, fields: readonly (typeof DEPENDENCIES)[number][]): Set<string> => {
		const seen = new Set<string>([name]);
		const visit = (each: string, through: readonly (typeof DEPENDENCIES)[number][]) => {
			for (const field of through)
				for (const dep of Object.keys(members.get(each)!.manifest[field] ?? {}))
					if (members.has(dep) && !seen.has(dep)) {
						seen.add(dep);
						visit(dep, RUNTIME);
					}
		};
		visit(name, fields);
		return seen;
	};
	/** Each lock entry, `name@version integrity`, the dependencies of `from` resolve to, recursively. */
	const resolved = new Set<string>();
	const resolve = (scope: string[], deps: Record<string, string>, required: boolean, owner: string) => {
		for (const dep of Object.keys(deps)) {
			if (members.has(dep)) continue;
			let key: string | undefined;
			for (let depth = scope.length; depth >= 0 && key === undefined; depth--) {
				const candidate = [...scope.slice(0, depth), dep].join("/");
				if (lock.packages[candidate] !== undefined) key = candidate;
			}
			if (key === undefined) {
				if (required)
					throw new Error(`bun.lock has no package ${dep}, which ${owner} depends on; run bun install`);
				continue;
			}
			const entry = lock.packages[key]!;
			const id = `${entry[0]} ${typeof entry[3] === "string" ? entry[3] : typeof entry[1] === "string" ? entry[1] : ""}`;
			if (resolved.has(`${key}\0${id}`)) continue;
			resolved.add(`${key}\0${id}`);
			const meta = (entry[2] ?? {}) as Partial<Record<(typeof DEPENDENCIES)[number], Record<string, string>>>;
			const names = keyNames(key);
			resolve(names, meta.dependencies ?? {}, true, entry[0]);
			resolve(names, meta.optionalDependencies ?? {}, false, entry[0]);
			resolve(names, meta.peerDependencies ?? {}, false, entry[0]);
		}
	};
	/** The lock packages `names`, workspace packages, load through `fields`, with the root package's hoisted ones. */
	const external = (loads: Map<string, readonly (typeof DEPENDENCIES)[number][]>): string[] => {
		resolved.clear();
		for (const field of DEPENDENCIES)
			resolve(
				[],
				root[field] ?? {},
				field !== "optionalDependencies" && field !== "peerDependencies",
				"the root package",
			);
		for (const [name, fields] of loads)
			for (const field of fields)
				resolve(
					[name],
					members.get(name)!.manifest[field] ?? {},
					field === "dependencies" || field === "devDependencies",
					name,
				);
		return [...new Set([...resolved].map((each) => each.slice(each.indexOf("\0") + 1)))].sort();
	};

	const sources = new Set(files.filter((path) => SOURCES.some((ext) => path.endsWith(ext))));
	/** The source file an import of `path` loads, if one is listed. */
	const sourceAt = (path: string): string | undefined =>
		[path, ...SOURCES.map((ext) => `${path}${ext}`), ...SOURCES.map((ext) => `${path}/index${ext}`)].find((each) =>
			sources.has(each),
		);

	const packages = [...members].map(([name, { dir }]): JsPackage => {
		const reads = new Set<string>();
		const reached = new Set<string>();
		const inside = (path: string) => path === dir || path.startsWith(`${dir}/`);
		const queue = [...sources].filter(inside).map((file) => ({ file, pattern: ESCAPING }));
		const followed = new Set<string>();
		while (queue.length > 0) {
			const { file, pattern } = queue.pop()!;
			for (const [, literal] of read(file).matchAll(pattern)) {
				const path = posix.normalize(posix.join(posix.dirname(file), literal!)).replace(/\/$/, "");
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
				const source = sourceAt(path);
				if (source === undefined || inside(source)) continue;
				reads.add(source);
				const from = owner(source);
				if (from !== undefined) reached.add(from);
				if (!followed.has(source)) {
					followed.add(source);
					queue.push({ file: source, pattern: RELATIVE });
				}
			}
		}
		// Each workspace package it loads, whole, and those whose files it reached, which load theirs, so their own
		// dependencies count too.
		const own = internal(name, DEPENDENCIES);
		const whole = new Set(own);
		const loads = new Map<string, readonly (typeof DEPENDENCIES)[number][]>();
		for (const each of own) loads.set(each, each === name ? DEPENDENCIES : RUNTIME);
		for (const from of reached)
			for (const each of internal(from, RUNTIME)) {
				if (each !== from) whole.add(each);
				if (!loads.has(each)) loads.set(each, RUNTIME);
			}
		return {
			name,
			dir,
			dirs: [...whole].map((each) => members.get(each)!.dir).sort(),
			local: [`${dir}/bench`],
			reads: [...reads].sort(),
			packages: external(loads),
			unlisted: [],
		};
	});
	const all = new Set<string>();
	for (const { dir } of members.values()) {
		all.add(dir);
		all.add(`${dir}/bench`);
	}
	return { packages: packages.sort((a, b) => (a.name < b.name ? -1 : 1)), dirs: [...all].sort() };
}
