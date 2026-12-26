// The command line's own contract: output streams, exit codes, and arguments.

import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { run, Tree, tempDir } from "./fixture";

test("check reports the document count", async () => {
	expect(await Tree.baseline().run("check")).toEqual({ code: 0, stdout: "quest: 5 documents ok\n", stderr: "" });
});

test("check prints findings on stderr and fails", async () => {
	const out = await Tree.baseline().append("quest/m0/epic/one.md", "\n## Requires\n").run("check");
	expect(out.code).toBe(1);
	expect(out.stdout).toBe("");
	expect(out.stderr).toContain("quest: quest/m0/epic/one.md:7: unknown '## Requires'");
});

test("the root option is accepted after the command", async () => {
	const tree = Tree.baseline();
	expect((await run("unblocked", "--root", tree.path)).stdout).toBe("1\tquest/m0/epic/one.md\n");
});

test("init and uninstall print each changed path and nothing else", async () => {
	const root = tempDir();
	const init = await run("--root", root, "init");
	expect(init.code).toBe(0);
	expect(init.stdout).toMatch(/^(\S+\n)+$/);
	expect(init.stdout).toContain("quest/README.md\nAGENTS.md\n.gitattributes\n");
	expect((await run("--root", root, "init")).stdout).toBe("");
	expect((await run("--root", root, "uninstall")).stdout).toMatch(/^(\S+\n)+$/);
	expect((await run("--root", root, "uninstall")).stdout).toBe("");
});

test("version", async () => {
	expect(await run("--version")).toEqual({ code: 0, stdout: "quest dev\n", stderr: "" });
});

test("skill rejects an unknown name", async () => {
	const out = await run("skill", "nope");
	expect(out.code).toBe(1);
	expect(out.stderr).toMatch(/^quest: no skill named nope \(have: afk, back, brainstorm, finish, import, /);
});

test("usage errors exit 2", async () => {
	expect((await run("bogus")).code).toBe(2);
	expect((await run("guide", "nope")).code).toBe(2);
	expect((await run("unblocked", "a", "b")).code).toBe(2);
	expect((await run()).code).toBe(2);
});

test("an empty root is a usage error", async () => {
	expect((await run("--root", "", "check")).code).toBe(2);
});

test("a missing tree names the directory as given", async () => {
	const out = await run("--root", "./nonexistent", "check");
	expect(out.code).toBe(1);
	expect(out.stderr).toMatch(/^quest: scanning \.\/nonexistent\/quest: ENOENT/);
});

test("a document that is not UTF-8 is an error", async () => {
	const tree = Tree.baseline();
	writeFileSync(join(tree.path, "quest/m0/epic/one.md"), Buffer.from([0x23, 0x20, 0xff, 0x0a]));
	const out = await tree.run("check");
	expect(out.code).toBe(1);
	expect(out.stderr).toMatch(/^quest: reading quest\/m0\/epic\/one\.md: /);
});

test("schema lists the commands that print JSON, and describes what one prints", async () => {
	const { code, stdout } = await run("schema");
	expect(code).toBe(0);
	const commands = stdout.trimEnd().split("\n");
	expect(commands).toEqual(expect.arrayContaining(["unblocked", "waiting", "next", "status", "pr view", "review"]));
	// Every command that takes --json is described, so none is left to a hand-kept list.
	const always = ["gate status", "gate admit --probe", "gate admit --rank", "test --query", "loop", "pr classify-bot"];
	expect(commands).toEqual(expect.arrayContaining(always));
	for (const command of commands) {
		const words = command.split(" ");
		if (!always.includes(command)) expect((await run(...words, "--help")).stdout).toContain("--json");
		expect(JSON.parse((await run("schema", ...words)).stdout)).toBeObject();
	}
	expect(JSON.parse((await run("schema", "unblocked")).stdout)).toMatchObject({
		type: "array",
		items: {
			additionalProperties: false,
			properties: { path: { type: "string" }, size: { enum: ["XS", "S", "M", "L", "XL", null] } },
		},
	});
	for (const words of [["pr"], ["gate"], ["test"], ["pr", "merge"], ["bogus"], ["unblocked", "--bogus"]]) {
		const refused = await run("schema", ...words);
		expect(refused).toMatchObject({ code: 2, stdout: "" });
		expect(refused.stderr).toContain(`quest ${words.join(" ")} prints no JSON`);
	}
});

/** The commands each group of `quest --help` lists, by its heading. */
function helpGroups(help: string): Record<string, string[]> {
	const sections = [...help.matchAll(/^(\S.*:)\n((?: {2}.*\n)+)/gm)];
	return Object.fromEntries(
		sections.map(([, heading, lines]) => [heading, [...lines!.matchAll(/^ {2}(\S+)/gm)].map(([, name]) => name!)]),
	);
}

test("help groups the commands, a newcomer's before Quest's own plumbing", async () => {
	const { "Options:": _, ...groups } = helpGroups((await run("--help")).stdout);
	expect(Object.keys(groups)).toEqual([
		"Setup:",
		"Quest tree:",
		"Pull requests & review:",
		"CI & gate:",
		"Reference:",
		"Telemetry & plumbing:",
	]);
	const order = Object.values(groups).flat();
	const last = (names: string[]) => Math.max(...names.map((name) => order.indexOf(name)));
	const plumbing = ["hook", "resolve", "loop", "records", "ci", "cache"].map((name) => order.indexOf(name));
	expect(plumbing).not.toContain(-1);
	expect(last(["init", "setup", "check", "unblocked", "start", "review", "merge"])).toBeLessThan(Math.min(...plumbing));
	expect(groups["Reference:"]).toContain("help");
	expect(helpGroups((await run("pr", "--help")).stdout)["Commands:"]).toContain("help");
});

test("the install commands' help says what they print, how they exit, and where to read more", async () => {
	for (const name of ["init", "uninstall", "upgrade"]) {
		const { code, stdout } = await run(name, "--help");
		expect(code).toBe(0);
		for (const part of ["Prints ", "Exits 0 when done", "/docs/getting-started.md#"]) expect(stdout).toContain(part);
	}
});
