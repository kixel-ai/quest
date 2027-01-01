// Whether a cached pass can outlive what it read. Each property changes a generated file of a real checkout, runs the
// programs its tasks stand for, and requires that one printing something new has a new digest or none.
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: source text the programs run

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { initRepository, Tree, tempDir } from "./fixture";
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
