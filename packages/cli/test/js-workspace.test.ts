// `workspace = "js"`'s discovery: members, dependency closures, bun.lock packages, and cross-tree reads.
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: source text discovery reads

import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ManifestTask } from "@kixel-ai/quest-core/manifest";
import { jsWorkspace, parseBunLock, undeclaredPath } from "../src/ci/js-workspace";
import { inputFiles, unitSelected, type WorkspaceUnit } from "../src/ci/task-cache";
import { tempDir } from "./fixture";
import { jsFiles } from "./js-fixture";

/** A checkout holding `files`, and the workspace read from all of them. */
function discover(files: Record<string, string>) {
	const top = tempDir();
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(top, path)), { recursive: true });
		writeFileSync(join(top, path), text);
	}
	return jsWorkspace(top, Object.keys(files).sort());
}

/** What a package's sources read outside it, less the configurations that would resolve their imports, if present. */
const sourced = ({ reads }: { reads: string[] }) => reads.filter((path) => !/(?:^|\/)[jt]sconfig\.json$/.test(path));

const base = {
	"packages/a": { name: "@s/a", dependencies: { "left-pad": "1.0.0" } },
	"packages/b": { name: "b", dependencies: { "@s/a": "workspace:*" }, devDependencies: { vitest: "5.0.0" } },
	"packages/c": { name: "c", dependencies: { b: "workspace:*" } },
};
const lock = {
	"left-pad": { resolution: "left-pad@1.0.0" },
	vitest: { resolution: "vitest@5.0.0", dependencies: { tinyspy: "^2.0.0" } },
	tinyspy: { resolution: "tinyspy@2.0.0" },
};

test("bun.lock reads with Bun's trailing commas, and commas inside strings stay", () => {
	expect(parseBunLock('{ "a": [1, "x,]", { "b": "}," },], }\n')).toEqual({ a: [1, "x,]", { b: "}," }] });
	expect(() => parseBunLock('{ "a": 1,, }')).toThrow();
});

test("bun.lock reads as JSON whatever trailing commas, spacing, and escapes Bun writes", () => {
	// A seeded generator, so a failure reproduces.
	let seed = 1;
	const next = (below: number) => {
		seed = (seed * 48271) % 2147483647;
		return seed % below;
	};
	const strings = ["", "a,b", "}],", '\\"', "\\", "line\nbreak", "tab\t", "ü"];
	const value = (depth: number): unknown => {
		const kind = next(depth > 3 ? 3 : 5);
		if (kind === 0) return strings[next(strings.length)];
		if (kind === 1) return next(1000) - 500;
		if (kind === 2) return [null, true, false][next(3)];
		if (kind === 3) return Array.from({ length: next(4) }, () => value(depth + 1));
		return Object.fromEntries(
			Array.from({ length: next(4) }, (_, at) => [`${strings[next(strings.length)]}${at}`, value(depth + 1)]),
		);
	};
	const space = () => [" ", "\n", "\t ", "\r\n  ", ""][next(5)]!;
	/** `item` as Bun may write it: JSON with any spacing between tokens, and a comma after some last items. */
	const write = (item: unknown): string => {
		const trailing = () => (next(2) === 0 ? `,${space()}` : "");
		if (Array.isArray(item))
			return item.length === 0 ? `[${space()}]` : `[${space()}${item.map(write).join(`,${space()}`)}${trailing()}]`;
		if (item !== null && typeof item === "object") {
			const entries = Object.entries(item).map(
				([key, each]) => `${JSON.stringify(key)}${space()}:${space()}${write(each)}`,
			);
			return entries.length === 0 ? `{${space()}}` : `{${space()}${entries.join(`,${space()}`)}${trailing()}}`;
		}
		return JSON.stringify(item);
	};
	for (let round = 0; round < 500; round++) {
		const item = value(0);
		expect(parseBunLock(write(item))).toEqual(item);
	}
});

test("each package's closure holds its workspace dependencies, less their dev-dependencies, and their lock packages", () => {
	const workspace = discover(jsFiles(base, lock));
	const byName = Object.fromEntries(workspace.packages.map((each) => [each.name, each]));
	expect(workspace.packages.map(({ name }) => name)).toEqual(["@s/a", "b", "c"]);
	expect(byName["@s/a"]!.dirs).toEqual(["packages/a"]);
	expect(byName["@s/a"]!.packages).toEqual(["left-pad\0left-pad@1.0.0 sha512-left-pad@1.0.0"]);
	// b's dev-dependency is its own, with what vitest depends on.
	expect(byName.b!.dirs).toEqual(["packages/a", "packages/b"]);
	expect(byName.b!.packages).toEqual([
		"left-pad\0left-pad@1.0.0 sha512-left-pad@1.0.0",
		"tinyspy\0tinyspy@2.0.0 sha512-tinyspy@2.0.0",
		"vitest\0vitest@5.0.0 sha512-vitest@5.0.0",
	]);
	// c loads b and, through it, a, but not b's dev-dependency.
	expect(byName.c!.dirs).toEqual(["packages/a", "packages/b", "packages/c"]);
	expect(byName.c!.packages).toEqual(["left-pad\0left-pad@1.0.0 sha512-left-pad@1.0.0"]);
	expect(byName.c!.local).toEqual(["packages/c/bench"]);
	expect(workspace.dirs).toContain("packages/a/bench");
});

test("a package resolves the version nested under its own name, so bumping it leaves the others alone", () => {
	const members = {
		"packages/a": { name: "a", dependencies: { "left-pad": "1.0.0" } },
		"packages/b": { name: "b", dependencies: { "left-pad": "2.0.0" } },
	};
	const nested = { "left-pad": { resolution: "left-pad@1.0.0" }, "b/left-pad": { resolution: "left-pad@2.0.0" } };
	const [a, b] = discover(jsFiles(members, nested)).packages;
	expect(a!.packages).toEqual(["left-pad\0left-pad@1.0.0 sha512-left-pad@1.0.0"]);
	expect(b!.packages).toEqual(["b/left-pad\0left-pad@2.0.0 sha512-left-pad@2.0.0"]);
});

test("unit_inputs follows only the matching owner's runtime resolutions, scoped to one task", () => {
	const workspace = discover({
		...jsFiles(
			{
				"packages/doc": { name: "doc" },
				"packages/lib": {
					name: "lib",
					dependencies: { util: "workspace:*" },
					devDependencies: { vitest: "5.0.0" },
				},
				"packages/util": { name: "util", dependencies: { "left-pad": "^1" } },
				"packages/app": { name: "app", dependencies: { doc: "workspace:*" } },
			},
			lock,
		),
		"packages/lib/src/index.ts": "",
	});
	const unitInputs = { doc: ["packages/*/src/"] };
	const packages = workspace.forTask({ inputs: [], unitInputs, exclude: [] });
	for (const name of ["doc", "app"]) {
		const resolutions = packages.find((each) => each.name === name)!.packages;
		expect(resolutions.join()).toContain("left-pad@1.0.0");
		expect(resolutions.join()).not.toContain("vitest");
	}
	const excluded = workspace.forTask({ inputs: [], unitInputs, exclude: ["packages/lib/src/"] });
	expect(excluded).toEqual(workspace.packages);
	expect(workspace.packages.find(({ name }) => name === "doc")!.packages).toEqual([]);
});

test("the root package's dependencies, which Bun hoists, are in every package's closure", () => {
	const files = jsFiles(
		{ "packages/a": { name: "a" } },
		{ typescript: { resolution: "typescript@7.0.0" } },
		{
			devDependencies: { typescript: "7.0.0" },
		},
	);
	expect(discover(files).packages[0]!.packages).toEqual(["typescript\0typescript@7.0.0 sha512-typescript@7.0.0"]);
});

test("workspaces list literal directories and globs, and refuse patterns they cannot read", () => {
	const members = { "apps/web": { name: "web" }, "libs/x/y": { name: "y" }, "libs/z": { name: "z" } };
	const files = jsFiles(members, {}, { workspaces: ["apps/web", "libs/**"] });
	expect(discover(files).packages.map(({ dir }) => dir)).toEqual(["apps/web", "libs/x/y", "libs/z"]);
	// A workspace object's packages list, as npm and Yarn write it.
	expect(
		discover(jsFiles(members, {}, { workspaces: { packages: ["apps/*"] } })).packages.map(({ name }) => name),
	).toEqual(["web"]);
	expect(() => discover(jsFiles(members, {}, { workspaces: ["!libs/z"] }))).toThrow("uses a pattern");
	expect(() => discover(jsFiles(members, {}, { workspaces: ["missing"] }))).toThrow(
		"workspace missing has no package.json",
	);
	expect(() => discover(jsFiles(members, {}, { workspaces: ["."] }))).toThrow("is not a directory inside it");
	expect(() => discover({ "package.json": "{}", "bun.lock": "{}" })).toThrow("needs a list of workspaces");
});

test("an uppercase or duplicate package name, or a stale bun.lock, fails discovery", () => {
	expect(() => discover(jsFiles({ "packages/a": { name: "@s/Upper" } }, {}))).toThrow(
		'workspace packages/a\'s package "@s/Upper" is not a valid npm package name',
	);
	expect(() => discover(jsFiles({ "packages/a": { name: "x" }, "packages/b": { name: "x" } }, {}))).toThrow(
		"workspaces packages/a and packages/b both name package x",
	);
	const files = jsFiles(base, lock);
	files["packages/a/package.json"] = JSON.stringify({ name: "@s/a", dependencies: { "left-pad": "1.1.0" } });
	expect(() => discover(files)).toThrow("bun.lock's dependencies of workspace packages/a differ from its package.json");
	const missing = jsFiles(base, { vitest: lock.vitest, tinyspy: lock.tinyspy });
	expect(() => discover(missing)).toThrow("bun.lock has no package left-pad, which @s/a depends on");
	const { "bun.lock": _, ...unlocked } = jsFiles(base, lock);
	expect(() => discover(unlocked)).toThrow("reads bun.lock, which the repository lacks");
});

test("a package reads the files its sources name outside its tree, and the sources those import, transitively", () => {
	const files = {
		...jsFiles(
			{
				"packages/cli": { name: "cli", dependencies: { commander: "1.0.0" } },
				"packages/server": { name: "server" },
				"packages/other": { name: "other" },
			},
			{ commander: { resolution: "commander@1.0.0" } },
		),
		"packages/cli/src/main.ts": 'import { sync } from "../../server/src/sync-tree";\nconst f = "../../../fixtures/";\n',
		"packages/server/src/sync-tree.ts": 'import { hook } from "./webhook";\nexport const sync = hook;\n',
		"packages/server/src/webhook.ts": 'import { x } from "../../../shared/x.js";\nexport const hook = x;\n',
		"packages/server/src/unrelated.ts": "",
		"packages/server/test/bin.test.ts": 'const bin = "../../cli/src/main.ts";\n',
		"packages/other/src/index.ts": 'const ours = "./local";\n',
		"shared/x.js": 'export const x = "../packages/fixtures/data.json";\n',
	};
	const byName = Object.fromEntries(discover(files).packages.map((each) => [each.name, each]));
	expect(sourced(byName.cli!)).toEqual([
		"fixtures",
		"packages/fixtures/data.json",
		"packages/server/src/sync-tree",
		"packages/server/src/sync-tree.ts",
		"packages/server/src/webhook",
		"packages/server/src/webhook.ts",
		"shared/x",
		"shared/x.js",
	]);
	// Only the files it reached, not the server's whole directory.
	expect(byName.cli!.dirs).toEqual(["packages/cli"]);
	// A package whose source it reaches loads its own lock packages, which count for the reader too.
	expect(byName.server!.reads).toContain("packages/cli/src/main.ts");
	expect(byName.server!.packages).toEqual(["commander\0commander@1.0.0 sha512-commander@1.0.0"]);
	expect(sourced(byName.other!)).toEqual([]);

	const task = { paths: null, inputs: [], unitInputs: {}, unitAfter: {}, exclude: [] } as unknown as ManifestTask;
	const unit: WorkspaceUnit = {
		kind: "js",
		member: byName.cli!,
		dirs: ["packages/cli", "packages/server", "packages/other"],
	};
	const selected = (path: string) => unitSelected(task, [], unit, [path]);
	expect(selected("packages/server/src/webhook.ts")).toBe(true);
	expect(selected("shared/x.js")).toBe(true);
	expect(selected("packages/server/src/unrelated.ts")).toBe(false);
	expect(selected("fixtures/case.json")).toBe(true);
	expect(selected("bun.lock")).toBe(true);
	const tree = Object.keys(files).map((path) => ({ path, mode: "100644", oid: path }));
	expect(inputFiles(task, tree, [], unit).map(({ path }) => path)).toEqual([
		"package.json",
		"packages/cli/package.json",
		"packages/cli/src/main.ts",
		"packages/server/src/sync-tree.ts",
		"packages/server/src/webhook.ts",
		"shared/x.js",
	]);
});

test("a dependent reads what its workspace dependencies' sources read outside them, but not their bench/'s", () => {
	const files = {
		...jsFiles(
			{
				"packages/a": { name: "a" },
				"packages/c": { name: "c", dependencies: { a: "workspace:*" } },
			},
			{},
		),
		"packages/a/src/index.ts": 'import { util } from "../../../shared/util.js";\n',
		"packages/a/bench/run.ts": 'import "../../../bench-data/x";\n',
		"shared/util.ts": "export const util = 1;\n",
		"bench-data/x.ts": "",
	};
	const byName = Object.fromEntries(discover(files).packages.map((each) => [each.name, each]));
	// A `.js` specifier loads the TypeScript source.
	expect(sourced(byName.a!)).toEqual([
		"bench-data/x",
		"bench-data/x.ts",
		"shared/util",
		"shared/util.js",
		"shared/util.ts",
	]);
	expect(sourced(byName.c!)).toEqual(["shared/util", "shared/util.js", "shared/util.ts"]);
	// Deleting the TypeScript source still reaches its importers, through the specifier's stem.
	const { "shared/util.ts": _, ...deleted } = files;
	const c = discover(deleted).packages.find(({ name }) => name === "c")!;
	const task = { paths: null, inputs: [], unitInputs: {}, unitAfter: {}, exclude: [] } as unknown as ManifestTask;
	const unit: WorkspaceUnit = { kind: "js", member: c, dirs: ["packages/a", "packages/c"] };
	expect(unitSelected(task, [], unit, ["shared/util.ts"])).toBe(true);
});

test("a package's test entry files, and what only they read, reach no other package, while the helpers beside them do", () => {
	const files = {
		...jsFiles(
			{
				"packages/a": { name: "a" },
				"packages/a/nested": { name: "nested" },
				"packages/b": { name: "b", dependencies: { a: "workspace:*" } },
				"packages/c": { name: "c" },
				"packages/lib": { name: "lib", dependencies: { "left-pad": "1.0.0" } },
			},
			{ "left-pad": { resolution: "left-pad@1.0.0" } },
			{ workspaces: ["packages/*", "packages/a/nested"] },
		),
		"packages/a/src/index.ts": "",
		"packages/a/test/a.test.ts": 'import "../../lib/src/index";\nconst f = "../../../only-a/";\n',
		"packages/a/test/helper.ts": 'import "./deep";\n',
		"packages/a/test/deep.ts": 'import "../../../shared/x";\n',
		"packages/a/nested/n.test.ts": 'const f = "../../../only-nested/";\n',
		"packages/c/test/c.test.ts":
			'import "../../a/test/helper";\nimport "../../a/test/a.test";\nimport "../../a/test/a.test.js";\nconst dir = "../../a/test";\n',
		"packages/lib/src/index.ts": "",
		"scripts/s.test.ts": "",
		"shared/x.ts": 'import "../scripts/s.test";\n',
	};
	const workspace = discover(files);
	const byName = Object.fromEntries(workspace.packages.map((each) => [each.name, each]));
	expect(byName.a!.reads).toContain("only-a");
	expect(byName.a!.reads).toContain("packages/lib/src/index.ts");
	expect(byName.a!.packages).toHaveLength(1);
	expect(byName.a!.reads).not.toContain("only-nested");
	expect(sourced(byName.nested!)).toEqual(["only-nested"]);
	// A helper's own reads outside the package reach its dependents, and an entry file's do not.
	expect(sourced(byName.b!)).toEqual(["scripts/s.test", "scripts/s.test.ts", "shared/x", "shared/x.ts"]);
	expect(byName.b!.packages).toEqual([]);
	expect(byName.c!.reads).toContain("packages/a/test/deep.ts");
	expect(byName.c!.reads).not.toContain("only-a");
	expect(byName.c!.packages).toEqual([]);

	/** The packages that read `path`, agreeing whether it changed or enters the digest. */
	const readers = (path: string, declared: Partial<ManifestTask> = {}) => {
		const task = {
			paths: null,
			inputs: [],
			unitInputs: {},
			unitAfter: {},
			exclude: [],
			...declared,
		} as unknown as ManifestTask;
		return workspace.packages.flatMap((member) => {
			const unit: WorkspaceUnit = { kind: "js", member, dirs: workspace.dirs };
			const digested = inputFiles(task, [{ path, mode: "100644", oid: "" }], [], unit).length > 0;
			expect(unitSelected(task, [], unit, [path])).toBe(digested);
			return digested ? [member.name] : [];
		});
	};
	// c names a's entry file and its directory, which still reach a alone, as does one added or deleted.
	for (const path of ["packages/a/test/a.test.ts", "packages/a/test/new.test.tsx", "packages/a/bench/b.test.ts"])
		expect(readers(path)).toEqual(["a"]);
	expect(readers("packages/a/nested/n.test.ts")).toEqual(["nested"]);
	for (const path of ["packages/a/test/helper.ts", "packages/a/test/deep.ts", "packages/a/test/fixture/data.json"])
		expect(readers(path)).toEqual(["a", "b", "c"]);
	// No package owns a file outside them all, whatever its name.
	expect(readers("scripts/s.test.ts")).toEqual(["a", "b", "c"]);
	// A declared glob is the exception, which b inherits as a dependent and c through the helper it reads.
	expect(readers("packages/a/test/a.test.ts", { inputs: ["packages/a/test/"] })).toHaveLength(5);
	expect(readers("packages/a/test/a.test.ts", { unitInputs: { c: ["packages/a/test/*.test.ts"] } })).toEqual([
		"a",
		"c",
	]);
	expect(readers("packages/a/test/a.test.ts", { unitInputs: { a: ["packages/a/test/"] } })).toEqual(["a", "b", "c"]);
});

test("a workspace: path spec links the package it names, under an alias", () => {
	const files = jsFiles(
		{
			"packages/ui-kit": { name: "ui-kit" },
			"packages/app": { name: "app", dependencies: { ui: "workspace:../ui-kit" } },
		},
		{},
	);
	const app = discover(files).packages.find(({ name }) => name === "app")!;
	expect(app.dirs).toEqual(["packages/app", "packages/ui-kit"]);
});

test("a glob skips an unnamed manifest, such as a fixture's, and an unscoped uppercase name is refused", () => {
	const files = {
		...jsFiles({ "packages/a": { name: "a" } }, {}),
		"packages/fixture/package.json": '{"type":"module"}',
	};
	expect(discover(files).packages.map(({ name }) => name)).toEqual(["a"]);
	expect(() => discover(jsFiles({ "packages/a": { name: "Utils" } }, {}))).toThrow(
		'workspace packages/a\'s package "Utils" is not a valid npm package name',
	);
});

test("a git lock entry's dependencies, which it lists before its hash, join the closure", () => {
	const files = jsFiles(
		{ "packages/a": { name: "a", dependencies: { foo: "github:org/foo" } } },
		{ lodash: { resolution: "lodash@4.0.0" } },
	);
	const lock = parseBunLock(files["bun.lock"]!) as { packages: Record<string, unknown> };
	lock.packages.foo = ["foo@github:org/foo#abc", { dependencies: { lodash: "^4" } }, "org-foo-abc"];
	files["bun.lock"] = JSON.stringify(lock);
	expect(discover(files).packages[0]!.packages).toEqual([
		"foo\0foo@github:org/foo#abc org-foo-abc",
		"lodash\0lodash@4.0.0 sha512-lodash@4.0.0",
	]);
});

/** The discovered package `name`, with `files` beside the workspace's manifests. */
const discovered = (members: Parameters<typeof jsFiles>[0], files: Record<string, string>, name = "a") =>
	discover({ ...jsFiles(members, {}), ...files }).packages.find((each) => each.name === name)!;
const pair = { "packages/a": { name: "a" }, "packages/b": { name: "b" } };

test("an import resolves through the nearest enclosing tsconfig, and every file deciding it is read", () => {
	const source = { "packages/a/a.test.ts": 'import { v } from "@shared/value";', "shared/src/value.ts": "" };
	const paths = (target: string) => JSON.stringify({ compilerOptions: { paths: { "@shared/*": [target] } } });
	// The root's own, for a package without one, and one it extends.
	expect(sourced(discovered(pair, { ...source, "tsconfig.json": paths("./shared/src/*") }))).toContain(
		"shared/src/value.ts",
	);
	const extended = discovered(pair, {
		...source,
		"tsconfig.json": '{ /* JSONC */ "extends": ["./config/base"], }',
		"config/base.json": paths("../shared/src/*"),
	});
	expect(extended.reads).toContain("config/base.json");
	expect(extended.reads).toContain("shared/src/value.ts");
	// A nearer one hides the root's, as Bun resolves, and adding one would.
	const hidden = discovered(pair, {
		...source,
		"tsconfig.json": paths("./shared/src/*"),
		"packages/tsconfig.json": "{}",
	});
	expect(hidden.reads).toContain("packages/tsconfig.json");
	expect(hidden.reads).not.toContain("shared/src/value.ts");
	expect(discovered(pair, source).reads).toContain("packages/tsconfig.json");
	// A base URL, `${configDir}`, and each of several targets.
	const based = JSON.stringify({
		compilerOptions: {
			baseUrl: "../shared",
			paths: { "@shared/*": ["./missing/*", "$" + "{configDir}/shared/src/*"] },
		},
	});
	const { reads } = discovered(pair, {
		...source,
		"tsconfig.json": '{"extends":"./config/base.json"}',
		"config/base.json": based,
	});
	// A base URL's file may have a name no package could.
	for (const specifier of ["@env", "@env/x", "env:x", "plain"])
		expect(
			discovered(pair, {
				"packages/a/a.test.ts": `import "${specifier}";`,
				"tsconfig.json": '{"compilerOptions":{"baseUrl":"shared"}}',
				[`shared/${specifier.replace(":", "-")}.ts`]: "",
			}).reads,
		).toContain(`shared/${specifier}`);
	expect(reads).toContain("shared/missing/value");
	expect(reads).toContain("shared/src/value");
});

test("an extended configuration is a file, even beside a directory of its name", () => {
	const { reads } = discovered(pair, {
		"packages/a/a.test.ts": 'import "@shared/value";',
		"tsconfig.json": '{"extends":"./config"}',
		"config.json": '{"compilerOptions":{"paths":{"@shared/*":["./shared/*"]}}}',
		"config/other.json": "",
		"shared/value.ts": "",
	});
	expect(reads).toContain("shared/value.ts");
});

test("an import computed through an alias or a directory reads every source there and what those import", () => {
	const files = {
		"tsconfig.json":
			'{"compilerOptions":{"paths":{"@shared/*":["./shared/*/index.ts"],"@shared-*":["./shared/*/index.ts"],"@all/*":["./packages/*/src"]}}}',
		"packages/a/package.json": '{"name":"a","imports":{"#plugin/*":"./plugins/*.ts","#bee/*":"b/*"}}',
		"shared/x/index.ts": 'import "../../deep/value";',
		"deep/value.ts": "",
		"plugins/x.ts": 'import "b";',
		"plugins/x.test.ts": "",
	};
	const from = (text: string) => discovered(pair, { ...files, "packages/a/a.test.ts": text });
	for (const text of [
		'import("@shared/" + name);',
		"import(`@shared/${name}`);",
		"require(`@shared/x/${name}`);",
		"import(`@shared-${name}`);",
	])
		expect(from(text).reads).toContain("deep/value.ts");
	const plugins = from("import(join(import.meta.dir, '../../plugins', name));");
	expect(plugins.reads).toContain("plugins/x.ts");
	expect(plugins.dirs).toEqual(["packages/a", "packages/b"]);
	// The target's package, and a member the specifier may name undeclared.
	expect(from("import(`#bee/${name}`);").dirs).toEqual(["packages/a", "packages/b"]);
	expect(from("import(`b/${name}`);").dirs).toEqual(["packages/a", "packages/b"]);
	// An alias that may lead into any package is like any other path above this one.
	expect(from("import(`@all/${name}`);").computed).toMatchObject([{ line: 1, under: "packages" }]);
});

test("an import computed through an alias that climbs with .. may lead anywhere, or to the directory a literal .. names", () => {
	const files = {
		"tsconfig.json": '{"compilerOptions":{"baseUrl":"./lib","paths":{"@shared/*":["../shared/*"]}}}',
		"packages/a/package.json": '{"name":"a","imports":{"#plugin/*":"./plugins/*.ts"}}',
		"packages/a/plugins/x.ts": "",
		"shared/deep/x.ts": "",
		"shared/value.ts": "",
		"lib/deep/x.ts": "",
		"lib/value.ts": "",
		"other/value.ts": "",
	};
	const from = (specifier: string) =>
		discovered(pair, { ...files, "packages/a/a.test.ts": `\nawait import(${specifier});` });
	const anywhere = { file: "packages/a/a.test.ts", line: 2, under: "", owner: { name: "a", dir: "packages/a" } };
	for (const specifier of [
		"`@shared/${name}/../other/value`",
		"`@shared/${name}/x/../../../other/value`",
		"`@shared/${first}/${second}/../../other/value`",
		"`#plugin/${name}/../../../other/value`",
		"`deep/${name}/../../value`",
		"`b/${name}/../../other/value`",
		// A literal climb out of the alias's own directory.
		"`@shared/..${name}`",
		"`@shared/deep/../..${name}`",
		"`#plugin/../../..${name}`",
		"`deep/../..${name}`",
	])
		expect([specifier, from(specifier).computed]).toEqual([specifier, expect.arrayContaining([anywhere])]);
	// One that stays below the root names the directory it climbs to.
	for (const [specifier, reached] of [
		["`@shared/deep/..${name}`", "shared/value.ts"],
		["`deep/..${name}`", "lib/value.ts"],
	] as const) {
		const { computed, reads } = from(specifier);
		expect([specifier, computed, reads.includes(reached)]).toEqual([specifier, [], true]);
	}
});

test("a tsconfig extending a package follows a workspace member's, and leaves an installed one to bun.lock", () => {
	const members = {
		"packages/a": { name: "a", devDependencies: { "@s/config": "workspace:*", "@tsconfig/bun": "1.0.0" } },
		"packages/config": { name: "@s/config" },
	};
	const files = (base: string) => ({
		...jsFiles(members, { "@tsconfig/bun": { resolution: "@tsconfig/bun@1.0.0" } }),
		"packages/a/tsconfig.json": JSON.stringify({ extends: base }),
		"packages/a/a.test.ts": 'import "@shared/value";',
		"packages/config/base.json": '{"compilerOptions":{"paths":{"@shared/*":["../../shared/*"]}}}',
		"shared/value.ts": "",
	});
	const member = discover(files("@s/config/base.json")).packages.find(({ name }) => name === "a")!;
	expect(member.reads).toContain("shared/value.ts");
	const installed = discover(files("@tsconfig/bun/tsconfig.json")).packages.find(({ name }) => name === "a")!;
	expect([installed.computed, installed.unlisted]).toEqual([[], []]);
	expect(installed.packages.join()).toContain("@tsconfig/bun@1.0.0");
});

test("a # import leads to each target its package maps, and an undeclared package import to the member or lock entry", () => {
	const files = {
		...jsFiles(pair, { "left-pad": { resolution: "left-pad@1.0.0" } }),
		"packages/a/a.test.ts": 'import "../../shared/entry";',
		"shared/package.json": '{"imports":{"#lib/*":{"bun":"./bun/*.ts","default":"./node/*.ts"},"#pad":"left-pad"}}',
		"shared/entry.ts": 'import "#lib/x";\nimport "#pad";\nimport type { B } from "b/types";',
		"shared/bun/x.ts": "",
	};
	const a = discover(files).packages.find(({ name }) => name === "a")!;
	expect(sourced(a)).toEqual([
		"shared/bun/x.ts",
		"shared/entry",
		"shared/entry.ts",
		"shared/node/x.ts",
		"shared/package.json",
	]);
	expect(a.dirs).toEqual(["packages/a", "packages/b"]);
	expect(a.packages.join()).toContain("left-pad@1.0.0");
});

test("a file: dependency is read wherever the walk meets it, and refuses a digest where Git lists none of it", () => {
	const members = {
		"packages/a": { name: "a" },
		"packages/b": { name: "b", dependencies: { c: "file:../../vendor/c", l: "link:../../vendor/l" } },
		"packages/d": { name: "d", dependencies: { b: "workspace:b@*" } },
	};
	const files: Record<string, string> = {
		...jsFiles(members, {}),
		// It reaches one of b's files without depending on b, where d depends on all of it.
		"packages/a/a.test.ts": 'import "../b/src/helper";',
		"packages/b/src/helper.ts": 'import "c";',
		"vendor/c/index.js": "",
		"vendor/e/index.js": "",
		"vendor/l/index.js": "",
	};
	const lock = parseBunLock(files["bun.lock"]!) as { packages: Record<string, unknown> };
	lock.packages["b/c"] = ["c@file:vendor/c", { dependencies: { e: "file:../e" } }];
	lock.packages["b/c/e"] = ["e@file:vendor/e", {}];
	lock.packages["b/l"] = ["l@link:../../vendor/l", {}];
	files["bun.lock"] = JSON.stringify(lock);
	for (const name of ["a", "b", "d"]) {
		const { reads, unlisted } = discover(files).packages.find((each) => each.name === name)!;
		expect([name, reads.filter((path) => path.startsWith("vendor/")), unlisted]).toEqual([
			name,
			["vendor/c", "vendor/e", "vendor/l"],
			[],
		]);
	}
	const { "vendor/c/index.js": _, ...absent } = files;
	expect(discover(absent).packages.find(({ name }) => name === "a")!.unlisted).toEqual(["vendor/c"]);
});

test("declared sources are followed like ones a literal names", () => {
	const workspace = discover({
		...jsFiles({ ...pair, "packages/c": { name: "c", dependencies: { a: "workspace:*" } } }, {}),
		"scripts/run.ts": 'import "./lib";\nimport "b";',
		"scripts/lib.ts": "",
	});
	const packages = workspace.forTask({ inputs: [], unitInputs: { a: ["scripts/run.ts"] }, exclude: [] });
	for (const [name, follows] of [
		["a", true],
		["b", false],
		["c", true],
	] as const) {
		const { reads, dirs } = packages.find((each) => each.name === name)!;
		expect([name, reads.includes("scripts/lib.ts"), dirs.includes("packages/b")]).toEqual([
			name,
			follows,
			follows || name === "b",
		]);
	}
});

test("a path computed above its package is refused until the unit or its task declares a file there", () => {
	const files = {
		...jsFiles({ ...pair, "packages/c": { name: "c", dependencies: { a: "workspace:*" } } }, {}),
		"packages/a/src/read.ts": '// Any file.\nreadFileSync(join(import.meta.dir, "../../..", name));',
		"packages/a/own.json": "",
		"packages/b/b.test.ts": 'readdirSync(join(import.meta.dir, ".."));',
		"docs/x.md": "",
	};
	const workspace = discover(files);
	const tree = Object.keys(files).map((path) => ({ path, mode: "100644", oid: path }));
	const refusals = (declared: Partial<ManifestTask>) => {
		const task = {
			name: "test",
			kind: "tests",
			inputs: [],
			unitInputs: {},
			exclude: [],
			...declared,
		} as unknown as ManifestTask;
		return Object.fromEntries(
			workspace.forTask(task).flatMap((each) => {
				const reason = undeclaredPath(task, each, tree);
				return reason === null ? [] : [[each.name, reason]];
			}),
		);
	};
	expect(refusals({})).toEqual({
		a: 'packages/a/src/read.ts:2 builds a path under the repository root at run time; list what it reads under [tests.test.unit_inputs] as "a" = [...], or write it as one relative literal',
		b: 'packages/b/b.test.ts:1 builds a path under packages/ at run time; list what it reads under [tests.test.unit_inputs] as "b" = [...], or write it as one relative literal',
		c: 'packages/a/src/read.ts:2 builds a path under the repository root at run time; list what it reads under [tests.test.unit_inputs] as "c" = [...], or write it as one relative literal',
	});
	// A declaration on the source's package covers its dependents, and one on a dependent only itself.
	expect(Object.keys(refusals({ unitInputs: { a: ["docs/"] } }))).toEqual(["b"]);
	expect(Object.keys(refusals({ unitInputs: { c: ["docs/"] } }))).toEqual(["a", "b"]);
	// It must name a file the path can reach and the package does not hold.
	expect(Object.keys(refusals({ inputs: ["docs/"] }))).toEqual(["b"]);
	expect(Object.keys(refusals({ inputs: ["packages/c/"] }))).toEqual(["c"]);
	expect(Object.keys(refusals({ unitInputs: { a: ["packages/a/own.json"] } }))).toEqual(["a", "b", "c"]);
	expect(Object.keys(refusals({ unitInputs: { a: ["missing/"] } }))).toEqual(["a", "b", "c"]);
	expect(Object.keys(refusals({ inputs: ["docs/"], exclude: ["docs/"] }))).toEqual(["a", "b", "c"]);
});
