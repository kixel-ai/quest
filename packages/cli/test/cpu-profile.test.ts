import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname } from "node:path";
import { CpuProfiles } from "../src/ci/cpu-profile";
import { COMMAND_CPUS } from "../src/ci/gate";
import { MemoryProfile } from "../src/ci/memory-profile";
import { CpuWindow } from "../src/sys/supervise";
import { onTestEnd, tempDir } from "./fixture";

function profile(now = Date.now, env = { XDG_STATE_HOME: tempDir() }) {
	const cpu = new CpuProfiles(env, "owner/project", now);
	onTestEnd(async () => cpu.close());
	return cpu;
}

test("sliding CPU peaks use observed wall time and pad a short initial window with idle time", () => {
	const cpu = new CpuWindow(0);
	cpu.sample(1000, 0);
	cpu.sample(2000, 40_000_000);
	expect(cpu.peak).toBe(8);
	cpu.sample(5000, 40_000_000);
	expect(cpu.peak).toBe(8);
	cpu.sample(6500, 55_000_001); // 55,000,001 usec over 5.5 s since the last idle sample
	expect(cpu.peak).toBe(11);
	cpu.sample(11_500, 55_000_101);
	cpu.sample(23_000, 900_000_000); // too far apart to measure a peak
	expect(cpu.peak).toBe(11);
});

test("short incremental builds displace a cold build's peak", () => {
	const p = profile();
	p.record("build", 32, true, 4);
	for (let i = 0; i < 9; i++) {
		const cpu = new CpuWindow(0);
		cpu.sample(3000, 3_000_000);
		p.record("build", cpu.peak, true, 4);
	}
	expect(p.prediction("build")).toBe(1);
});

test("the most recent 20 arrivals determine nearest-rank p90 independently per command", () => {
	const p = profile(() => 10);
	const peaks = Array.from({ length: 61 }, (_, i) => ((i * 17) % 43) + 1);
	for (const [i, peak] of peaks.entries()) {
		p.record("first", peak, true, COMMAND_CPUS);
		p.record("second", 1, true, COMMAND_CPUS);
		const last = peaks.slice(Math.max(0, i - 19), i + 1);
		expect(p.prediction("first")).toBe(last.sort((a, b) => b - a)[Math.floor(last.length / 10)]!);
		expect(p.prediction("second")).toBe(1);
	}
});

test("old bursts expire individually after two weekly cycles and a cold start resets the window", () => {
	let now = 0;
	const p = profile(() => now);
	const week = 7 * 24 * 60 * 60_000;
	p.record("build", 44, true, 4);
	now += week;
	p.record("build", 12, true, 4);
	expect(p.prediction("build")).toBe(44);
	now += week;
	expect(p.prediction("build")).toBe(12);
	now += week;
	expect(p.prediction("build")).toBe(0);
	p.record("build", 1, true, 4);
	expect(p.prediction("build")).toBe(1);
});

test("invalid readings, cheap failures and spare workers never become reservations", () => {
	const p = profile();
	for (const peak of [null, 0, -1, Infinity, NaN, 1.2]) p.record("build", peak, true, 4);
	p.record("build", 4, false, 4);
	p.record("build", 19, true, 4, 8);
	p.record("build", 17, false, 4, 8);
	expect(p.prediction("build")).toBe(0);
	p.record("build", 12, false, 4, 4);
	expect(p.prediction("build")).toBe(12);
	p.record("build", 13, true, 4, 2);
	expect(p.prediction("build")).toBe(13);
});

test("CPU history is private and survives a writer crash beside an open memory v1 database", () => {
	const env = { XDG_STATE_HOME: tempDir() };
	const memory = new MemoryProfile(env, tempDir(), ["secret"], undefined, "owner/project");
	onTestEnd(async () => memory.close());
	memory.record(100, 0, 1);
	const p = profile(Date.now, env);
	p.record("secret", 13, true, 4);
	expect(basename(p.path)).toBe(`cpu-profiles-v1-${hostname()}.sqlite`);
	if (process.platform !== "win32") expect(statSync(p.path).mode & 0o777).toBe(0o600);
	const db = new Database(p.path, { readonly: true });
	try {
		const rows = db.query("SELECT repo_key, command_key FROM cpu_samples").all();
		expect(rows).toEqual([
			{ repo_key: expect.stringMatching(/^[0-9a-f]{64}$/), command_key: expect.stringMatching(/^[0-9a-f]{64}$/) },
		]);
	} finally {
		db.close();
	}
	p.close();
	const child = spawnSync(process.execPath, [
		"-e",
		`
		import { Database } from "bun:sqlite";
		const db = new Database(${JSON.stringify(p.path)});
		db.run("BEGIN IMMEDIATE; DELETE FROM cpu_samples");
		process.exit(17);
	`,
	]);
	expect(child.status).toBe(17);
	expect(p.prediction("secret")).toBe(13);
	memory.record(200, 0, 1);
	expect(memory.prediction(Infinity)).toBe(Math.ceil(200 * 1.1));
});

test("corrupt CPU history is quarantined and learning resumes", () => {
	const p = profile();
	writeFileSync(p.path, "bad database".repeat(100));
	const warn = spyOn(process.stderr, "write").mockImplementation(() => true);
	try {
		p.record("a", 9, true, 4);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("damaged CPU profiles"));
		expect(readdirSync(dirname(p.path)).some((name) => name.endsWith(".corrupt"))).toBe(true);
		expect(p.prediction("a")).toBe(9);
	} finally {
		warn.mockRestore();
	}
});
