import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run as executeRun } from "../src/ci/run";
import { initRepository, run, tempDir } from "./fixture";

function repository(manifest: string): string {
	const root = tempDir();
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, "quest.toml"), manifest);
	return root;
}

test("quest run lists built-ins and interactive tasks as JSON", async () => {
	const root = repository('[tasks.echo]\ndesc = "Echo arguments"\nnix = false\nrun = "printf %s \\"$1\\""\n');
	const result = await run("--root", root, "run", "--json");
	expect(result.code).toBe(0);
	const listed = JSON.parse(result.stdout) as { tasks: { name: string; kind: string; description: string | null }[] };
	expect(listed.tasks.find((task) => task.name === "check")?.kind).toBe("builtin");
	expect(listed.tasks.find((task) => task.name === "echo")).toMatchObject({
		kind: "task",
		description: "Echo arguments",
	});
});

test("quest run forwards arguments and executes after prerequisites", async () => {
	const root = repository(`
[tasks.prepare]
nix = false
run = "printf prepared > .prepared"
[tasks.echo]
nix = false
after = ["prepare"]
run = "test -f .prepared && printf '%s\\\\n' \\"$1\\" \\"$2\\" > args.out"
`);
	const result = await run("--root", root, "run", "echo", "hello world", "--flag");
	expect(result.code).toBe(0);
	expect(existsSync(join(root, ".prepared"))).toBe(true);
	expect(readFileSync(join(root, "args.out"), "utf8")).toContain("hello world");
	expect(readFileSync(join(root, "args.out"), "utf8")).toContain("--flag");
});

test("quest run executes named tests, setup steps, and noninteractive tasks", async () => {
	const root = initRepository(tempDir());
	writeFileSync(
		join(root, "quest.toml"),
		`[setup.prepare]\nnix = false\nrun = "printf prepared > .prepared"\n
[tests.verify]\ntier = "gate"\nnix = false\nafter = ["prepare"]\nrun = 'test -f .prepared && test "$1" = "ok"'\n
[tasks.utility]\nnix = false\ninteractive = false\nafter = ["prepare"]\nrun = 'test "$1" = "ok"'\n`,
	);
	execFileSync("git", ["-C", root, "add", "quest.toml"]);
	execFileSync("git", ["-C", root, "commit", "-qm", "manifest"]);
	const verify = await run("--root", root, "run", "verify", "ok");
	expect(verify.code).toBe(0);
	writeFileSync(join(root, ".prepared"), "stale");
	const utility = await run("--root", root, "run", "utility", "ok");
	expect(utility.code).toBe(0);
	expect(readFileSync(join(root, ".prepared"), "utf8")).toBe("prepared");
});

test("noninteractive tasks run interactive prerequisites in the caller terminal", async () => {
	const root = initRepository(tempDir());
	writeFileSync(
		join(root, "quest.toml"),
		`
[tasks.interactive]
nix = false
	run = "printf interactive >> .interactive"
[tasks.utility]
nix = false
interactive = false
after = ["interactive"]
run = 'test -f .interactive && printf utility > .utility'
`,
	);
	execFileSync("git", ["-C", root, "add", "quest.toml"]);
	execFileSync("git", ["-C", root, "commit", "-qm", "manifest"]);
	const result = await run("--root", root, "run", "utility");
	expect(result.code).toBe(0);
	expect(readFileSync(join(root, ".interactive"), "utf8")).toBe("interactive");
	expect(readFileSync(join(root, ".utility"), "utf8")).toBe("utility");
});

test("a named task runs each setup prerequisite only once", async () => {
	const root = initRepository(tempDir());
	writeFileSync(
		join(root, "quest.toml"),
		`[setup.prepare]\nnix = false\nrun = "printf prepare >> count"\n[tests.verify]\ntier = "gate"\nnix = false\nafter = ["prepare"]\nrun = 'test "$(cat count)" = prepare'\n`,
	);
	execFileSync("git", ["-C", root, "add", "quest.toml"]);
	execFileSync("git", ["-C", root, "commit", "-qm", "manifest"]);
	const result = await run("--root", root, "run", "verify");
	expect(result.code).toBe(0);
	expect(readFileSync(join(root, "count"), "utf8")).toBe("prepare");
});

test("quest schema run describes the listing", async () => {
	const result = await run("schema", "run");
	expect(result.code).toBe(0);
	expect(JSON.parse(result.stdout)).toMatchObject({ properties: { tasks: { type: "array" } } });
});

test.if(process.platform !== "win32")("no-Nix fallback matches the full native platform", async () => {
	const other = process.arch === "x64" ? "linux/aarch64" : "linux/x86_64";
	const root = initRepository(tempDir());
	writeFileSync(
		join(root, "quest.toml"),
		`[tests.other-arch]\ntier = "gate"\ntags = ["check"]\nnix = false\nplatforms = ["${other}"]\nrun = "true"\n`,
	);
	execFileSync("git", ["-C", root, "add", "quest.toml"]);
	execFileSync("git", ["-C", root, "commit", "-qm", "manifest"]);
	const env: NodeJS.ProcessEnv = { ...process.env, PATH: tempDir() };
	delete env.QUEST_DEV_SHELL;
	const output = { stdout: () => {}, stderr: () => {}, env };
	await expect(executeRun(root, "check", ["--all"], output)).rejects.toThrow("needs Nix");
});
