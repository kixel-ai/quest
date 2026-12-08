import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "bun:test";

import { tempDir } from "./fixture";
import { kixelEnv } from "./kixel-fakes";
import { type Remover, RUN_TEMP, create, remove, sweep } from "./temp";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** An errno error as `rmSync` throws it. */
function errno(code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(code), { code });
}

/** A remover whose `rm` answers each call from `answers` (an error code, or `ok`) and records what it was asked. */
function scripted(answers: Record<string, string[]>): Remover & { removed: string[]; slept: number[] } {
	const removed: string[] = [];
	const slept: number[] = [];
	return {
		removed,
		slept,
		attempts: 4,
		sleep: (ms) => slept.push(ms),
		rm: (dir) => {
			const answer = answers[dir]?.shift() ?? "ok";
			if (answer !== "ok") throw errno(answer);
			removed.push(dir);
		},
	};
}

describe("remove", () => {
	test("retries a transient Windows lock until the directory goes", () => {
		const remover = scripted({ a: ["EBUSY", "EPERM", "EFAULT"] });
		remove(["a"], remover);
		expect(remover.removed).toEqual(["a"]);
		expect(remover.slept).toEqual([50, 100, 200]);
	});

	test("tries every directory, then fails loudly on each it could not remove", () => {
		const remover = scripted({ a: ["EACCES"], b: ["EBUSY", "EBUSY", "EBUSY", "EBUSY"] });
		expect(() => remove(["a", "b", "c"], remover)).toThrow(AggregateError);
		expect(remover.removed).toEqual(["c"]);
		// A lock that never clears gives up after `attempts`; a permanent error never retries.
		expect(remover.slept).toEqual([50, 100, 200]);
	});

	test("names the one directory it could not remove", () => {
		expect(() => remove(["a"], scripted({ a: ["EACCES"] }))).toThrow("cannot remove test directory a");
	});
});

// The file a probe child records its run's parent in.
const PROBE = process.env.TEMP_PROBE;

describe.skipIf(PROBE !== undefined)("run parents", () => {
	test("a new run sweeps those whose process exited, sparing live runs and other entries", () => {
		const parent = tempDir();
		const exited = spawnSync(process.execPath, ["--version"]).pid!;
		const dead = join(parent, `quest-run-${exited}-abc123`);
		const live = join(parent, `quest-run-${process.pid}-def456`);
		const other = join(parent, "quest-test-ghi789");
		for (const dir of [dead, live, other]) mkdirSync(join(dir, "nested"), { recursive: true });

		const own = create(parent);
		expect(existsSync(dead)).toBe(false);
		expect(existsSync(live)).toBe(true);
		expect(existsSync(other)).toBe(true);
		expect(existsSync(own)).toBe(true);
		// This process owns the new run, so a second sweep spares it.
		sweep(parent);
		expect(existsSync(own)).toBe(true);
	});

	// A bare `bun test` gets the runner's wall-clock limit (scripts/test.ts): Bun's 5s default fails the forge tests'
	// `git` calls on a loaded Windows host, which says nothing about leaked directories.
	test.each([
		["a bare `bun test`", [process.execPath, "test", "--timeout", String(5 * 60_000)]],
		["the runner", [process.execPath, "run", "scripts/test.ts"]],
	])("%s leaves no fixture directory behind", (_, command) => {
		const temp = tempDir();
		const marker = join(tempDir(), "run");
		// Runs the files that make every kind of fixture directory: test/fixture.ts's, test/state.ts's, Kixel
		// Quest's config (test/kixel-fakes.ts), and the forge tests' configs.
		const files = ["test/forge.test.ts", "test/pull-files.test.ts", "test/temp.test.ts"];
		const child = spawnSync(command[0], [...command.slice(1), ...files], {
			cwd: ROOT,
			env: { ...process.env, [RUN_TEMP]: "", TMPDIR: temp, TEMP: temp, TMP: temp, TEMP_PROBE: marker },
			encoding: "utf8",
		});
		const output = child.stdout + child.stderr;
		expect(child.status, output).toBe(0);
		const run = readFileSync(marker, "utf8");
		expect(run.startsWith(realpathSync(temp))).toBe(true);
		expect(readdirSync(temp)).toEqual([]);
	});
});

// Runs only in the children above, whose temporary directory is the test's own.
test.skipIf(PROBE === undefined)("probe: fixtures land under the run's parent", () => {
	const run = process.env[RUN_TEMP]!;
	writeFileSync(PROBE!, run);
	expect(tempDir().startsWith(run)).toBe(true);
	expect(process.env.XDG_STATE_HOME!.startsWith(run)).toBe(true);
	expect(kixelEnv().XDG_CONFIG_HOME.startsWith(run)).toBe(true);
});
