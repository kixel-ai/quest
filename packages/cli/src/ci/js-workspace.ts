// `workspace = "js"` units. Static source analysis is deliberately absent here. A task gets a
// whole-tree key by default, while `unit_scope = "package"` explicitly opts into package-scoped keys.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import type { ManifestTask } from "@kixel-ai/quest-core/manifest-types";
import { matches } from "@kixel-ai/quest-core/paths";
import { isNpmPackageName } from "@kixel-ai/quest-protocol/unit-name";
import type { WorkspaceMember } from "./task-cache";

export interface JsPackage extends WorkspaceMember {
	dir: string;
}

export interface JsWorkspace {
	packages: JsPackage[];
	dirs: string[];
	forTask(task: Pick<ManifestTask, "inputs" | "unitInputs" | "unitScope" | "exclude">): JsPackage[];
}

const DEPENDENCIES = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
const RUNTIME = ["dependencies", "peerDependencies", "optionalDependencies"] as const;
type DependencyField = (typeof DEPENDENCIES)[number];
type Manifest = Partial<Record<DependencyField, Record<string, string>>> & {
	name?: unknown;
	workspaces?: unknown;
};
type Lock = {
	workspaces: Record<string, Partial<Record<DependencyField, Record<string, string>>>>;
	patchedDependencies?: Record<string, string>;
	packages: Record<string, [string, ...unknown[]]>;
};

const JSON_SPACE = new Set([" ", "\t", "\n", "\r"]);

/** Bun writes trailing commas in its JSON lockfile. */
export function parseBunLock(text: string): unknown {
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

function keyNames(key: string): string[] {
	const names: string[] = [];
	const parts = key.split("/");
	for (let at = 0; at < parts.length; at++)
		names.push(parts[at]!.startsWith("@") ? `${parts[at]}/${parts[++at]}` : parts[at]!);
	return names;
}

/** Build the workspace graph from package manifests and Bun's lockfile, without reading source text. */
export function jsWorkspace(top: string, listed: readonly string[]): JsWorkspace {
	const read = (path: string) => readFileSync(join(top, path), "utf8");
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
		if (dir !== "" && found.get(dir) && typeof manifest.name !== "string") continue;
		const locked = lock.workspaces[dir];
		if (locked === undefined)
			throw new Error(`bun.lock lacks ${dir === "" ? "the root package" : `workspace ${dir}`}; run bun install`);
		for (const field of DEPENDENCIES) {
			const sorted = (deps: Record<string, string> | undefined) => JSON.stringify(Object.entries(deps ?? {}).sort());
			if (sorted(manifest[field]) !== sorted(locked[field]))
				throw new Error(
					`bun.lock's ${field} of ${dir === "" ? "the root package" : `workspace ${dir}`} differ from its package.json; run bun install`,
				);
		}
		if (dir === "") continue;
		const name = manifest.name;
		if (typeof name !== "string") throw new Error(`workspace ${dir}'s package.json names no package`);
		if (!isNpmPackageName(name))
			throw new Error(`workspace ${dir}'s package ${JSON.stringify(name)} is not a valid npm package name`);
		if (members.has(name)) throw new Error(`workspaces ${members.get(name)!.dir} and ${dir} both name package ${name}`);
		members.set(name, { dir, manifest });
	}
	const byDir = new Map([...members].map(([name, value]) => [value.dir, name]));
	const fromRoot = (dir: string, path: string) =>
		isAbsolute(path) ? relative(top, path).split(sep).join("/") : posix.join(dir, path).replace(/(?<=.)\/$/, "");
	const localPath = (dir: string, spec: string): string | null => {
		const path = /^(?:file|link):(.+)$/.exec(spec)?.[1];
		return path === undefined ? null : fromRoot(dir, path);
	};
	const linked = (dir: string, dep: string, spec: string): string | undefined => {
		const local = localPath(dir, spec);
		if (local !== null) return byDir.get(local);
		if (spec.startsWith("npm:")) return undefined;
		const target = spec.startsWith("workspace:") ? spec.slice("workspace:".length) : "";
		if (/^[./]/.test(target)) return byDir.get(fromRoot(dir, target));
		const name = /^(@?[^@]+)@/.exec(target)?.[1] ?? (members.has(target) ? target : dep);
		return members.has(name) ? name : undefined;
	};
	const resolved = new Set<string>();
	const installs = new Map<string, string>();
	const resolveDeps = (
		scope: string[],
		deps: Record<string, string>,
		required: boolean,
		owner: string,
		member?: string,
	) => {
		for (const [dep, spec] of Object.entries(deps)) {
			if (member !== undefined && linked(members.get(member)!.dir, dep, spec) !== undefined) continue;
			if (member === undefined && members.has(dep)) continue;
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
			const id = entry.filter((each) => typeof each === "string" && each !== "").join(" ");
			const token = `${key}\0${id}`;
			if (resolved.has(token)) continue;
			resolved.add(token);
			const local = /@(file:.+)$/.exec(entry[0])?.[1];
			if (local !== undefined) installs.set(token, localPath("", local)!);
			const meta = (entry.slice(1).find((each) => typeof each === "object" && each !== null) ?? {}) as Partial<
				Record<DependencyField, Record<string, string>>
			>;
			const names = keyNames(key);
			resolveDeps(names, meta.dependencies ?? {}, true, entry[0]);
			resolveDeps(names, meta.optionalDependencies ?? {}, false, entry[0]);
			resolveDeps(names, meta.peerDependencies ?? {}, false, entry[0]);
		}
	};
	for (const field of DEPENDENCIES)
		resolveDeps([], root[field] ?? {}, field === "dependencies" || field === "devDependencies", "the root package");
	const hoisted = [...resolved];
	const graph = (self: string): JsPackage => {
		const own = members.get(self)!;
		const seen = new Set<string>();
		const unlisted = new Set<string>();
		const reads = new Set<string>();
		const installed = (path: string) => {
			if (byDir.has(path)) return;
			if (files.some((file) => file === path || file.startsWith(`${path}/`))) reads.add(path);
			else unlisted.add(path);
		};
		const loads = (name: string, fields: readonly DependencyField[]) => {
			if (seen.has(name)) return;
			seen.add(name);
			const current = members.get(name)!;
			for (const [dep, spec] of fields.flatMap((field) => Object.entries(current.manifest[field] ?? {}))) {
				const target = linked(current.dir, dep, spec);
				const path = localPath(current.dir, spec);
				if (target !== undefined) loads(target, RUNTIME);
				else if (path !== null && !files.some((file) => file === path || file.startsWith(`${path}/`)))
					unlisted.add(path);
			}
		};
		loads(self, DEPENDENCIES);
		for (const name of seen) {
			const current = members.get(name)!;
			const fields = name === self ? DEPENDENCIES : RUNTIME;
			for (const [dep, spec] of fields.flatMap((field) => Object.entries(current.manifest[field] ?? {}))) {
				if (linked(current.dir, dep, spec) === undefined) {
					const path = localPath(current.dir, spec);
					if (path !== null) installed(path);
				}
			}
		}
		const packageIds = [...hoisted];
		resolved.clear();
		for (const each of hoisted) resolved.add(each);
		for (const name of seen) {
			const manifest = members.get(name)!.manifest;
			const fields = name === self ? DEPENDENCIES : RUNTIME;
			for (const field of fields)
				resolveDeps([name], manifest[field] ?? {}, field === "dependencies" || field === "devDependencies", name, name);
		}
		for (const each of resolved) if (!packageIds.includes(each)) packageIds.push(each);
		for (const each of packageIds) if (installs.has(each)) installed(installs.get(each)!);
		for (const field of DEPENDENCIES)
			for (const spec of Object.values(root[field] ?? {})) {
				const path = localPath("", spec);
				if (path !== null) installed(path);
			}
		for (const path of Object.values(lock.patchedDependencies ?? {})) {
			const local = fromRoot("", path);
			installed(local);
		}
		return {
			name: self,
			dir: own.dir,
			units: [...seen].sort(),
			dirs: [...seen].map((name) => members.get(name)!.dir).sort(),
			local: [`${own.dir}/bench`],
			testsIn: own.dir,
			reads: [...reads].sort(),
			packages: packageIds.sort(),
			unlisted: [...unlisted].sort(),
		};
	};
	const packages = [...members.keys()].sort().map(graph);
	const all = new Set<string>();
	for (const { dir } of members.values()) {
		all.add(dir);
		all.add(`${dir}/bench`);
	}
	return {
		packages,
		dirs: [...all].sort(),
		forTask(task) {
			if (task.unitScope !== "package") return packages.map((member) => ({ ...member, dirs: [""] }));
			const named = (patterns: readonly string[]) =>
				files.filter(
					(path) =>
						patterns.some((pattern) => matches(pattern, path)) &&
						!task.exclude.some((pattern) => matches(pattern, path)),
				);
			const common = named(task.inputs);
			return packages.map((member) => ({
				...member,
				reads: [...new Set([...member.reads, ...common, ...named(task.unitInputs[member.name] ?? [])])].sort(),
			}));
		},
	};
}
