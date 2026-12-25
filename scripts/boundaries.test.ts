// A workspace package reaches the others only by name, through the `exports` and dependencies their manifests declare,
// never by a relative import that leaves its own directory. TypeScript parses the sources that hold a string climbing
// far enough, since Bun's import scanner drops type-only imports and a text search alone would match the imports in
// tests' fixture strings.

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isStringLiteralLikeNode } from "typescript/ast/is";
import { API } from "typescript/async";
import { createFileSystem } from "typescript/fs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SOURCE = /\.[cm]?[jt]sx?$/;

/** An escape sequence spelling a `.` or `/`, which hides a climb from the text. */
const HIDDEN = /\\(?:x2|u002|u\{0*2)[ef]/i;

/** A quote opening a string that starts with `.`, as every relative specifier does. */
const OPENING = /["'`](?=\\?\.)/g;

/** What may stand before a specifier: its keyword, or a comment between the two. */
const INTRODUCED = /(?:(?:from|import|require)\s*\(?|\*\/\s*\(?|\/\/.*)\s*$/;

/**
 * Whether `text`, the source at `path`, may import a relative path outside its `<group>/<name>/`: whether any string
 * that could be a specifier holds a `..` for each directory between them, plus one. It never misses an import, but also
 * takes some in fixture strings and comments.
 */
function mayEscape(path: string, text: string): boolean {
	// Most sources hold none, so this spares them the scan.
	if (HIDDEN.test(text)) return true;
	if (!text.includes("..") && !text.includes("\\.")) return false;
	const climbs = path.split("/").length - 2;
	for (const { 0: quote, index } of text.matchAll(OPENING)) {
		const line = text.indexOf("\n", index);
		const close = text.indexOf(quote, index + 1);
		const end = Math.min(line < 0 ? text.length : line, close < 0 ? text.length : close);
		if (text.slice(index, end).replaceAll("\\", "").split("..").length <= climbs) continue;
		if (INTRODUCED.test(text.slice(Math.max(0, index - 1000), index))) return true;
	}
	return false;
}

/** Every relative import in `files`, sources by path from the repository root, that leaves its `<group>/<name>/`. */
async function escapes(files: Record<string, string>): Promise<string[]> {
	const paths = Object.keys(files);
	const compilerOptions = { allowJs: true, noLib: true, noResolve: true, types: [] };
	const api = new API({ cwd: "/repo" });
	try {
		const snapshot = await api.createSnapshot({
			fileSystem: createFileSystem(paths.map((path) => [`/repo/${path}`, files[path]!])),
			createPrograms: [{ rootFiles: paths.map((path) => `/repo/${path}`), compilerOptions }],
		});
		const [program] = snapshot.operation.createdPrograms;
		const found = await Promise.all(
			paths.map(async (path) => {
				const source = await program.getSourceFile(`/repo/${path}`);
				if (!source) throw new Error(`TypeScript did not parse ${path}`);
				const own = `${path.split("/").slice(0, 2).join("/")}/`;
				return source.imports
					.filter(isStringLiteralLikeNode)
					.filter(
						({ text }) => /^\.\.?(\/|$)/.test(text) && !`${posix.join(posix.dirname(path), text)}/`.startsWith(own),
					)
					.map(({ text }) => `${path}: ${text}`);
			}),
		);
		return found.flat();
	} finally {
		await api.close();
	}
}

/** Each form an import takes, around its quoted specifier. */
const FORMS: Record<string, (specifier: string) => string> = {
	static: (specifier) => `import { b } from ${specifier};`,
	minified: (specifier) => `import{b}from${specifier};`,
	"side effect": (specifier) => `import ${specifier};`,
	type: (specifier) => `import type { B } from ${specifier};`,
	"re-export": (specifier) => `export * from ${specifier};`,
	"type re-export": (specifier) => `export type { B } from ${specifier};`,
	dynamic: (specifier) => `const b = import(${specifier});`,
	"dynamic, on its own line": (specifier) => `const b = await import(\n\t${specifier}\n);`,
	"import type": (specifier) => `type B = import(${specifier}).B;`,
	"import require": (specifier) => `import b = require(${specifier});`,
	"after a block comment": (specifier) => `import { b } from /* the other package */ ${specifier};`,
	"after a line comment": (specifier) => `import { b } from // the other package\n\t${specifier};`,
	"after a comment in a call": (specifier) => `const b = import(/* the other package */ ${specifier});`,
	"after other strings": (specifier) => `const own = "./a" + '../a'; import b from ${specifier};`,
};

/** Specifiers, as source text and as read, that leave `packages/a/` from `packages/a/src/a.ts`. */
const LEAVING = [
	['"../../b/src/b"', "../../b/src/b"],
	["'../../b/src/b'", "../../b/src/b"],
	['"../.."', "../.."],
	['"./../../b"', "./../../b"],
	['"../src/../../b"', "../src/../../b"],
	['"..//..//b"', "..//..//b"],
	[String.raw`"\.\./\.\./b"`, "../../b"],
	[String.raw`"..\/..\/b"`, "../../b"],
	[String.raw`"\x2e./\u002e./b"`, "../../b"],
	[String.raw`"..\u{2f}..\u{02F}b"`, "../../b"],
] as const;

/** Specifiers as source text that stay inside it. */
const STAYING = ['"."', '".."', '"./b"', '"../package.json"', '"../src/../test/a"', '"@kixel-ai/quest-b/b"', '"..."'];

/** Files whose every relative import leaves its package. */
const ESCAPING = {
	// A dynamic import takes a template literal, JavaScript a bare require, and a file outside `src/` needs fewer climbs.
	"packages/a/src/template.ts": "const b = import(`../../b/src/b`);",
	"packages/a/src/require.cjs": 'const b = require("../../b/src/b");',
	"packages/a/config.ts": 'import "../b/config";',
	"packages/a/src/deep/a.ts": 'import "../../../b/src/b";',
	// A sibling whose name starts with this package's is another package, and so is the repository around it.
	"packages/a/src/sibling.ts": 'import "../../a-b/src/b";',
	"packages/a/src/root.ts": 'import "../../../scripts/shell";',
};

/** Files with no such import, though some name one, in strings and comments included. */
const ALLOWED = {
	"packages/a/src/deep/own.ts": 'import own from "../../package.json";',
	"packages/a/src/deep/fixture.ts": `const fixture = 'import { b } from "../../../b/src/b";';`,
	"packages/a/src/comment.ts": '// import "../../b/src/b";',
	"packages/a/src/join.ts": 'const path = join(".", "../../b/src/b");',
};

test("the pre-filter keeps every import that leaves its package", () => {
	for (const [form, source] of Object.entries(FORMS))
		for (const [specifier] of LEAVING)
			expect(mayEscape("packages/a/src/a.ts", source(specifier)), `${form}: ${specifier}`).toBe(true);
	for (const [path, text] of Object.entries(ESCAPING)) expect(mayEscape(path, text), path).toBe(true);
	for (const path of ["packages/a/src/deep/own.ts", "packages/a/src/join.ts"] as const)
		expect(mayEscape(path, ALLOWED[path]), path).toBe(false);
});

/** Every file above, with each form's specifiers in one. */
const CASES: Record<string, string> = {
	...Object.fromEntries(
		Object.entries(FORMS).map(([form, source]) => [
			`packages/a/src/form ${form}.ts`,
			[...LEAVING.map(([specifier]) => specifier), ...STAYING].map(source).join("\n"),
		]),
	),
	...ESCAPING,
	...ALLOWED,
};

/** What `escapes` finds in `CASES`. */
const FOUND = [
	...Object.keys(FORMS).flatMap((form) => LEAVING.map(([, text]) => `packages/a/src/form ${form}.ts: ${text}`)),
	...Object.entries(ESCAPING).map(([path, text]) => `${path}: ${/["`](.*)["`]/.exec(text)![1]}`),
];

// The cases above go through the same parse as the workspace, since starting TypeScript takes most of the time.
test("no workspace package imports a relative path outside its own directory, and every form of such an import is found", async () => {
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
	const sources = listed.map((path) => [path, readFileSync(resolve(ROOT, path), "utf8")] as const);
	const suspects = Object.fromEntries(sources.filter(([path, text]) => mayEscape(path, text)));
	expect(Object.keys(CASES).filter((path) => path in suspects)).toEqual([]);
	expect(await escapes({ ...CASES, ...suspects })).toEqual(FOUND);
});

/** The packages each of these may depend on, through any chain and for its tests too, but those every suite loads. */
const REACHES: Record<string, string[]> = {
	manifest: ["core", "protocol"],
	local: ["core", "github", "manifest", "protocol"],
	land: ["core", "github", "local", "manifest", "protocol"],
	server: ["core", "github", "protocol"],
};

test("a quest.toml parser edit cannot reach the server, nor a CLI edit the merge queue", () => {
	const PREFIX = "@kixel-ai/quest-";
	const direct = (name: string) => {
		const manifest = JSON.parse(readFileSync(resolve(ROOT, "packages", name, "package.json"), "utf8")) as Record<
			"dependencies" | "devDependencies",
			Record<string, string> | undefined
		>;
		return Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })
			.filter((dependency) => dependency.startsWith(PREFIX))
			.map((dependency) => dependency.slice(PREFIX.length));
	};
	for (const [name, allowed] of Object.entries(REACHES)) {
		const reached = new Set<string>([name]);
		for (const each of reached) for (const dependency of direct(each)) reached.add(dependency);
		reached.delete(name);
		reached.delete("test-support");
		expect([...reached].sort(), name).toEqual(allowed);
	}
});
