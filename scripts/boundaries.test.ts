// A workspace package reaches the others only by name, through the `exports` and dependencies their manifests declare,
// never by a relative import that leaves its own directory. TypeScript parses the sources, since Bun's import scanner
// drops type-only imports and a text search would match the imports in tests' fixture strings.

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isStringLiteralLikeNode } from "typescript/unstable/ast/is";
import { API } from "typescript/unstable/async";
import { createVirtualFileSystem } from "typescript/unstable/fs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SOURCE = /\.[cm]?[jt]sx?$/;

/** Every relative import in `files`, sources by path from the repository root, that leaves its `<group>/<name>/`. */
async function escapes(files: Record<string, string>): Promise<string[]> {
	const paths = Object.keys(files);
	const config = "/repo/tsconfig.json";
	const compilerOptions = { allowJs: true, noLib: true, noResolve: true, types: [] };
	const api = new API({
		cwd: "/repo",
		fs: createVirtualFileSystem({
			[config]: JSON.stringify({ compilerOptions, files: paths }),
			...Object.fromEntries(paths.map((path) => [`/repo/${path}`, files[path]!])),
		}),
	});
	try {
		const snapshot = await api.updateSnapshot({ openProjects: [config] });
		const program = snapshot.getProject(config)!.program;
		const found: string[] = [];
		for (const path of paths) {
			const source = await program.getSourceFile(`/repo/${path}`);
			if (!source) throw new Error(`TypeScript did not parse ${path}`);
			const own = `${path.split("/").slice(0, 2).join("/")}/`;
			for (const { text } of source.imports.filter(isStringLiteralLikeNode))
				if (/^\.\.?(\/|$)/.test(text) && !`${posix.join(posix.dirname(path), text)}/`.startsWith(own))
					found.push(`${path}: ${text}`);
		}
		return found;
	} finally {
		await api.close();
	}
}

test("no workspace package imports a relative path outside its own directory", async () => {
	const { workspaces } = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")) as { workspaces: string[] };
	// The two-segment form `escapes` takes a package's directory from, as a directory or a glob of them.
	for (const pattern of workspaces) expect(pattern).toMatch(/^[^/*]+\/(\*|[^/*]+)$/);
	// The cache Worker installs from its own lockfile, outside the workspace, but keeps the same boundary.
	const patterns = [...workspaces, "packages/cache"];
	// Every other package is a workspace, so a new one cannot go unscanned.
	const manifests = execFileSync(
		"git",
		["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ":(glob)packages/*/package.json"],
		{ cwd: ROOT, encoding: "utf8" },
	)
		.split("\0")
		.filter((path) => path !== "" && existsSync(resolve(ROOT, path)));
	expect(patterns).toEqual(expect.arrayContaining(manifests.map((path) => posix.dirname(path))));
	const listed = execFileSync(
		"git",
		["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...patterns],
		{ cwd: ROOT, encoding: "utf8" },
	)
		.split("\0")
		// A file deleted but not yet staged is still listed.
		.filter((path) => SOURCE.test(path) && existsSync(resolve(ROOT, path)));
	for (const pattern of patterns)
		expect(listed.some((path) => path.startsWith(`${pattern.replace(/\/\*$/, "")}/`))).toBe(true);
	expect(
		await escapes(Object.fromEntries(listed.map((path) => [path, readFileSync(resolve(ROOT, path), "utf8")]))),
	).toEqual([]);
});

test.each([
	["a static import", 'import { b } from "../../b/src/b";'],
	["a side-effect import", 'import "../../b/src/b";'],
	["a type-only import", 'import type { B } from "../../b/src/b";'],
	["a re-export", 'export * from "../../b/src/b";'],
	["a type-only re-export", 'export type { B } from "../../b/src/b";'],
	["a dynamic import", 'const b = import("../../b/src/b");'],
	["an import type", 'type B = import("../../b/src/b").B;'],
])("%s of another package is found", async (_, text) => {
	expect(await escapes({ "packages/a/src/a.ts": text })).toEqual(["packages/a/src/a.ts: ../../b/src/b"]);
});

test("a package's own files, other packages by name, and imports in strings are allowed", async () => {
	expect(
		await escapes({
			"packages/a/src/deep/a.ts": [
				'import own from "../../package.json";',
				'import { b } from "@kixel-ai/quest-b/b";',
				`const fixture = 'import { b } from "../../../b/src/b";';`,
			].join("\n"),
			// A sibling whose name starts with this package's is another package, and so is the repository around it.
			"packages/a/src/a.ts": 'import "../../a-b/src/b";\nimport "../../../scripts/shell";',
			"packages/a/test/a.js": 'import "../../b/src/b";',
		}),
	).toEqual([
		"packages/a/src/a.ts: ../../a-b/src/b",
		"packages/a/src/a.ts: ../../../scripts/shell",
		"packages/a/test/a.js: ../../b/src/b",
	]);
});
