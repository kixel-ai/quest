import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { tempDir } from "../src/teardown";
import { create, type Remover, remove, sweep } from "../src/temp";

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

describe("run parents", () => {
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

	// Any volume has a second spelling in another case, while only some keep 8.3 short names. Only the native real
	// path resolves either.
	test.skipIf(process.platform !== "win32")("a run under another spelling of its parent gets the real path", () => {
		const parent = tempDir();
		expect(dirname(create(parent.toUpperCase()))).toBe(parent);
	});
});
