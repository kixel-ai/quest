import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run as executeRun } from "../src/ci/run";
import { initRepository, run, tempDir } from "./fixture";
import { stubs } from "./test-shared";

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

const posix = process.platform !== "win32";

/** Runs `quest run` in the repository at `root` with only `env`, returning its status and what it reported. */
async function runWith(root: string, env: NodeJS.ProcessEnv, name: string, args: string[] = []) {
	let stderr = "";
	const io = {
		stdout: () => {},
		stderr: (text: string) => {
			stderr += text;
		},
		env,
	};
	return { code: await executeRun(root, name, args, io), stderr };
}

/** A committed repository with a flake and `manifest`. */
function flakeRepository(manifest: string): string {
	const root = initRepository(tempDir());
	writeFileSync(join(root, "flake.nix"), "{}");
	writeFileSync(join(root, "quest.toml"), manifest);
	execFileSync("git", ["-C", root, "add", "."]);
	execFileSync("git", ["-C", root, "commit", "-qm", "manifest"]);
	return root;
}

test.if(posix)("off Windows, no built-in runs nightly tests in place of missing gate ones", async () => {
	const root = flakeRepository(
		'[tests.bench]\ntier = "nightly"\ntags = ["check"]\nnix = false\nrun = "touch nightly"\n',
	);
	for (const name of ["check", "gate"]) {
		const { code, stderr } = await runWith(root, { ...process.env, XDG_CACHE_HOME: tempDir() }, name, ["--all"]);
		expect(code).toBe(0);
		expect(stderr).toContain("quest: no task to run");
	}
	expect(existsSync(join(root, "nightly"))).toBe(false);
});

test.if(posix)("a Nix task without Nix fails rather than run on the host's tools or be skipped", async () => {
	const root = flakeRepository(`[tests.package-cli]
tier = "gate"
tags = ["check"]
run = "touch ran"
[tests.host]
tier = "gate"
tags = ["check"]
nix = false
run = "touch ran"
[tasks.dev]
run = "touch ran"
`);
	const env = { PATH: tempDir(), XDG_CACHE_HOME: tempDir() };
	for (const [name, args] of [
		["check", ["--all"]],
		["dev", []],
	] as const)
		await expect(runWith(root, env, name, [...args])).rejects.toThrow("nix is not installed");
	expect(existsSync(join(root, "ran"))).toBe(false);
});

test.if(posix)("an interactive Nix task reuses the captured shell, and gets its own variables over it", async () => {
	const task = (repo: string, extra: string) =>
		`[repo]\n${repo}\n[tasks.dev]\n${extra}\nenvironment = { RUSTFLAGS = "own" }\nrun = 'echo "$RUSTFLAGS \${CI-unset} $1 $QUEST_DEV_SHELL" > seen'\n`;
	for (const [repo, extra, ci, develops] of [
		["", "ci = false", "unset", 1],
		["", "", "shell", 1],
		["shell_env_cache = false", "ci = false", "unset", 2],
		["shell_env_cache = false", "", "shell", 2],
	] as const) {
		const root = flakeRepository(task(repo, extra));
		// The shell sets CI itself, after the caller's was stripped.
		writeFileSync(join(root, ".git", "stub-hook"), "export CI=shell\n");
		const { bin, log } = stubs();
		const env = { PATH: `${bin}:${process.env.PATH}`, XDG_CACHE_HOME: tempDir(), CI: "caller" };
		for (let i = 0; i < 2; i++) {
			expect((await runWith(root, env, "dev", ["a b"])).code).toBe(0);
			expect(readFileSync(join(root, "seen"), "utf8")).toBe(`own ${ci} a b ${root}\n`);
		}
		expect(readFileSync(log, "utf8").match(/^nix develop /gm)).toHaveLength(develops);
	}
});
