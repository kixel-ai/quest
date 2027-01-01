// Whether a cached pass can outlive what it read. Each property changes a generated file of a real checkout, runs the
// programs its tasks stand for, and requires that one printing something new has a new digest or none.
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: source text the programs run

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import * as fc from "fast-check";
import { initRepository, Tree, tempDir } from "./fixture";
import { jsFiles } from "./js-fixture";
import { posix, repository, runIn, write } from "./test-shared";

/** A `mise` that installs nothing and adds nothing to the environment, so a cached task runs on every host. */
function miseDirectory(): string {
	const bin = tempDir();
	const program = join(bin, "mise-fixture.js");
	writeFileSync(
		program,
		'const args = process.argv.slice(2); if (args[0] === "--version") console.log("2026.12.0"); else if (args[0] === "install") process.exit(0); else if (args[0] === "env" && args[1] === "--json") console.log(JSON.stringify({ PATH: process.env.PATH })); else process.exit(1);\n',
	);
	if (process.platform === "win32") {
		// Windows starts a batch file only through a shell, so the stand-in is a program of its own.
		const args = ["build", "--compile", program, "--outfile", join(bin, "mise.exe")];
		const { status, stderr } = spawnSync(process.execPath, args, { cwd: bin, encoding: "utf8" });
		if (status !== 0) throw new Error(`cannot build the mise stand-in: ${stderr}`);
	} else {
		writeFileSync(join(bin, "mise"), `#!/bin/sh\nexec "${process.execPath}" "${program}" "$@"\n`);
		chmodSync(join(bin, "mise"), 0o755);
	}
	return bin;
}

const PLATFORMS = ["linux-x64", "linux-arm64", "macos-arm64", "macos-x64", "windows-x64"];
const MISE = {
	"mise.toml": '[tools]\ntool = "1"\n',
	"mise.lock": `[[tools.tool]]\nversion = "1"\nbackend = "core:tool"\n${PLATFORMS.map((platform) => `[tools.tool."platforms.${platform}"]\nchecksum = "sha256:0"\n`).join("")}`,
};
/** A cached task's table, on whichever platform the tests run. */
const cachedTask = (name: string, extra: string) =>
	`[tests.${name}]\ntier = "pr"\ntoolchain = "mise"\ncache = true\nplatforms = ["linux/aarch64", "linux/x86_64", "macos/aarch64", "windows/x86_64"]\n${extra}`;

/** Each unit's digest as `quest test` computes it, or why it has none. */
async function digests(top: string, bin: string, task: string): Promise<Map<string, string>> {
	const { code, stdout, stderr } = await runIn(
		top,
		{ all: true, cache: true, explainKey: task },
		{ PATH: `${bin}${delimiter}${process.env.PATH}` },
	);
	expect([code, stderr]).toEqual([0, ""]);
	return new Map(
		stdout.split("\n").flatMap((line) => {
			const [, unit, kind, value] = /^(\S+) (digest|uncached) (.*)$/.exec(line) ?? [];
			return unit === undefined ? [] : [[unit.replace(`${task}:`, ""), `${kind} ${value}`] as const];
		}),
	);
}

/** Whether this host lets the test link files, which Windows may refuse an unprivileged account. */
const links = (() => {
	try {
		symlinkSync("target", join(tempDir(), "link"));
		return true;
	} catch {
		return false;
	}
})();

/** Programs each reading one file another way, by the package holding it. Each prints through `show`. */
const READERS: Record<string, string> = {
	literal: 'import { value } from "../../../shared/literal";\nshow(value);',
	joined: 'show(readFileSync(join(import.meta.dir, "..", "..", "..", "shared", "joined.txt"), "utf8"));',
	templated: "show(readFileSync(`${import.meta.dir}/../../../templated/${NAME}.txt`, 'utf8'));",
	aliased: 'import { value } from "@shared/aliased";\nshow(value);',
	extended: 'import { value } from "@chosen/value";\nshow(value);',
	"computed-alias": "const { value } = await import(`@late/${NAME}`);\nshow(value);",
	climbing: "const { value } = await import(`@late/${NAME}/../../climbed/value`);\nshow(value);",
	plugin: 'const { value } = await import(join(import.meta.dir, "../../../plugins", NAME));\nshow(value);',
	mapped: 'import { value } from "../../../mapped/entry";\nshow(value);',
	reached: 'import { value } from "../../library/src/helper";\nshow(value);',
	renamed: 'import { value } from "bee";\nshow(value);',
	hoisted: 'import { value } from "library/src/index";\nshow(value);',
	patched: 'import { value } from "pad";\nshow(value);',
	computed: 'show(readFileSync(join(import.meta.dir, "../../..", "computed" + SUFFIX, NAME + ".txt"), "utf8"));',
	declared: 'show(readFileSync(join(import.meta.dir, "../../..", DIRECTORY, NAME + ".txt"), "utf8"));',
	...(links ? { linked: 'show(readFileSync(join(import.meta.dir, "../../../alias.txt"), "utf8"));' } : {}),
};
const exported = (value: string) => `export const value = ${JSON.stringify(value)};\n`;
/** A configuration whose alias tries both directories, so only its own bytes tell which one an import loads. */
const chosen = (...directories: string[]) =>
	JSON.stringify({ compilerOptions: { paths: { "@chosen/*": directories.map((each) => `../${each}/*`) } } });

/** `one`, or `two` where the file already holds it. */
const toggled = <T>(now: string | null, one: T, two: T): T => (now === one ? two : one);
/** How each file changes for a generated text and its contents now: new contents, or null to delete it. */
const MUTATIONS: Record<string, (text: string, now: string | null) => string | null> = {
	"shared/literal.ts": exported,
	"shared/joined.txt": (text) => text,
	"templated/it.txt": (text) => text,
	"shared/aliased.ts": exported,
	"late/it.ts": exported,
	"climbed/value.ts": exported,
	"deep/value.ts": exported,
	"one/value.ts": exported,
	"two/value.ts": exported,
	"config/base.json": (_, now) => toggled(now, chosen("one", "two"), chosen("two", "one")),
	"mapped/package.json": (_, now) =>
		toggled(
			now,
			...(["./even.ts", "./odd.ts"].map((to) => JSON.stringify({ imports: { "#value": to } })) as [string, string]),
		),
	"mapped/even.ts": exported,
	"mapped/odd.ts": exported,
	"packages/library/src/helper.ts": (text) =>
		`import { value as inner } from "vendored";\nexport const value = inner + ${JSON.stringify(text)};\n`,
	"packages/library/src/index.ts": exported,
	"vendor/vendored/index.ts": exported,
	"patches/pad.patch": exported,
	"computed/it.txt": (text) => text,
	"declared/it.txt": (text) => text,
	"target.txt": (text) => text,
	// A nearer configuration hides the root's aliases from the packages without their own.
	"packages/tsconfig.json": (_, now) => toggled(now, "{}", null),
};

/** A checkout with a package for each reader, and what runs them all. */
function workspaceOfReaders() {
	const packages = Object.fromEntries(
		Object.keys(READERS).map((name) => [`packages/${name}`, { name } as Parameters<typeof jsFiles>[0][string]]),
	);
	packages["packages/renamed"]!.dependencies = { bee: "workspace:library@*" };
	packages["packages/patched"]!.dependencies = { pad: "1.0.0" };
	packages["packages/library"] = { name: "library", dependencies: { vendored: "file:../../vendor/vendored" } };
	const files = jsFiles(packages, {
		pad: { resolution: "pad@1.0.0" },
		"library/vendored": { resolution: "vendored@file:vendor/vendored" },
	});
	files["bun.lock"] = files["bun.lock"]!.replace(
		'"packages": {',
		'"patchedDependencies": { "pad@1.0.0": "patches/pad.patch" },\n"packages": {',
	);
	const prelude =
		'import { readFileSync } from "node:fs";\nimport { join } from "node:path";\nconst NAME = process.env.READER_NAME ?? "it", DIRECTORY = process.env.READER_DIRECTORY ?? "declared", SUFFIX = process.env.READER_SUFFIX ?? "";\n';
	for (const [name, program] of Object.entries(READERS))
		files[`packages/${name}/test/print.ts`] =
			`${prelude}const show = (value: unknown) => console.log(${JSON.stringify(name)} + "\\t" + JSON.stringify(value));\n${program}\nvoid [readFileSync, join, NAME, DIRECTORY, SUFFIX];\n`;
	const top = repository({
		...files,
		...Object.fromEntries(
			Object.entries(MUTATIONS).flatMap(([path, mutate]) => {
				const text = path === "packages/tsconfig.json" ? null : mutate(`base ${path}`, null);
				return text === null ? [] : [[path, text]];
			}),
		),
		...MISE,
		"quest.toml": `${cachedTask("app", 'workspace = "js"\nrun = "bun run --elide-lines=0 $QUEST_BUN_FILTERS test"\n')}exclude_units = ["library"]\n[tests.app.unit_inputs]\ndeclared = ["declared/"]\n`,
		".gitignore": "node_modules\n",
		"tsconfig.json":
			'{ "compilerOptions": { "paths": { "@shared/*": ["./shared/*"], "@late/*": ["./late/*"], }, }, } // The root\'s.\n',
		"packages/extended/tsconfig.json": '{"extends":"../../config/base.json"}',
		"plugins/it.ts": 'export { value } from "../deep/value";\n',
		"mapped/entry.ts": 'export { value } from "#value";\n',
		"packages/library/package.json": files["packages/library/package.json"]!.replace(
			"{",
			'{"exports":{".":"./src/index.ts","./src/*":"./src/*.ts"},',
		),
		"vendor/vendored/package.json": '{"name":"vendored","main":"index.ts"}',
	});
	if (links) symlinkSync("target.txt", join(top, "alias.txt"));
	// The links Bun installs, as junctions, which Windows lets any account make.
	for (const [link, target] of [
		["packages/renamed/node_modules/bee", "packages/library"],
		["node_modules/library", "packages/library"],
		["packages/library/node_modules/vendored", "vendor/vendored"],
	] as const) {
		mkdirSync(dirname(join(top, link)), { recursive: true });
		symlinkSync(join(top, target), join(top, link), "junction");
	}
	mkdirSync(join(top, "node_modules/pad"), { recursive: true });
	// Loads every reader in one process, a fresh one each time so nothing resolved or loaded before is reused.
	const runner = join(tempDir(), "print-all.ts");
	writeFileSync(
		runner,
		`for (const name of ${JSON.stringify(Object.keys(READERS))})
	try {
		await import(${JSON.stringify(join(top, "packages"))} + "/" + name + "/test/print.ts");
	} catch {
		console.log(name + "\\tfailed");
	}
`,
	);
	/** What each package's program prints, or that it failed. */
	const printed = (): Map<string, string> => {
		// Bun writes the patch into the package it installs.
		copyFileSync(join(top, "patches/pad.patch"), join(top, "node_modules/pad/index.ts"));
		const { stdout, stderr, status } = spawnSync(process.execPath, ["--no-env-file", runner], {
			cwd: top,
			encoding: "utf8",
		});
		expect([status, stderr]).toEqual([0, ""]);
		const lines = stdout.trimEnd().split("\n");
		expect(lines).toHaveLength(Object.keys(READERS).length);
		return new Map(lines.map((line) => line.split("\t", 2) as [string, string]));
	};
	return { top, printed };
}

test("a package printing something new has a new digest, or none, however its sources reach the file", async () => {
	const bin = miseDirectory();
	const { top, printed } = workspaceOfReaders();
	let before = { output: printed(), digest: await digests(top, bin, "app") };
	// Only the paths no declaration covers lose their passes.
	const uncovered = ["computed", "climbing"];
	for (const name of Object.keys(READERS)) {
		expect([name, before.output.get(name)]).not.toEqual([name, "failed"]);
		expect([name, before.digest.get(name)]).toEqual([
			name,
			expect.stringMatching(
				uncovered.includes(name) ? new RegExp(`^uncached packages/${name}/test/print\\.ts:\\d+ `) : /^digest /,
			),
		]);
	}
	const changed = new Set<string>();
	const paths = Object.keys(MUTATIONS);
	await fc.assert(
		fc.asyncProperty(
			fc.shuffledSubarray(paths, { minLength: paths.length }),
			fc.array(fc.string(), { minLength: paths.length, maxLength: paths.length }),
			async (order, texts) => {
				for (const [index, path] of order.entries()) {
					const at = join(top, path);
					const text = MUTATIONS[path]!(texts[index]!, existsSync(at) ? readFileSync(at, "utf8") : null);
					if (text === null) rmSync(at);
					else write(top, { [path]: text });
					const after = { output: printed(), digest: await digests(top, bin, "app") };
					for (const name of Object.keys(READERS)) {
						if (after.output.get(name) === before.output.get(name)) continue;
						changed.add(name);
						const { [name]: reused } = Object.fromEntries(
							[...after.digest].filter(
								([unit, digest]) => digest.startsWith("digest ") && digest === before.digest.get(unit),
							),
						);
						expect({ name, path, reused }).toEqual({ name, path, reused: undefined });
					}
					before = after;
				}
			},
		),
		// Each run changes every file, in an order of its own.
		{ numRuns: 1 },
	);
	// Every reader was put to the test.
	expect([...changed].sort()).toEqual(Object.keys(READERS).sort());
}, 300_000);

/** A file or directory a compiler flag names, and each way to spell the flag as its arguments. */
const FLAGS: { path: string; holds?: string; spell: (path: string) => string[][] }[] = [
	{
		path: "vendor/lib",
		holds: "vendor/lib/libx.a",
		spell: (path) => [
			["-L", path],
			[`-L${path}`],
			["-L", `native=${path}`],
			[`-Lnative=${path}`],
			[`-Ldependency=${path}`],
			["-C", `link-arg=-L${path}`],
			[`-Clink-args=-Wl,--as-needed -L${path}`],
		],
	},
	{
		path: "scripts/app.ld",
		spell: (path) => [
			["-C", `link-arg=-T${path}`],
			[`-Clink-arg=-T${path}`],
			["-C", `link-arg=-Wl,-T,${path}`],
			[`-Clink-arg=-Wl,--version-script=${path}`],
			["--codegen", `link-arg=${path}`],
			[`--codegen=link-arg=-T${path}`],
		],
	},
	{ path: "link scripts/app.ld", spell: (path) => [["-C", `link-arg=-T${path}`], [`-Clink-arg=-Wl,-T,${path}`]] },
	{ path: "tools/cc", spell: (path) => [["-C", `linker=${path}`], [`-Clinker=${path}`]] },
	{ path: "pgo.profdata", spell: (path) => [[`-Cprofile-use=${path}`], ["-C", `profile-use=${path}`]] },
];
const NEUTRAL = [["-Dwarnings"], ["--cfg", 'feature="vendor/other"'], ["-C", "target-cpu=native"], ["-Copt-level=3"]];

test.each(["array", "string"])(
	"a Cargo configuration's %s of flags keys each file one names, joined or apart",
	async (form) => {
		const bin = miseDirectory();
		const top = repository({
			...MISE,
			"quest.toml": cachedTask("build", 'run = "cargo build"\npaths = ["src/"]\n'),
			"src/main.rs": "",
			".cargo/config.toml": "",
		});
		const named = FLAGS.flatMap(({ path, holds, spell }) => spell(path).map((flag) => ({ flag, file: holds ?? path })));
		await fc.assert(
			fc.asyncProperty(
				fc.shuffledSubarray(named, { minLength: named.length }),
				fc.array(fc.constantFrom(...NEUTRAL), { minLength: named.length, maxLength: named.length }),
				fc.uniqueArray(fc.string({ minLength: 1 }), { minLength: 2, maxLength: 2 }),
				async (order, neutral, [one, two]) => {
					for (const [index, { flag, file }] of order.entries()) {
						const args = [...neutral[index]!, ...flag, ...neutral[index]!];
						// A string splits at spaces, so only an array holds an argument with one.
						if (form === "string" && args.some((each) => /\s/.test(each))) continue;
						const rustflags = form === "string" ? args.join(" ") : args;
						{
							write(top, {
								".cargo/config.toml": `[build]\nrustflags = ${JSON.stringify(rustflags)}\n`,
								[file]: one!,
							});
							const before = (await digests(top, bin, "build")).get("build")!;
							expect([rustflags, before]).toEqual([rustflags, expect.stringMatching(/^digest /)]);
							write(top, { [file]: two! });
							expect([rustflags, (await digests(top, bin, "build")).get("build")]).not.toEqual([rustflags, before]);
							rmSync(join(top, file));
							expect([rustflags, (await digests(top, bin, "build")).get("build")]).not.toEqual([rustflags, before]);
						}
					}
				},
			),
			{ numRuns: 1 },
		);
	},
	300_000,
);

test("a Cargo configuration keys the programs, patches, and files outside the checkout it names", async () => {
	const bin = miseDirectory();
	const outside = join(tempDir(), "linker");
	writeFileSync(outside, "base");
	const top = repository({
		...MISE,
		"quest.toml": cachedTask("build", 'run = "cargo build"\npaths = ["src/"]\n'),
		"src/main.rs": "",
		"tools/wrap": "base",
		"tools/run": "base",
		"patched/src/lib.rs": "base",
		".cargo/config.toml": [
			"[build]",
			'rustc-wrapper = "tools/wrap"',
			"[target.x86_64-unknown-linux-gnu]",
			`linker = ${JSON.stringify(outside)}`,
			'runner = ["sh", "tools/run"]',
			"[patch.crates-io]",
			'dep = { path = "patched" }',
			"",
		].join("\n"),
	});
	const digest = async () => (await digests(top, bin, "build")).get("build")!;
	let before = await digest();
	expect(before).toStartWith("digest ");
	for (const path of ["tools/wrap", "tools/run", "patched/src/lib.rs", outside]) {
		writeFileSync(path === outside ? outside : join(top, path), "changed");
		const after = await digest();
		expect([path, after]).not.toEqual([path, before]);
		before = after;
	}
	// A directory Git lists nothing of has no name a digest could hold.
	mkdirSync(join(top, "ignored"));
	write(top, { ".cargo/config.toml": '[build]\nrustflags = ["-Lignored"]\n' });
	expect(await digest()).toBe("uncached its Cargo configuration names ignored, whose files Git does not list");
});

test.skipIf(!links)("a symbolic link keys what it leads to, and refuses a digest where nothing can", async () => {
	const bin = miseDirectory();
	const top = repository({
		...MISE,
		"quest.toml": [
			cachedTask("covered", 'run = "cat alias"\npaths = ["alias", "v1/"]\n'),
			cachedTask("undeclared", 'run = "cat alias"\npaths = ["alias"]\n'),
			cachedTask("ignored", 'run = "cat secret"\npaths = ["secret"]\n'),
			cachedTask("through", 'run = "cat indirect"\npaths = ["indirect", "v1/", "v2/"]\n'),
			cachedTask("dangling", 'run = "cat dangling"\npaths = ["dangling"]\n'),
		].join("\n"),
		".gitignore": "current\nlocal\n",
		"v1/x": "one",
		"v2/x": "two",
	});
	symlinkSync("v1/x", join(top, "alias"));
	symlinkSync("v1", join(top, "current"));
	write(top, { local: "" });
	symlinkSync("local", join(top, "secret"));
	symlinkSync("current/x", join(top, "indirect"));
	symlinkSync("missing", join(top, "dangling"));
	const digest = async (task: string) => (await digests(top, bin, task)).get(task)!;
	const tasks = ["covered", "undeclared"];
	const before = await Promise.all(tasks.map(digest));
	for (const each of before) expect(each).toStartWith("digest ");
	write(top, { "v1/x": "changed" });
	expect(readFileSync(join(top, "alias"), "utf8")).toBe("changed");
	for (const [index, task] of tasks.entries()) expect(await digest(task)).not.toBe(before[index]!);
	expect(await digest("ignored")).toBe("uncached it reads the symbolic link secret, whose target Git does not list");
	expect(await digest("through")).toBe("uncached it reads the symbolic link indirect, which leads through another");
	expect(await digest("dangling")).toBe("uncached it reads the symbolic link dangling, whose target cannot be read");
});

test.skipIf(!posix)(
	"a task reading QUEST_TIER or QUEST_BASE has no digest, and says so only where it asks for the cache",
	async () => {
		const bin = miseDirectory();
		const top = repository({
			...MISE,
			"quest.toml": [
				cachedTask("tier", "run = 'echo \"$QUEST_TIER\"'\n"),
				cachedTask("opted-out", "run = 'echo \"$QUEST_BASE\"'\n").replace("cache = true", "cache = false"),
			].join("\n"),
		});
		const { code, stderr } = await runIn(
			top,
			{ all: true, cache: true },
			{ PATH: `${bin}${delimiter}${process.env.PATH}`, XDG_CACHE_HOME: tempDir() },
		);
		expect(code).toBe(0);
		expect(stderr.split("\n").filter((line) => line.includes("is not cached"))).toEqual([
			"quest: tier is not cached, since its run reads QUEST_TIER or QUEST_BASE, which no digest names; set cache = false on it",
		]);
	},
);

test("quest check warns of a task asking for the cache whose run reads QUEST_TIER or QUEST_BASE, and passes", async () => {
	const host = (name: string, run: string, extra = "") =>
		`[tests.${name}]\ntier = "pr"\ntoolchain = "mise"\nrun = ${JSON.stringify(run)}\n${extra}`;
	const tree = Tree.baseline();
	initRepository(tree.path);
	for (const [path, text] of Object.entries(MISE)) tree.write(path, text);
	tree.write(
		"quest.toml",
		[
			host("asks", "echo $QUEST_TIER", "cache = true\n"),
			host("defaults", 'git diff "$QUEST_BASE"'),
			host("opted-out", "echo $QUEST_TIER", "cache = false\n"),
			host("other", "echo $QUEST_TIERS"),
		].join("\n"),
	);
	const { code, stderr } = await tree.run("check");
	expect(stderr.split("\n").filter((line) => line.includes("quest.toml"))).toEqual(
		["asks", "defaults"].map(
			(name) =>
				`quest: quest.toml: warning: ${name} is never cached, since its run reads QUEST_TIER or QUEST_BASE, which no digest names; set cache = false on it`,
		),
	);
	expect(code).toBe(0);
});
