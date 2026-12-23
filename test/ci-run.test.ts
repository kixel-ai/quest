import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readStages } from "../packages/cli/src/ci/ci-post";
import { ciResources } from "../packages/cli/src/ci/ci-run";
import { main } from "../packages/cli/src/main";
import {
	cgroupMetrics,
	ciSlice,
	ciSliceWeight,
	cpuDelegated,
	userManagerGroup,
	weighCiSlice,
} from "../packages/cli/src/sys/supervise";
import { tempDir } from "./fixture";
import { stubEnv } from "./stubs";

test("a private scope reports its peak, a shared cgroup contributes only interval counters", () => {
	const dir = tempDir();
	const sample = (n: number) => {
		writeFileSync(join(dir, "cpu.stat"), `usage_usec ${n * 1500}\n`);
		writeFileSync(join(dir, "io.stat"), `8:0 rbytes=${n} wbytes=${n * 2}\n8:1 rbytes=2 wbytes=1\n`);
		writeFileSync(join(dir, "memory.peak"), "999999");
		for (const kind of ["io", "memory", "cpu"])
			writeFileSync(join(dir, `${kind}.pressure`), `some avg10=0 total=${n * 500}\n`);
		return cgroupMetrics(dir);
	};
	const before = sample(200);
	const after = sample(203);
	expect(ciResources(after)).toMatchObject({ peakMemoryBytes: 999999, cpuMs: 304.5, ioReadBytes: 205 });
	expect(ciResources(after, before)).toEqual({
		cpuMs: 4.5,
		peakMemoryBytes: undefined,
		ioReadBytes: 3,
		ioWriteBytes: 6,
		psiCpuMs: 1.5,
		psiMemoryMs: 1.5,
		psiIoMs: 1.5,
	});
	expect(ciResources(before, after).cpuMs).toBeUndefined();
	expect(ciResources(after, {}).cpuMs).toBeUndefined();
});

test.skipIf(process.platform === "win32")(
	"ci run preserves argv and failure, decoding Nix stderr into a shared table",
	async () => {
		const dir = tempDir();
		stubEnv("QUEST_CI_METRICS_DIR", dir);
		const nix = join(dir, "nix");
		writeFileSync(
			nix,
			`#!/bin/sh
[ "$*" = "--log-format internal-json develop --command just gate" ] || exit 11
cat test/fixtures/nix-substitute.jsonl >&2
echo '@nix {"action":"start","type":105,"id":5}' >&2
exit 137
`,
			{ mode: 0o755 },
		);
		const run = (stage: string, ...args: string[]) =>
			main(["ci", "run", "--stage", stage, "--", ...args], { stdout: () => {}, stderr: () => {} });
		expect(await run("install", "/bin/sh", "-c", 'test "$1" = "one two"', "_", "one two")).toBe(0);
		expect(await run("gate", nix, "develop", "--command", "just", "gate")).toBe(137);
		const { stages, totals } = readStages(join(dir, "stages.jsonl"));
		expect(stages).toMatchObject([
			{ name: "install", status: "success" },
			{ name: "gate", status: "failure", nixBuiltPaths: 1 },
		]);
		expect(totals).toMatchObject({ nixBuiltPaths: 1, nixSubstitutedPaths: 1, nixDownloadedBytes: 100689 });
	},
);

test("each CI measurement has one slice below background shared by its gate scopes", () => {
	expect(ciSlice("quest-ci-abcd-1234.scope")).toBe("background-questciabcd1234.slice");
	expect(ciSlice("quest-gate-abcd-1234.scope")).toBeUndefined();
	expect(ciSlice(null)).toBeUndefined();
});

test("a CI stage's slice weighs one consumer per running gate scope, and at least its own", () => {
	const slice = tempDir();
	const child = (name: string, populated: 0 | 1) => {
		mkdirSync(join(slice, name));
		writeFileSync(join(slice, name, "cgroup.events"), `populated ${populated}\nfrozen 0\n`);
	};
	expect(ciSliceWeight(slice)).toBe(100);
	child("quest-ci-a.scope", 1);
	child("quest-gate-a.scope", 1);
	expect(ciSliceWeight(slice)).toBe(100);
	child("quest-gate-b.scope", 1);
	child("quest-gate-c.scope", 0);
	expect(ciSliceWeight(slice)).toBe(200);
	for (let i = 0; i < 120; i++) child(`quest-gate-many${i}.scope`, 1);
	expect(ciSliceWeight(slice)).toBe(10_000);
	expect(ciSliceWeight(join(slice, "gone"))).toBe(100);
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

test("reweighing a CI stage's slice never throws, even when its cgroup cannot be read", () => {
	const file = join(tempDir(), "not-a-directory");
	writeFileSync(file, "");
	expect(() => ciSliceWeight(file)).toThrow();
	expect(() => weighCiSlice("background-questcinever.slice", file)).not.toThrow();
});
