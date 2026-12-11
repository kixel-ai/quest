import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
	filePeaks,
	PEAK_AGE_MS,
	PEAK_CAP,
	PEAK_FLOOR,
	PEAK_HEADROOM,
	PEAK_RUNS,
	peaksDirectory,
	reservation,
	workContext,
} from "../packages/cli/src/gate-peaks";
import { tempDir } from "./fixture";

const GiB = 2 ** 30;
const MiB = 2 ** 20;

test("a command reserves its recent peak with headroom, within a floor and a cap above the cold budget", () => {
	expect(reservation(2 * GiB, 64 * GiB, undefined)).toBe(2 * GiB);
	expect(reservation(2 * GiB, 64 * GiB, 0)).toBe(PEAK_FLOOR);
	expect(reservation(2 * GiB, 64 * GiB, 400 * MiB)).toBe(Math.ceil(400 * MiB * PEAK_HEADROOM));
	// A heavy build reserves more than a cold command, up to PEAK_CAP.
	expect(reservation(2 * GiB, 64 * GiB, 3 * GiB)).toBe(Math.ceil(3 * GiB * PEAK_HEADROOM));
	expect(reservation(2 * GiB, 64 * GiB, 20 * GiB)).toBe(PEAK_CAP);
	expect(PEAK_CAP).toBe(4 * GiB);
	// A small host's quarter caps it, and the floor too.
	expect(reservation(GiB, 4 * GiB, 20 * GiB)).toBe(GiB);
	expect(reservation(128 * MiB, 512 * MiB, 0)).toBe(128 * MiB);
});

test("peaks roll over a command's latest runs, age out, and stay apart per command, directory, and units", () => {
	let now = 1_000_000;
	const directory = join(tempDir(), "peaks");
	const peaks = filePeaks(directory, () => now);
	const work = { command: ["bun", "test"], cwd: tempDir(), units: undefined };
	expect(peaks.read(work)).toBeUndefined();
	peaks.record(work, 3 * GiB);
	for (let i = 1; i < PEAK_RUNS; i++) {
		now += 1000;
		peaks.record(work, i * MiB);
	}
	expect(peaks.read(work)).toBe(3 * GiB);
	// One more run drops the oldest, heaviest one.
	now += 1000;
	peaks.record(work, 100 * MiB);
	expect(peaks.read(work)).toBe(100 * MiB);
	expect(peaks.read({ ...work, command: ["bun", "test", "--watch"] })).toBeUndefined();
	expect(peaks.read({ ...work, cwd: tempDir() })).toBeUndefined();
	// `quest test` narrows a workspace task to some units through QUEST_UNITS, not its arguments.
	expect(peaks.read({ ...work, units: "cli" })).toBeUndefined();
	// Runs too long ago count for nothing, so a command run rarely starts cold.
	now += PEAK_AGE_MS;
	expect(peaks.read(work)).toBeUndefined();
	// Only the peak files are left behind, no drafts.
	expect(readdirSync(directory).every((name) => /^[0-9a-f]{32}\.json$/.test(name))).toBe(true);
});

test("a malformed peak file reads as cold and is replaced by the next run", () => {
	const directory = join(tempDir(), "peaks");
	const peaks = filePeaks(directory, () => 1000);
	const work = { command: ["just", "check"], cwd: tempDir(), units: undefined };
	peaks.record(work, GiB);
	const [file] = readdirSync(directory);
	for (const text of ["{", "[{}]", '[{"at":1,"bytes":-1}]', "{}"]) {
		writeFileSync(join(directory, file!), text);
		expect(peaks.read(work)).toBeUndefined();
	}
	peaks.record(work, 2 * GiB);
	expect(peaks.read(work)).toBe(2 * GiB);
});

test("every worktree of a repository shares its commands' peaks", () => {
	const main = tempDir();
	mkdirSync(join(main, ".git", "worktrees", "feature"), { recursive: true });
	mkdirSync(join(main, "packages", "cli"), { recursive: true });
	const worktree = tempDir();
	mkdirSync(join(worktree, "packages", "cli"), { recursive: true });
	writeFileSync(join(worktree, ".git"), `gitdir: ${join(main, ".git", "worktrees", "feature")}\n`);
	expect(workContext(join(worktree, "packages", "cli"))).toBe(join(main, "packages", "cli"));
	expect(workContext(join(main, "packages", "cli"))).toBe(join(main, "packages", "cli"));
	const peaks = filePeaks(join(tempDir(), "peaks"));
	const work = { command: ["bun", "test"], cwd: join(main, "packages", "cli"), units: undefined };
	peaks.record({ ...work, cwd: join(worktree, "packages", "cli") }, GiB);
	expect(peaks.read(work)).toBe(GiB);
	expect(peaks.read({ ...work, cwd: main })).toBeUndefined();
	// A directory outside any repository is its own context.
	const outside = tempDir();
	expect(workContext(outside)).toBe(outside);
});

test("peaks live under XDG_CACHE_HOME", () => {
	expect(peaksDirectory({ XDG_CACHE_HOME: "/cache" })).toBe(join("/cache", "quest", "gate", "peaks"));
});
