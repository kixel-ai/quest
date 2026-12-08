import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
	fileRuns,
	LIGHT_MS,
	light,
	RECENT_RUNS,
	RUN_AGE_MS,
	runsDirectory,
	workContext,
} from "../packages/cli/src/gate-runs";
import { tempDir } from "./fixture";

test("a command is light only once it has RECENT_RUNS runs, each short", () => {
	const short = Array(RECENT_RUNS).fill(LIGHT_MS - 1);
	expect(light([])).toBe(false);
	expect(light(short.slice(1))).toBe(false);
	expect(light(short)).toBe(true);
	expect(light([...short.slice(1), LIGHT_MS])).toBe(false);
});

test("runs roll over a command's latest ones, age out, and stay apart per command, directory, and units", () => {
	let now = 1_000_000;
	const directory = join(tempDir(), "runs");
	const runs = fileRuns(directory, () => now);
	const work = { command: ["bun", "test"], cwd: tempDir(), units: undefined };
	expect(runs.read(work)).toEqual([]);
	runs.record(work, 5 * LIGHT_MS);
	for (let i = 1; i < RECENT_RUNS; i++) {
		now += 1000;
		runs.record(work, i);
	}
	expect(runs.read(work)).toEqual([5 * LIGHT_MS, 1, 2, 3, 4, 5, 6, 7]);
	// One more run drops the oldest one.
	now += 1000;
	runs.record(work, 100);
	expect(runs.read(work)).toEqual([1, 2, 3, 4, 5, 6, 7, 100]);
	expect(runs.read({ ...work, command: ["bun", "test", "--watch"] })).toEqual([]);
	expect(runs.read({ ...work, cwd: tempDir() })).toEqual([]);
	// `quest test` narrows a workspace task to some units through QUEST_UNITS, not its arguments.
	expect(runs.read({ ...work, units: "cli" })).toEqual([]);
	// Runs too long ago count for nothing, so a command run rarely waits for a slot again.
	now += RUN_AGE_MS;
	expect(runs.read(work)).toEqual([]);
	// Only the run files are left behind, no drafts.
	expect(readdirSync(directory).every((name) => /^[0-9a-f]{32}\.json$/.test(name))).toBe(true);
});

test("a malformed run file reads as unknown and is replaced by the next run", () => {
	const directory = join(tempDir(), "runs");
	const runs = fileRuns(directory, () => 1000);
	const work = { command: ["just", "check"], cwd: tempDir(), units: undefined };
	runs.record(work, 1000);
	const [file] = readdirSync(directory);
	for (const text of ["{", "[{}]", '[{"at":1,"ms":-1}]', "{}"]) {
		writeFileSync(join(directory, file!), text);
		expect(runs.read(work)).toEqual([]);
	}
	runs.record(work, 2000);
	expect(runs.read(work)).toEqual([2000]);
});

test("every worktree of a repository shares its commands' runs", () => {
	const main = tempDir();
	mkdirSync(join(main, ".git", "worktrees", "feature"), { recursive: true });
	mkdirSync(join(main, "packages", "cli"), { recursive: true });
	const worktree = tempDir();
	mkdirSync(join(worktree, "packages", "cli"), { recursive: true });
	writeFileSync(join(worktree, ".git"), `gitdir: ${join(main, ".git", "worktrees", "feature")}\n`);
	expect(workContext(join(worktree, "packages", "cli"))).toBe(join(main, "packages", "cli"));
	expect(workContext(join(main, "packages", "cli"))).toBe(join(main, "packages", "cli"));
	const runs = fileRuns(join(tempDir(), "runs"));
	const work = { command: ["bun", "test"], cwd: join(main, "packages", "cli"), units: undefined };
	runs.record({ ...work, cwd: join(worktree, "packages", "cli") }, 1000);
	expect(runs.read(work)).toEqual([1000]);
	expect(runs.read({ ...work, cwd: main })).toEqual([]);
	// A directory outside any repository is its own context.
	const outside = tempDir();
	expect(workContext(outside)).toBe(outside);
});

test("runs live under XDG_CACHE_HOME", () => {
	expect(runsDirectory({ XDG_CACHE_HOME: "/cache" })).toBe(join("/cache", "quest", "gate", "runs"));
});
