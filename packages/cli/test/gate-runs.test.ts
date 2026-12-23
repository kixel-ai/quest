import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_TIMEOUT } from "../src/ci/gate-lifetime";
import {
	charge,
	deadline,
	fileRuns,
	LIGHT_CPU,
	LIGHT_MEMORY,
	LIGHT_MS,
	light,
	MAX_DEFAULT_TIMEOUT,
	QUICK_RUNS,
	quick,
	RECENT_RUNS,
	RUN_AGE_MS,
	runsDirectory,
	workContext,
} from "../src/ci/gate-runs";
import { tempDir } from "./fixture";

const MiB = 2 ** 20;

/** A successful run of `ms` that kept one CPU busy and held 64 MiB. */
const took = (ms: number) => ({ ms, cpu: 1, memory: 64 * MiB, ok: true });

test.each([
	["quick", quick, QUICK_RUNS],
	["light", light, RECENT_RUNS],
] as const)(
	"a command is %s only once it has enough runs, each short, on at most one CPU, and small",
	(_, is, count) => {
		const short = Array(count).fill(took(LIGHT_MS - 1));
		expect(is([])).toBe(false);
		expect(is(short.slice(1))).toBe(false);
		expect(is(short)).toBe(true);
		expect(is([...short, took(LIGHT_MS)])).toBe(false);
		expect(is([...short, { ...took(1), cpu: LIGHT_CPU + 0.01 }])).toBe(false);
		expect(is([...short, { ...took(1), memory: LIGHT_MEMORY + 1 }])).toBe(false);
	},
);

test("a command is charged the most its recent runs used, or as cold without any", () => {
	const cold = { cpu: 4, memory: 4096 * MiB };
	expect(charge([], cold)).toEqual(cold);
	// Each resource's own peak, which may come from different runs, and may exceed the cold charge.
	expect(
		charge(
			[
				{ ms: 1, cpu: 6.5, memory: 100 * MiB, ok: true },
				{ ms: 1, cpu: 0.5, memory: 9000 * MiB, ok: false },
			],
			cold,
		),
	).toEqual({ cpu: 6.5, memory: 9000 * MiB });
});

test("runs roll over a command's latest ones, age out, and stay apart per command, directory, and units", () => {
	let now = 1_000_000;
	const directory = join(tempDir(), "runs");
	const runs = fileRuns(directory, () => now);
	const work = { command: ["bun", "test"], cwd: tempDir(), units: undefined };
	expect(runs.read(work)).toEqual([]);
	runs.record(work, took(5 * LIGHT_MS));
	for (let i = 1; i < RECENT_RUNS; i++) {
		now += 1000;
		runs.record(work, took(i));
	}
	expect(runs.read(work).map(({ ms }) => ms)).toEqual([5 * LIGHT_MS, 1, 2, 3, 4, 5, 6, 7]);
	// One more run drops the oldest one.
	now += 1000;
	const failed = { ms: 100, cpu: 2.5, memory: 300 * MiB, ok: false };
	runs.record(work, failed);
	expect(runs.read(work)).toEqual([...[1, 2, 3, 4, 5, 6, 7].map(took), failed]);
	expect(runs.read({ ...work, command: ["bun", "test", "--watch"] })).toEqual([]);
	expect(runs.read({ ...work, cwd: tempDir() })).toEqual([]);
	// `quest test` narrows a workspace task to some units through QUEST_UNITS, not its arguments.
	expect(runs.read({ ...work, units: "cli" })).toEqual([]);
	// Runs too long ago count for nothing, so a command run rarely is charged as cold again.
	now += RUN_AGE_MS;
	expect(runs.read(work)).toEqual([]);
	// Only the run files are left behind, no drafts.
	expect(readdirSync(directory).every((name) => /^[0-9a-f]{32}\.json$/.test(name))).toBe(true);
});

test("a malformed run file reads as unknown and is replaced by the next run", () => {
	const directory = join(tempDir(), "runs");
	const runs = fileRuns(directory, () => 1000);
	const work = { command: ["just", "check"], cwd: tempDir(), units: undefined };
	runs.record(work, took(1000));
	const [file] = readdirSync(directory);
	for (const text of [
		"{",
		"[{}]",
		'[{"at":1,"ms":-1,"cpu":1,"memory":1}]',
		// A run that recorded no CPU or memory.
		'[{"at":1,"ms":1}]',
		'[{"at":1,"ms":1,"cpu":1,"memory":null}]',
		"{}",
	]) {
		writeFileSync(join(directory, file!), text);
		expect(runs.read(work)).toEqual([]);
	}
	runs.record(work, took(2000));
	expect(runs.read(work)).toEqual([took(2000)]);
});

test("a run recorded without an outcome still charges its use but proves no success", () => {
	const directory = join(tempDir(), "runs");
	const runs = fileRuns(directory, () => 1000);
	const work = { command: ["just", "test"], cwd: tempDir(), units: undefined };
	runs.record(work, took(1));
	const [file] = readdirSync(directory);
	writeFileSync(join(directory, file!), '[{"at":1,"ms":5400000,"cpu":3,"memory":1}]');
	expect(runs.read(work)).toEqual([{ ms: 5_400_000, cpu: 3, memory: 1, ok: false }]);
	expect(deadline(runs.read(work))).toBe(DEFAULT_TIMEOUT);
	writeFileSync(join(directory, file!), '[{"at":1,"ms":1,"cpu":1,"memory":1,"ok":"yes"}]');
	expect(runs.read(work)).toEqual([]);
});

test("a command's default deadline is twice its longest recent success, within bounds", () => {
	const minutes = (n: number) => n * 60_000;
	// Cold, or only quick successes, keep the default.
	expect(deadline([])).toBe(DEFAULT_TIMEOUT);
	expect(deadline([took(minutes(20))])).toBe(DEFAULT_TIMEOUT);
	// Drift headroom for a success just under the default, and more for one that ran past it under --timeout.
	expect(deadline([took(minutes(10)), took(minutes(40))])).toBe(minutes(80));
	expect(deadline([took(minutes(90))])).toBe(minutes(180));
	expect(deadline([took(minutes(300))])).toBe(MAX_DEFAULT_TIMEOUT);
	// A long failure, cancellation, or expiry never lengthens it.
	expect(deadline([took(minutes(10)), { ...took(minutes(120)), ok: false }])).toBe(DEFAULT_TIMEOUT);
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
	runs.record({ ...work, cwd: join(worktree, "packages", "cli") }, took(1000));
	expect(runs.read(work)).toEqual([took(1000)]);
	expect(runs.read({ ...work, cwd: main })).toEqual([]);
	// A directory outside any repository is its own context.
	const outside = tempDir();
	expect(workContext(outside)).toBe(outside);
});

test("runs live under XDG_CACHE_HOME, per host", () => {
	expect(runsDirectory({ XDG_CACHE_HOME: "/cache" }, "a")).toBe(join("/cache", "quest", "gate", "runs", "a"));
});
