import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cgroupMetrics, cpuDelegated, userManagerGroup } from "../src/sys/supervise";
import { commandMetrics, declaresRecipe, gateSource } from "../src/telemetry/host-runs";
import { initRepository, tempDir } from "./fixture";

test("cgroup measurements use hierarchical totals and retain unavailable counters as null", () => {
	const group = tempDir();
	const fixtures = {
		"cpu.stat": "usage_usec 12345\nuser_usec 11000\nsystem_usec 1345\nthrottled_usec 500\n",
		"memory.peak": "400000\n",
		"memory.events": "low 0\nhigh 4\noom 1\noom_kill 2\n",
		"io.stat": "8:0 rbytes=123 wbytes=456 rios=7 wios=8 dbytes=100\n8:1 rbytes=789 wbytes=1000 rios=2 wios=3\n",
		"cpu.pressure": "some avg10=0.10 avg60=0.00 avg300=0.00 total=1220\nfull avg10=0.00 total=220\n",
		"memory.pressure": "some avg10=0.20 avg60=0.00 avg300=0.00 total=2700\n",
		"io.pressure": "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
	};
	for (const [name, content] of Object.entries(fixtures)) writeFileSync(join(group, name), content);
	expect(cgroupMetrics(group)).toEqual({
		cpuMs: 12.345,
		cpuUserMs: 11,
		cpuSystemMs: 1.345,
		cpuThrottledMs: 0.5,
		peakMemBytes: 400000,
		peakSwapBytes: null,
		oomKills: 2,
		memHighEvents: 4,
		ioReadBytes: 912,
		ioWriteBytes: 1456,
		ioReadOps: 9,
		ioWriteOps: 11,
		psiCpuMs: 1.22,
		psiMemMs: 2.7,
		psiIoMs: 0,
	});
	expect(cgroupMetrics(tempDir())).toEqual(commandMetrics({}));
	writeFileSync(join(group, "io.stat"), "");
	writeFileSync(join(group, "memory.swap.peak"), "0\n");
	expect(cgroupMetrics(group)).toMatchObject({ ioReadBytes: 0, peakSwapBytes: 0 });
});

test("just recipe attribution reads declarations, never arguments, assignment values, or comments", () => {
	const cwd = initRepository(tempDir());
	execFileSync("git", ["-C", cwd, "remote", "add", "origin", "https://user:secret@github.com/owner/repo.git"]);
	const text = [
		"# fake:",
		"argument := 'secret'",
		'content := """',
		"inside:",
		'"""',
		"build:",
		"    @echo don't",
		"@verify-all mode='x:y' *args: build",
		"    @echo 'body'",
	].join("\n");
	writeFileSync(join(cwd, "Justfile"), text);
	const subdir = join(cwd, "sub");
	mkdirSync(subdir);
	for (const recipe of ["fake", "argument", "inside", "body"]) expect(declaresRecipe(text, recipe)).toBe(false);
	const env = {
		...process.env,
		CODEX_THREAD_ID: "secret-argument",
		CLAUDE_CODE_SESSION_ID: "",
		CI: "true",
		QUEST_RUN_TASK: "lint-app",
		QUEST_CRATE: "../../password",
	};
	const source = gateSource(
		["env", "PASSWORD=private", "bash", "-eo", "pipefail", "-c", "just verify-all secret"],
		subdir,
		env,
	);
	expect(source).toMatchObject({
		context: "ci",
		repository: "owner/repo",
		recipe: "verify-all",
		task: "lint-app",
		crate: null,
	});
	expect(source).not.toHaveProperty("session");
	expect(JSON.stringify(source)).not.toContain("secret");
	// A batch of one crate or package names it, a scoped npm name up to 200 characters included; a batch of several
	// stays at the task's scope.
	const unit = (units: string) => gateSource(["true"], cwd, { ...env, QUEST_UNITS: units }).crate;
	const scoped = `@kixel-ai/${"p".repeat(150)}`;
	expect(unit(scoped)).toBe(scoped);
	expect(unit("rand_core")).toBe("rand_core");
	expect(unit(`@kixel-ai/${"p".repeat(200)}`)).toBeNull();
	expect(unit("a b")).toBeNull();
	expect(unit("../../password")).toBeNull();
	expect(gateSource(["just", "secret"], cwd, env).recipe).toBeNull();
	writeFileSync(join(subdir, ".justfile"), "sub-only:\n");
	expect(gateSource(["just", "verify-all"], subdir, env).recipe).toBeNull();
	expect(gateSource(["just", "sub-only"], subdir, env).recipe).toBe("sub-only");
});

test("just headers survive multiline expressions and quotes inside shell recipe bodies", () => {
	const text = [
		"value := (",
		'    """',
		"hidden:",
		'"""',
		")",
		"check:",
		"    echo don't",
		'other := """',
		"also_hidden:",
		'"""',
		"lint:",
	].join("\n");
	expect(declaresRecipe(text, "check")).toBe(true);
	expect(declaresRecipe(text, "lint")).toBe(true);
	expect(declaresRecipe(text, "hidden")).toBe(false);
	expect(declaresRecipe(text, "also_hidden")).toBe(false);
});

test("just attributes recipes after a backslash-continued header and a comment ending in a backslash", () => {
	const text = ["check\\", "mode='default':", "    @echo don\\'t", "# comment \\", "lint:", "    @echo 'done'"].join(
		"\n",
	);
	expect(declaresRecipe(text, "lint")).toBe(true);
	expect(declaresRecipe(text, "check")).toBe(true);
});

test("scopes get CPU weights only where the user manager holds the cpu controller", () => {
	const root = tempDir();
	expect(cpuDelegated(1000, root)).toBe(false);
	const manager = join(root, userManagerGroup(1000));
	mkdirSync(manager, { recursive: true });
	writeFileSync(join(manager, "cgroup.controllers"), "io memory pids\n");
	expect(cpuDelegated(1000, root)).toBe(false);
	writeFileSync(join(manager, "cgroup.controllers"), "cpu io memory pids\n");
	expect(cpuDelegated(1000, root)).toBe(true);
});
