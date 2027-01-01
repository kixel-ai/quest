import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, realpathSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { COMMAND_CPUS, COMMAND_MEMORY, gate, LIGHT_CPUS, LIGHT_MEMORY } from "../src/ci/gate";
import type { Lease } from "../src/ci/lease-ledger";
import { MemoryProfile } from "../src/ci/memory-profile";
import { git } from "../src/sys/git";
import { canceller } from "../src/sys/interrupt";
import * as supervision from "../src/sys/supervise";
import { initRepository, onTestEnd, tempDir } from "./fixture";
import { admittedEnv, GiB, testHost, testLedger } from "./gate-shared";

afterEach(() => unstubAllEnvs());

const small = 200 * 2 ** 20;

function profile(cwd = tempDir(), command = ["build"], state = tempDir()) {
	const profile = new MemoryProfile({ XDG_STATE_HOME: state }, cwd, command);
	onTestEnd(async () => profile.close());
	return profile;
}

function rows(profile: MemoryProfile) {
	const db = new Database(profile.path, { readonly: true });
	try {
		return db.query("SELECT * FROM memory_profiles").all();
	} finally {
		db.close();
	}
}

test("only positive successes, SIGKILLs and failures above baseline teach the profile", () => {
	const p = profile();
	expect(p.prediction(Infinity)).toBe(0);
	for (const peak of [null, 0, -1]) p.record(peak, 0, COMMAND_MEMORY);
	for (const peak of [small, COMMAND_MEMORY]) p.record(peak, 101, COMMAND_MEMORY);
	expect(rows(p)).toEqual([]);
	p.record(small, 0, COMMAND_MEMORY);
	p.record(small, 137, COMMAND_MEMORY);
	p.record(17 * GiB, 101, COMMAND_MEMORY);
	p.record(2 * GiB, 101, LIGHT_MEMORY);
	expect(rows(p)).toMatchObject([
		{ samples_json: JSON.stringify([small, small, 17 * GiB, 2 * GiB]), sample_count: 4, p90_bytes: 17 * GiB },
	]);
	expect(p.prediction(8 * GiB)).toBe(8 * GiB);
});

test("nearest-rank p90 over the last twenty samples in arrival order", () => {
	const p = profile();
	const values = Array.from({ length: 50 }, (_, i) => ((i * 17) % 53) + 1);
	for (const [i, peak] of values.entries()) {
		p.record(peak, 0, COMMAND_MEMORY);
		const window = values.slice(Math.max(0, i - 19), i + 1);
		const rank = window.find(
			(candidate) => window.filter((n) => n <= candidate).length === Math.ceil((window.length * 9) / 10),
		)!;
		expect(rows(p)).toMatchObject([
			{ samples_json: JSON.stringify(window), sample_count: window.length, p90_bytes: rank },
		]);
	}
});

test("only the digest of the unwrapped argv and the origin slug identify a standalone command", () => {
	const cwd = initRepository(tempDir());
	git(cwd, ["remote", "add", "origin", "https://name:private@example.org/owner/project.git"]);
	const command = ["build", "--secret=private"];
	const p = profile(cwd, ["nice", "-n", "10", ...command]);
	p.record(7 * GiB, 0, COMMAND_MEMORY);
	expect(basename(p.path)).toBe(`profiles-v1-${hostname()}.sqlite`);
	expect(rows(p)).toMatchObject([
		{ repo_key: "owner/project", command_key: createHash("sha256").update(JSON.stringify(command)).digest("hex") },
	]);
	expect(JSON.stringify(rows(p))).not.toContain("private");
});

test("a corrupt profile is set aside independently of live leases", () => {
	const p = profile();
	writeFileSync(p.path, "bad database".repeat(100));
	const warn = spyOn(process.stderr, "write").mockImplementation(() => true);
	try {
		p.record(GiB, 0, COMMAND_MEMORY);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("damaged memory profiles"));
		expect(readdirSync(dirname(p.path)).some((name) => name.endsWith(".corrupt"))).toBe(true);
		expect(rows(p)).toMatchObject([{ p90_bytes: GiB }]);
	} finally {
		warn.mockRestore();
	}
});

const unshare = ["--user", "--map-root-user", "--pid", "--fork", "--mount-proc"];
const pidNamespaceAvailable =
	process.platform === "linux" &&
	spawnSync("unshare", [...unshare, process.execPath, "-e", 'require("node:fs").readFileSync("/proc/1/stat")'])
		.status === 0;
test.if(pidNamespaceAvailable)("another PID namespace sees the same warm profile and its own ledger", () => {
	const state = tempDir();
	const cwd = tempDir();
	const p = profile(cwd, ["build"], state);
	p.record(8 * GiB, 0, COMMAND_MEMORY);
	const module = fileURLToPath(new URL("../src/ci/", import.meta.url));
	const script = `
			import { MemoryProfile } from ${JSON.stringify(join(module, "memory-profile.ts"))};
			import { LeaseLedger } from ${JSON.stringify(join(module, "lease-ledger.ts"))};
			const p = new MemoryProfile(process.env, ${JSON.stringify(cwd)}, ["build"]);
			console.log(JSON.stringify([new LeaseLedger().path,p.path,p.prediction(Infinity)]));
			p.close();`;
	const child = spawnSync("unshare", [...unshare, process.execPath, "-e", script], {
		encoding: "utf8",
		env: { ...process.env, XDG_STATE_HOME: state },
	});
	expect(child.status, child.stderr).toBe(0);
	const [ledger, path, prediction] = JSON.parse(child.stdout);
	expect(ledger).not.toBe(testLedger(undefined, state).path);
	expect([path, prediction]).toEqual([p.path, Math.ceil(8 * GiB * 1.1)]);
});

/** Feed the supervisor's measurements into the real admission and persistence paths. */
function measured() {
	const state = tempDir();
	const ledger = testLedger(undefined, state);
	const env = { XDG_STATE_HOME: state, XDG_CONFIG_HOME: tempDir(), CI: "true" };
	const notices: string[] = [];
	const outcome = { peak: null as number | null, exit: 0, cancel: false };
	const scope = spyOn(supervision, "scopeUnit").mockReturnValue(join(state, "test.scope"));
	const monitor = spyOn(supervision, "supervise").mockImplementation(async (_cmd, _env, _cancel, options) => {
		options!.onMetrics?.({ cpuMs: null, peakMemBytes: null, peakRssBytes: outcome.peak });
		return outcome.exit;
	});
	onTestEnd(async () => {
		monitor.mockRestore();
		scope.mockRestore();
	});
	const run = async (
		cwd: string,
		options: { profileKey?: string; quick?: boolean; memory?: number } = {},
		command = ["build"],
	) => {
		const cancel = canceller();
		let held: Lease | undefined;
		const code = await gate(command, {
			host: testHost({ available: COMMAND_MEMORY }),
			...options,
			run: {
				env,
				cwd,
				cancel,
				output: () => {},
				say: (message) => notices.push(message),
				tree: () => null,
				admitted: () => {
					held = ledger.leases()[0];
					if (outcome.cancel) cancel.stop("SIGTERM");
					return {};
				},
			},
		});
		expect(code).toBe(outcome.cancel ? 143 : outcome.exit);
		return held;
	};
	return { run, outcome, state, notices };
}

test("a fresh linked worktree reserves its sibling's peak even when only the solo floor is free", async () => {
	const cwd = initRepository(tempDir());
	git(cwd, ["commit", "--allow-empty", "-m", "base"]);
	const sibling = tempDir();
	git(cwd, ["worktree", "add", "--detach", sibling]);
	const { run, outcome, state } = measured();
	outcome.peak = 17 * GiB;
	outcome.exit = 101;
	expect(await run(cwd)).toMatchObject({ predictedBytes: COMMAND_MEMORY });
	outcome.peak = null;
	outcome.exit = 0;
	expect(await run(sibling)).toMatchObject({
		cpus: COMMAND_CPUS,
		predictedBytes: Math.ceil(17 * GiB * 1.1),
		light: false,
	});
	expect(rows(profile(cwd, ["build"], state))).toMatchObject([
		{ repo_key: realpathSync(join(cwd, ".git")), sample_count: 1 },
	]);
	for (const memory of [LIGHT_MEMORY, 24 * GiB])
		expect(await run(sibling, { memory })).toMatchObject({ predictedBytes: memory, light: memory === LIGHT_MEMORY });
});

test("learning never grants light CPUs or backfill and takes backfill away from an oversized quick task", async () => {
	const { run, outcome, state } = measured();
	const cwd = tempDir();
	const p = profile(cwd, ["build"], state);
	p.record(700 * 2 ** 20, 0, COMMAND_MEMORY);
	const ordinary = { cpus: COMMAND_CPUS, predictedBytes: COMMAND_MEMORY, light: false };
	expect(await run(cwd)).toMatchObject(ordinary);
	for (let i = 0; i < 20; i++) p.record(small, 0, COMMAND_MEMORY);
	expect(await run(cwd)).toMatchObject(ordinary);
	const quick = { quick: true, profileKey: "task:test:a" };
	outcome.peak = 2 * GiB;
	expect(await run(cwd, quick)).toMatchObject({ cpus: LIGHT_CPUS, predictedBytes: LIGHT_MEMORY, light: true });
	outcome.peak = null;
	expect(await run(cwd, quick)).toMatchObject({
		cpus: LIGHT_CPUS,
		predictedBytes: Math.ceil(2 * GiB * 1.1),
		light: false,
	});
	expect(await run(cwd, { ...quick, profileKey: "task:test:b" })).toMatchObject({
		predictedBytes: LIGHT_MEMORY,
		light: true,
	});
	expect(await run(cwd, { ...quick, memory: LIGHT_MEMORY })).toMatchObject({
		predictedBytes: LIGHT_MEMORY,
		light: true,
	});
});

test("external cancellation and nested standalone gates never teach a profile", async () => {
	const { run, outcome, state } = measured();
	outcome.peak = 17 * GiB;
	outcome.cancel = true;
	const cwd = tempDir();
	await run(cwd, { profileKey: "task:test" });
	for (const [key, value] of Object.entries(admittedEnv(state))) stubEnv(key, value);
	stubEnv("QUEST_RUN_TASK", "test");
	expect(await gate(["eslint", "."], { host: testHost() })).toBe(0);
	expect(rows(profile(cwd, ["build"], state))).toEqual([]);
});

test("a wrapper whose nested gates void its peak keeps its default reservation", async () => {
	const { run, outcome, state } = measured();
	const cwd = tempDir();
	const wrapper = ["just", "test"];
	outcome.peak = null; // What the supervisor reports once it saw a nested gate.
	for (let i = 0; i < 2; i++) expect(await run(cwd, {}, wrapper)).toMatchObject({ predictedBytes: COMMAND_MEMORY });
	expect(rows(profile(cwd, wrapper, state))).toEqual([]);
});

test("profile read and write failures leave the reservation and exit status intact", async () => {
	const { run, outcome, state, notices } = measured();
	const cwd = tempDir();
	const p = profile(cwd, ["build"], state);
	p.record(GiB, 0, COMMAND_MEMORY);
	const db = new Database(p.path);
	try {
		db.run("UPDATE memory_profiles SET p90_bytes = 'invalid', samples_json = 'invalid'");
	} finally {
		db.close();
	}
	outcome.exit = 137;
	outcome.peak = GiB;
	expect(await run(cwd)).toMatchObject({ predictedBytes: COMMAND_MEMORY });
	expect(notices).toEqual([
		expect.stringContaining("invalid memory profile peak"),
		expect.stringContaining("cannot profile memory"),
	]);
});
