// imports.json, the files outside its own package and the core the server imports, which nix/server.nix ships as the
// server's only files from those trees: it must match the import graph of every server source, so the package never
// misses a file the server loads nor rebuilds for an edit to one it never loads.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { Glob } from "bun";

const root = join(import.meta.dir, "..", "..", "..");

test("imports.json lists exactly the files the server imports from other trees", async () => {
	const entrypoints = [
		...new Glob("packages/server/{src,dashboards}/**/*.ts").scanSync({ cwd: root, absolute: true }),
	];
	const build = await Bun.build({ entrypoints, target: "bun", metafile: true, throw: false });
	expect(build.success, build.logs.join("\n")).toBe(true);
	const imported = Object.keys(build.metafile?.inputs ?? {})
		.map((input) => relative(root, resolve(input)))
		.filter(
			(path) =>
				!path.split("/").includes("node_modules") &&
				!path.startsWith("packages/server/") &&
				!path.startsWith("packages/core/"),
		)
		.sort();
	expect(imported.length).toBeGreaterThan(0);
	const listed = JSON.parse(readFileSync(join(root, "packages/server/imports.json"), "utf8"));
	expect(listed).toEqual(imported);
});
