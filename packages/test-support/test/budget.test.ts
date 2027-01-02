import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { diffCpu, formatCpu, parseProcStat } from "../src/budget";
import { tempDir } from "../src/teardown";

test("parseProcStat extracts utime, stime, cutime, and cstime in ms even when comm holds spaces and parens", () => {
	// Fields 1..17: pid (comm) state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime ...
	const line = "12345 (bun test (worker)) R 1 2 3 0 -1 4194304 10 20 30 40 12 34 56 78 20 0 1 0 999";
	expect(parseProcStat(line)).toEqual({ utime: 120, stime: 340, cutime: 560, cstime: 780 });
});

test("parseProcStat fails loudly on malformed /proc/self/stat lines", () => {
	expect(() => parseProcStat("12345 no-parens")).toThrow("malformed /proc/self/stat");
	expect(() => parseProcStat("12345 (bun) R 1 2")).toThrow("expected at least 15 fields");
	expect(() => parseProcStat("12345 (bun) R 1 2 3 0 -1 0 0 0 0 0 nope 1 2 3")).toThrow("invalid utime");
});

test("diffCpu and formatCpu report total CPU, per-field deltas, and rounded wall time", () => {
	const before = { utime: 100, stime: 20, cutime: 300, cstime: 40, wall: 1000.2 };
	const after = { utime: 250, stime: 70, cutime: 1300, cstime: 190, wall: 3456.8 };
	const breakdown = diffCpu(before, after);
	expect(breakdown).toEqual({ utime: 150, stime: 50, cutime: 1000, cstime: 150, total: 1350, wall: 2457 });
	expect(formatCpu(breakdown)).toBe("utime 150 ms, stime 50 ms, cutime 1000 ms, cstime 150 ms, wall 2457 ms");
});

test.skipIf(process.platform !== "linux")(
	"installCpuBudget fails closed on an over-budget test and prints the decomposed breakdown",
	() => {
		const dir = tempDir();
		const budgetModule = fileURLToPath(new URL("../src/budget.ts", import.meta.url));
		const fixture = join(dir, "over-budget.test.ts");
		writeFileSync(
			fixture,
			[
				`import { test } from "bun:test";`,
				`import { diffCpu, installCpuBudget, sampleCpu } from ${JSON.stringify(budgetModule)};`,
				`installCpuBudget(50);`,
				`test("burns over budget", () => {`,
				`  const start = sampleCpu();`,
				`  while (diffCpu(start, sampleCpu()).utime < 80) {}`,
				`});`,
			].join("\n"),
		);
		const result = spawnSync(process.execPath, ["test", fixture], {
			cwd: dir,
			env: { ...process.env, QUEST_TEST_CPU: "1" },
			encoding: "utf8",
		});
		expect(result.status).not.toBe(0);
		expect(result.stderr).toMatch(
			/cpu \d+ ms \(utime \d+ ms, stime \d+ ms, cutime \d+ ms, cstime \d+ ms, wall \d+ ms\)/,
		);
		expect(result.stderr).toMatch(
			/test spent \d+ ms of CPU, over its 50 ms budget \(utime \d+ ms, stime \d+ ms, cutime \d+ ms, cstime \d+ ms, wall \d+ ms\)/,
		);
	},
);
