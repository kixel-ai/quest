// What one source names: its specifiers, and the paths it builds from its own location.

// biome-ignore-all lint/suspicious/noTemplateCurlyInString: source text the reader parses

import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { jsSource } from "../src/ci/js-source";

const FILE = "packages/a/test/x.test.ts";
const specifiers = (text: string, file = FILE) => jsSource(file, text).specifiers.sort();
const built = (text: string, file = FILE) => jsSource(file, text).built.map(({ path }) => path);

test("every form of import names its specifier, types alone and unused ones included", () => {
	expect(
		specifiers(
			[
				'import type { A } from "type-only";',
				'import { type B } from "inline-type";',
				'import type C from "default-type";',
				'export type { E } from "type-reexport";',
				'import { unused } from "unused";',
				'import "side-effect";',
				'export * from "reexport";',
				'const a = require("required");',
				'const b = await import("dynamic");',
				"const c = await import(`template`);",
				'const d = require.resolve("resolved");',
				'const e = import.meta.resolve("meta-resolved");',
				'mock.module("mocked", () => ({}));',
				'if (false) await import("dead");',
				'// import "comment";',
			].join("\n"),
		),
	).toEqual(
		[
			"type-only",
			"inline-type",
			"default-type",
			"type-reexport",
			"unused",
			"side-effect",
			"reexport",
			"required",
			"dynamic",
			"template",
			"resolved",
			"meta-resolved",
			"mocked",
			"dead",
		].sort(),
	);
	// A source Bun cannot parse still names what its statements do.
	expect(specifiers('import { a } from "b";\nconst = ;')).toEqual(["b"]);
	expect(specifiers('import { a } from "b";\nconst x = <p>don\'t {a}</p>;', "packages/a/x.tsx")).toContain("b");
});

/** Each way a source spells its own directory. */
const DIRECTORIES = [
	"import.meta.dir",
	"import.meta.dirname",
	"__dirname",
	"dirname(import.meta.path)",
	"path.dirname(fileURLToPath(import.meta.url))",
	'fileURLToPath(new URL(".", import.meta.url))',
];

test("a path built from the module's location leads where its literals say, however it is spelled", () => {
	for (const dir of DIRECTORIES) {
		for (const exact of [
			`join(${dir}, "../../../shared/x.json")`,
			`path.resolve(${dir}, "..", "..", '..', "shared", \`x.json\`,)`,
			`\`\${${dir}}/../../../shared/x.json\``,
			`${dir} + "/../../../shared/x.json"`,
			`join(join(${dir}, ".."), "../../shared/x.json")`,
			`join(${dir}, "..\\\\..\\\\..\\\\shared\\\\x.json")`,
		])
			expect([exact, built(`readFileSync(${exact});`)]).toEqual([exact, ["shared/x.json"]]);
		// The directory the rest lies under, once a part is known only at run time.
		for (const open of [
			`join(${dir}, "../../../shared", name)`,
			`\`\${${dir}}/../../../shared/\${name}.json\``,
			`\`\${${dir}}/../../../shared/pre-\${name}\``,
			`${dir} + "/../../../shared/" + name`,
			`join(${dir}, "../../../shared/*.json")`,
			`join(${dir}, "../../../shared", name, "fixed.json")`,
		])
			expect([open, built(`readFileSync(${open});`)]).toEqual([open, ["shared"]]);
		for (const root of [
			`join(${dir}, "../../..")`,
			`join(${dir}, "../../..", name)`,
			`join(${dir}, "..", "..", "..", name, "x.json")`,
			`\`\${${dir}}/../../../\${name}\``,
			`join(${dir}, sub, "../../..", name)`,
			`join(${dir}, deep ? "../../.." : ".", name)`,
			`resolve(process.env.ROOT ?? ${dir}, "../../..")`,
			`join(${dir}, "../../..")!.toString()`,
		])
			expect([root, built(`const root = ${root};`)]).toEqual([root, ["."]]);
	}
	expect(built('new URL("../../../shared/x.json", import.meta.url)')).toEqual(["shared/x.json"]);
	expect(built("new URL(`../../../shared/${name}`, import.meta.url)")).toEqual(["shared"]);
	// A URL to a parent is its directory's own.
	for (const parent of ["..", "../"])
		expect(
			built(`const base = new URL("${parent}", import.meta.url);\nread(new URL("../shared/x.json", base));`),
		).toEqual(["packages/shared/x.json", "packages/a"]);
	expect(built('await import("../../../plugins/" + name);')).toEqual(["plugins"]);
	expect(built("await import(`../../${name}/src/index`);")).toEqual(["packages"]);
	expect(built("await import(`..${name}`);")).toEqual(["packages/a"]);
	// A template may hold more than the path.
	expect(built("run(`cd ${import.meta.dir}/../../.. && cat ${name}`)")).toEqual(["."]);
	expect(built("run(`--config=${join(import.meta.dir, '../../../bunfig.toml')}`)")).toEqual(["bunfig.toml"]);
});

test("a specifier with a part known only at run time names its literal start", () => {
	const { prefixes } = jsSource(
		FILE,
		'await import(`@shared/${name}`);\nrequire("#lib/" + name + "/x");\nawait import(name);\nawait import(`../${name}`);\nawait import("@shared-" + name);',
	);
	expect(prefixes).toEqual([
		{ text: "@shared/", climbs: false, line: 1 },
		{ text: "#lib/", climbs: false, line: 2 },
		{ text: "@shared-", climbs: false, line: 5 },
	]);
	const climbing = (text: string) => jsSource(FILE, text).prefixes.map(({ text, climbs }) => [text, climbs]);
	for (const specifier of [
		"`@shared/${name}/../other/value`",
		"`@shared/${name}/x/../../value`",
		"`@shared/${first}/${second}/../value`",
		'"@shared/" + name + "/../value"',
		'join("@shared", name, "..", "value")',
	])
		expect([specifier, climbing(`await import(${specifier});`)]).toEqual([specifier, [["@shared/", true]]]);
	// A climb inside the unknown part is one too.
	for (const part of ["`${name}/../x`", 'flag ? "../x" : "y"'])
		expect([part, climbing(`await import("@shared/" + (${part}));`)]).toEqual([
			part,
			[[expect.stringMatching(/^@shared\//), true]],
		]);
	// A literal climb before it is part of the start, as is a dotted name.
	expect(
		climbing("import(`@shared/..${name}`);\nimport(`@shared/x/../${name}`);\nimport(`@shared/${name}..x`);"),
	).toEqual([
		["@shared/..", false],
		["@shared/x/../", false],
		["@shared/", false],
	]);
});

test("a name holding the module's location carries it, above its definition and across names", () => {
	expect(
		built(
			'function f() { return join(root, "shared", name); }\nconst here: string = dirname(import.meta.path);\nconst root = resolve(here, "../../..");',
		),
	).toEqual(["shared", "packages/a/test", "."]);
	// Two scopes' definitions of one name stand for the shallower path.
	expect(
		built('{ const at = import.meta.dir; }\n{ const at = join(import.meta.dir, "../.."); }\njoin(at, "..", name);'),
	).toContain(".");
});

test("a join from anywhere else, and source text in a comment or a string, build no path", () => {
	expect(
		built(
			[
				'join(temporary(), "../../..", name);',
				'resolve(dirname(ledger.path), "../../..");',
				'symlinkSync("../../../stub.md", join(dir, "x"));',
				'// join(import.meta.dir, "../../..")',
				'/* join(import.meta.dir, "../../..") */',
				"const code = 'join(import.meta.dir, \"../../..\")';",
				'const re = /`[/"]/;',
				'if (path === "..") import.meta.main;',
				'// join(import.meta.dir, "../..")',
			].join("\n"),
		),
	).toEqual([]);
});

test("a built path names its line, past strings, templates, and CRLF endings", () => {
	const text = 'const a = `\r\n${"}"}\r\n`;\r\n/* \r\n */\r\njoin(import.meta.dir, "../../..");\r\n';
	expect(jsSource(FILE, text).built).toEqual([{ path: ".", open: false, line: 6 }]);
});

test("a located path stays found after any source text that parses", () => {
	// Fragments whose quotes, slashes, and braces could throw the reader off.
	const fragments = [
		"const a = 1 / 2 / 3;",
		"const b = /[/'\"`]/.test(x);",
		"const c = `a${`b${1}`}c`;",
		'const d = "it\\"s";',
		"const e = 'don\\'t';",
		"// don't `",
		"/* \" ` ' */",
		"const f = { g: { h: [1] } };",
		"const i = (x: string): x is string => x !== '}';",
		"type T = { a: `x${string}` };",
		"return_: for (;;) break return_;",
		"const j = a ? `\\`` : '`';",
		"x = y.replace(/\\/$/, '');",
	];
	fc.assert(
		fc.property(fc.array(fc.constantFrom(...fragments), { maxLength: 12 }), (lines) => {
			const text = [...lines, 'readFileSync(join(import.meta.dir, "../../..", name));'].join("\n");
			expect(jsSource(FILE, text).built).toEqual([{ path: ".", open: true, line: lines.length + 1 }]);
		}),
		{ numRuns: 300 },
	);
});
