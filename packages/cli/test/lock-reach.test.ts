// Which units a lockfile change reaches: `Cargo.lock` entries diffed against each crate's resolved closure, and
// `bun.lock` packages resolved through the base's lockfile against each package's today.

import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ManifestTask } from "@kixel-ai/quest-core/manifest";
import { bunLockBase, jsWorkspace } from "../src/ci/js-workspace";
import {
	type CargoWorkspace,
	cargoLockReach,
	cargoWorkspace,
	type LockReach,
	lockReach,
	unitSelected,
} from "../src/ci/task-cache";
import { tempDir } from "./fixture";
import { jsFiles } from "./js-fixture";

const REGISTRY = "registry+https://github.com/rust-lang/crates.io-index";

/** A Cargo graph: each member's and registry package's dependencies by name, and each registry package's version. */
interface Graph {
	members: Record<string, string[]>;
	registry: Record<string, { version: string; deps: string[] }>;
}

const memberId = (name: string) => `path+file:///repo/${name}#${name}@0.1.0`;
const registryId = (graph: Graph, name: string) => `${REGISTRY}#${name}@${graph.registry[name]!.version}`;
const idOf = (graph: Graph, name: string) => (name in graph.members ? memberId(name) : registryId(graph, name));

/** `cargo metadata`'s output for `graph`. */
function metadata(graph: Graph): string {
	const packages = [
		...Object.keys(graph.members).map((name) => ({
			id: memberId(name),
			name,
			version: "0.1.0",
			source: null,
			manifest_path: `/repo/${name}/Cargo.toml`,
		})),
		...Object.entries(graph.registry).map(([name, { version }]) => ({
			id: registryId(graph, name),
			name,
			version,
			source: REGISTRY,
			manifest_path: `/registry/${name}/Cargo.toml`,
		})),
	];
	const nodes = [
		...Object.entries(graph.members).map(([name, deps]) => ({ id: memberId(name), deps })),
		...Object.entries(graph.registry).map(([name, { deps }]) => ({ id: registryId(graph, name), deps })),
	].map(({ id, deps }) => ({
		id,
		features: [],
		deps: deps.map((dep) => ({ pkg: idOf(graph, dep), dep_kinds: [{ kind: null }] })),
	}));
	return JSON.stringify({
		packages,
		workspace_members: Object.keys(graph.members).map(memberId),
		workspace_root: "/repo",
		resolve: { nodes, root: null },
	});
}

/** The `Cargo.lock` Cargo writes for `graph`, its entries sorted by name and each naming its dependencies by name. */
function cargoLock(graph: Graph, extra = ""): string {
	const entries = [
		...Object.entries(graph.members).map(([name, deps]) => ({ name, version: "0.1.0", source: null, deps })),
		...Object.entries(graph.registry).map(([name, { version, deps }]) => ({
			name,
			version,
			source: REGISTRY,
			deps,
		})),
	].sort((a, b) => (a.name < b.name ? -1 : 1));
	return `version = 4\n${extra}${entries
		.map(
			({ name, version, source, deps }) =>
				`\n[[package]]\nname = "${name}"\nversion = "${version}"\n` +
				(source === null ? "" : `source = "${source}"\n`) +
				(deps.length === 0
					? ""
					: `dependencies = [${[...deps]
							.sort()
							.map((dep) => `"${dep}"`)
							.join(", ")}]\n`),
		)
		.join("")}`;
}

const names = (reach: LockReach): string[] | "all" => (reach.kind === "all" ? "all" : [...reach.names].sort());

const GRAPH: Graph = {
	members: { app: ["core", "rand"], core: ["serde"], tool: ["clap"] },
	registry: {
		clap: { version: "4.0.0", deps: [] },
		rand: { version: "0.8.0", deps: [] },
		serde: { version: "1.0.0", deps: ["serde_derive"] },
		serde_derive: { version: "1.0.0", deps: [] },
	},
};

/** `graph` with `name`'s registry package at `version`. */
const bump = (graph: Graph, name: string, version: string): Graph => ({
	...graph,
	registry: { ...graph.registry, [name]: { ...graph.registry[name]!, version } },
});

/** Which crates a change of `Cargo.lock` from `base`'s to `head`'s reaches, with `head`'s metadata. */
const cargoReach = (base: Graph, head: Graph, baseLock = cargoLock(base), headLock = cargoLock(head)) =>
	names(cargoLockReach(baseLock, headLock, cargoWorkspace(metadata(head), "/repo")));

test("a Cargo.lock bump reaches the crates whose closure holds it, through every dependent", () => {
	expect(cargoReach(GRAPH, GRAPH)).toEqual([]);
	// A leaf package one crate uses.
	expect(cargoReach(GRAPH, bump(GRAPH, "clap", "4.0.1"))).toEqual(["tool"]);
	expect(cargoReach(GRAPH, bump(GRAPH, "rand", "0.8.5"))).toEqual(["app"]);
	// A package a member depends on reaches that member's dependents.
	expect(cargoReach(GRAPH, bump(GRAPH, "serde", "1.0.1"))).toEqual(["app", "core"]);
	// A transitive package, whose dependent's entry names it without a version and so stays the same.
	expect(cargoReach(GRAPH, bump(GRAPH, "serde_derive", "1.0.1"))).toEqual(["app", "core"]);
	// A dependency removed from a member reaches it through its own entry, and its dependents.
	const dropped: Graph = { ...GRAPH, members: { ...GRAPH.members, core: [] } };
	expect(cargoReach(GRAPH, dropped)).toEqual(["app", "core"]);
	// A checksum alone changing reaches the crates using that package.
	const lock = cargoLock(GRAPH);
	const summed = lock.replace(
		`name = "clap"\nversion = "4.0.0"\nsource = "${REGISTRY}"\n`,
		`name = "clap"\nversion = "4.0.0"\nsource = "${REGISTRY}"\nchecksum = "abc"\n`,
	);
	expect(summed).not.toBe(lock);
	expect(cargoReach(GRAPH, GRAPH, lock, summed)).toEqual(["tool"]);
});

test("a Cargo.lock change reaches every crate where its base, format, or agreement with the metadata is unknown", () => {
	const head = bump(GRAPH, "clap", "4.0.1");
	const workspace = cargoWorkspace(metadata(head), "/repo");
	const reach = (base: string | null, after: string | null = cargoLock(head), on: CargoWorkspace = workspace) =>
		names(cargoLockReach(base, after, on));
	expect(reach(null)).toBe("all");
	expect(reach(cargoLock(GRAPH), null)).toBe("all");
	expect(reach("# not toml [")).toBe("all");
	expect(reach(cargoLock(GRAPH).replace("version = 4", "version = 2"))).toBe("all");
	expect(reach(cargoLock(GRAPH).replace("version = 4\n", ""))).toBe("all");
	// Tables besides the packages, such as unused patches.
	expect(reach(cargoLock(GRAPH), cargoLock(head, '\n[[patch.unused]]\nname = "x"\nversion = "1.0.0"\n'))).toBe("all");
	// Two entries under one name, version, and source.
	expect(reach(cargoLock(GRAPH), `${cargoLock(head)}\n[[package]]\nname = "tool"\nversion = "0.1.0"\n`)).toBe("all");
	// A path crate outside the members, which no crate's units name.
	expect(reach(cargoLock(GRAPH), `${cargoLock(head)}\n[[package]]\nname = "vendored"\nversion = "0.1.0"\n`)).toBe(
		"all",
	);
	// A package the metadata never resolved, as when the lockfile and metadata disagree.
	expect(reach(cargoLock(GRAPH), cargoLock(bump(head, "clap", "4.0.2")))).toBe("all");
	// The base's format alone may differ, as from version 3 to 4, which every crate may build differently with.
	expect(reach(cargoLock(GRAPH).replace("version = 4", "version = 3"))).toBe("all");
});

test("unitSelected selects on a lockfile only the units its reach names, and on the root manifest every unit", () => {
	const workspace = cargoWorkspace(metadata(GRAPH), "/repo");
	const task = { paths: null, inputs: [], unitInputs: {}, unitAfter: {}, exclude: [] } as unknown as ManifestTask;
	const lock: LockReach = { kind: "units", names: new Set(["tool"]) };
	const selects = (path: string, reach?: LockReach) =>
		workspace.crates
			.filter((member) => unitSelected(task, [], { kind: "cargo", member, dirs: workspace.dirs }, [path], reach))
			.map(({ name }) => name);
	expect(selects("Cargo.lock", lock)).toEqual(["tool"]);
	expect(selects("Cargo.lock")).toEqual(["app", "core", "tool"]);
	expect(selects("Cargo.toml", lock)).toEqual(["app", "core", "tool"]);
	expect(selects("bun.lock", lock)).toEqual([]);
	// A task naming the lockfile as an input reads it whole.
	const reading = { ...task, inputs: ["Cargo.lock"] } as ManifestTask;
	expect(
		workspace.crates.filter((member) =>
			unitSelected(reading, [], { kind: "cargo", member, dirs: workspace.dirs }, ["Cargo.lock"], lock),
		),
	).toHaveLength(3);
});

test("a Cargo.lock change reaches exactly the crates whose base or head closure holds a changed package", () => {
	// A deterministic generator, so a failure reproduces from its seed.
	let state = 0x2545f491;
	const next = (n: number) => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) % n;
	};
	const some = (from: string[]) => from.filter(() => next(3) === 0);
	const closure = (graph: Graph, name: string): Set<string> => {
		const seen = new Set<string>();
		const visit = (each: string) => {
			if (seen.has(each)) return;
			seen.add(each);
			for (const dep of graph.members[each] ?? graph.registry[each]!.deps) visit(dep);
		};
		visit(name);
		return seen;
	};
	for (let round = 0; round < 300; round++) {
		const registry: Graph["registry"] = {};
		const packages = Array.from({ length: 8 }, (_, at) => `p${at}`);
		packages.forEach((name, at) => {
			registry[name] = { version: `1.0.${next(3)}`, deps: some(packages.slice(0, at)) };
		});
		const members: Graph["members"] = {};
		const crates = ["m0", "m1", "m2", "m3"];
		crates.forEach((name, at) => {
			members[name] = [...some(crates.slice(0, at)), ...some(packages)];
		});
		const base: Graph = { members, registry };
		// One change: a version bump, an edge dropped from a package, or one added to a member.
		let head: Graph;
		const pick = packages[next(packages.length)]!;
		const kind = next(3);
		if (kind === 0) head = bump(base, pick, `2.0.${next(3)}`);
		else if (kind === 1)
			head = {
				...base,
				registry: { ...registry, [pick]: { ...registry[pick]!, deps: registry[pick]!.deps.slice(1) } },
			};
		else {
			const crate = crates[next(crates.length)]!;
			head = { ...base, members: { ...members, [crate]: [...new Set([...members[crate]!, pick])] } };
		}
		// Every package whose entry differs between the two lockfiles, by name.
		const entry = (graph: Graph, name: string) =>
			JSON.stringify(name in graph.members ? graph.members[name] : graph.registry[name]);
		const changed = [...crates, ...packages].filter((name) => entry(base, name) !== entry(head, name));
		const expected = crates
			.filter((crate) => {
				const reached = new Set([...closure(base, crate), ...closure(head, crate)]);
				return changed.some((name) => reached.has(name));
			})
			.sort();
		expect(cargoReach(base, head), `round ${round}`).toEqual(expected);
	}
});

/** A checkout holding `files`, and the paths Git would list. */
function checkout(files: Record<string, string>): { top: string; listed: string[] } {
	const top = tempDir();
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(top, path)), { recursive: true });
		writeFileSync(join(top, path), text);
	}
	return { top, listed: Object.keys(files).sort() };
}

const MEMBERS = {
	"packages/a": { name: "a", dependencies: { "left-pad": "^1.0.0" } },
	"packages/b": { name: "b", dependencies: { a: "workspace:*" }, devDependencies: { vitest: "^5.0.0" } },
	"packages/c": { name: "c", dependencies: { b: "workspace:*" } },
	"packages/d": { name: "d", dependencies: { "is-odd": "^1.0.0" } },
};
const LOCK = {
	"left-pad": { resolution: "left-pad@1.0.0" },
	vitest: { resolution: "vitest@5.0.0", dependencies: { tinyspy: "^2.0.0" } },
	tinyspy: { resolution: "tinyspy@2.0.0" },
	"is-odd": { resolution: "is-odd@1.0.0" },
};

/** Which packages a change from `base`'s files to `head`'s reaches through `bun.lock`. */
function jsReach(
	base: Record<string, string>,
	head: Record<string, string> | null,
	unitInputs: Record<string, string[]> = {},
): string[] | "all" {
	const { top, listed } = checkout(head ?? base);
	const workspace = jsWorkspace(top, listed);
	const task = { inputs: [], unitInputs, unitAfter: {}, exclude: [] };
	return names(
		lockReach(workspace.forTask(task), bunLockBase(top, listed, base["bun.lock"] ?? null)?.forTask(task) ?? null),
	);
}

test("a bun.lock change reaches the packages whose locked closure it changes, through runtime dependents", () => {
	const base = jsFiles(MEMBERS, LOCK);
	expect(jsReach(base, base)).toEqual([]);
	// A runtime dependency reaches its package and those loading it at runtime.
	expect(jsReach(base, jsFiles(MEMBERS, { ...LOCK, "left-pad": { resolution: "left-pad@1.0.1" } }))).toEqual([
		"a",
		"b",
		"c",
	]);
	// A dev-dependency's transitive package reaches only the package declaring it.
	expect(jsReach(base, jsFiles(MEMBERS, { ...LOCK, tinyspy: { resolution: "tinyspy@2.1.0" } }))).toEqual(["b"]);
	expect(jsReach(base, jsFiles(MEMBERS, { ...LOCK, "is-odd": { resolution: "is-odd@1.0.1" } }))).toEqual(["d"]);
	// A nested resolution removed, leaving the hoisted one, reaches the package that resolved the nested one, though
	// no package today resolves an entry that changed.
	const nested = jsFiles(MEMBERS, { ...LOCK, "d/is-odd": { resolution: "is-odd@1.1.0" } });
	expect(jsReach(nested, base)).toEqual(["d"]);
	// A manifest changed with the lockfile resolves through the dependencies the base declared, and leaves the others
	// alone.
	const added = {
		...MEMBERS,
		"packages/d": { name: "d", dependencies: { "is-odd": "^1.0.0", "is-even": "^1.0.0" } },
	};
	expect(jsReach(base, jsFiles(added, { ...LOCK, "is-even": { resolution: "is-even@1.0.0" } }))).toEqual(["d"]);
	// A new workspace package, which the base declared nothing for.
	const more = { ...MEMBERS, "packages/e": { name: "e", dependencies: { "left-pad": "^1.0.0" } } };
	expect(jsReach(base, jsFiles(more, LOCK))).toEqual(["e"]);
});

test("two nested resolutions swapping owners reach the package loading both, though its versions stay the same", () => {
	const members = { "packages/a": { name: "a", dependencies: { foo: "^1.0.0", bar: "^1.0.0" } } };
	const lock = (fooX: string, barX: string) => ({
		foo: { resolution: "foo@1.0.0", dependencies: { x: "*" } },
		bar: { resolution: "bar@1.0.0", dependencies: { x: "*" } },
		"foo/x": { resolution: fooX },
		"bar/x": { resolution: barX },
	});
	const base = jsFiles(members, lock("x@1.0.0", "x@2.0.0"));
	expect(jsReach(base, jsFiles(members, lock("x@2.0.0", "x@1.0.0")))).toEqual(["a"]);
});

test("a bun.lock change reaches every package where its base is missing or unreadable or differs outside its packages", () => {
	const base = jsFiles(MEMBERS, LOCK);
	const head = jsFiles(MEMBERS, { ...LOCK, "is-odd": { resolution: "is-odd@1.0.1" } });
	const without = Object.fromEntries(Object.entries(base).filter(([path]) => path !== "bun.lock"));
	expect(jsReach(without, head)).toBe("all");
	expect(jsReach({ ...base, "bun.lock": "{ not json" }, head)).toBe("all");
	expect(jsReach({ ...base, "bun.lock": '{ "lockfileVersion": 1 }' }, head)).toBe("all");
	const overridden = head["bun.lock"]!.replace(
		'"lockfileVersion": 1,',
		'"lockfileVersion": 1,\n  "overrides": { "x": "1" },',
	);
	expect(overridden).not.toBe(head["bun.lock"]);
	expect(jsReach(base, { ...head, "bun.lock": overridden })).toBe("all");
	const patched = head["bun.lock"]!.replace(
		'"lockfileVersion": 1,',
		'"lockfileVersion": 1,\n  "patchedDependencies": { "is-odd@1.0.1": "patches/is-odd.patch" },',
	);
	expect(jsReach(base, { ...head, "bun.lock": patched })).toBe("all");
	const format = head["bun.lock"]!.replace('"lockfileVersion": 1,', '"lockfileVersion": 2,');
	expect(jsReach(base, { ...head, "bun.lock": format })).toBe("all");
});

test("a dependency removed from a package another reaches only through unit_inputs reaches that one too", () => {
	// docs reads lib's sources, and so loads lib's runtime dependencies, without depending on it or reading its manifest.
	const members = (deps: Record<string, string>) => ({
		"packages/lib": { name: "lib", dependencies: deps },
		"packages/docs": { name: "docs" },
	});
	const base = { ...jsFiles(members({ "left-pad": "^1.0.0" }), LOCK), "packages/lib/src/index.ts": "" };
	const head = { ...jsFiles(members({}), LOCK), "packages/lib/src/index.ts": "" };
	expect(jsReach(base, head, { docs: ["packages/lib/src/**"] })).toEqual(["docs", "lib"]);
	expect(jsReach(base, head)).toEqual(["lib"]);
});

test("a Cargo.lock change reaches a crate whose closure the metadata leaves incomplete", () => {
	// tool declares a path dependency Cargo's metadata lists nowhere, as an optional one a feature enables.
	const incomplete = (graph: Graph) => {
		const output = JSON.parse(metadata(graph)) as { packages: { name: string; dependencies?: unknown[] }[] };
		output.packages.find(({ name }) => name === "tool")!.dependencies = [{ kind: null, path: "/repo/vendored" }];
		return cargoWorkspace(JSON.stringify(output), "/repo");
	};
	const head = bump(GRAPH, "rand", "0.8.5");
	const workspace = incomplete(head);
	expect(workspace.crates.find(({ name }) => name === "tool")!.unlisted).toEqual(["vendored"]);
	expect(names(cargoLockReach(cargoLock(GRAPH), cargoLock(head), workspace))).toEqual(["app", "tool"]);
});
