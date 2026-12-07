import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
	filePeaks,
	PEAK_AGE_MS,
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

test("a command reserves its recent peak with headroom, within a floor and one command's memory", () => {
	expect(reservation(4 * GiB, undefined)).toBe(4 * GiB);
	expect(reservation(4 * GiB, 0)).toBe(PEAK_FLOOR);
	expect(reservation(4 * GiB, 400 * MiB)).toBe(Math.ceil(400 * MiB * PEAK_HEADROOM));
	// A heavy build never reserves less than a cold command would.
	expect(reservation(4 * GiB, 20 * GiB)).toBe(4 * GiB);
	expect(reservation(4 * GiB, 4 * GiB)).toBe(4 * GiB);
	// A small host's budget caps the floor too.
	expect(reservation(128 * MiB, 0)).toBe(128 * MiB);
});

test("peaks roll over a command's latest runs, age out, and stay apart per command and directory", () => {
	let now = 1_000_000;
	const directory = join(tempDir(), "peaks");
	const peaks = filePeaks(directory, () => now);
	const cwd = tempDir();
	expect(peaks.read(["bun", "test"], cwd)).toBeUndefined();
	peaks.record(["bun", "test"], cwd, 3 * GiB);
	for (let i = 1; i < PEAK_RUNS; i++) {
		now += 1000;
		peaks.record(["bun", "test"], cwd, i * MiB);
	}
	expect(peaks.read(["bun", "test"], cwd)).toBe(3 * GiB);
	// One more run drops the oldest, heaviest one.
	now += 1000;
	peaks.record(["bun", "test"], cwd, 100 * MiB);
	expect(peaks.read(["bun", "test"], cwd)).toBe(100 * MiB);
	expect(peaks.read(["bun", "test", "--watch"], cwd)).toBeUndefined();
	expect(peaks.read(["bun", "test"], tempDir())).toBeUndefined();
	// Runs too long ago count for nothing, so a command run rarely starts cold.
	now += PEAK_AGE_MS;
	expect(peaks.read(["bun", "test"], cwd)).toBeUndefined();
	// Only the peak files are left behind, no drafts.
	expect(readdirSync(directory).every((name) => /^[0-9a-f]{32}\.json$/.test(name))).toBe(true);
});

test("a malformed peak file reads as cold and is replaced by the next run", () => {
	const directory = join(tempDir(), "peaks");
	const peaks = filePeaks(directory, () => 1000);
	const cwd = tempDir();
	peaks.record(["just", "check"], cwd, GiB);
	const [file] = readdirSync(directory);
	for (const text of ["{", "[{}]", '[{"at":1,"bytes":-1}]', "{}"]) {
		writeFileSync(join(directory, file!), text);
		expect(peaks.read(["just", "check"], cwd)).toBeUndefined();
	}
	peaks.record(["just", "check"], cwd, 2 * GiB);
	expect(peaks.read(["just", "check"], cwd)).toBe(2 * GiB);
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
	peaks.record(["bun", "test"], join(worktree, "packages", "cli"), GiB);
	expect(peaks.read(["bun", "test"], join(main, "packages", "cli"))).toBe(GiB);
	expect(peaks.read(["bun", "test"], main)).toBeUndefined();
	// A directory outside any repository is its own context.
	const outside = tempDir();
	expect(workContext(outside)).toBe(outside);
});

test("peaks live under XDG_CACHE_HOME", () => {
	expect(peaksDirectory({ XDG_CACHE_HOME: "/cache" })).toBe(join("/cache", "quest", "gate", "peaks"));
});
