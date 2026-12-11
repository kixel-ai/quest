import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";

import { expect, test } from "bun:test";

import {
	type CacheSavingsSummary,
	HOST_METRICS_AGE,
	HOST_METRICS_LIMITS,
	type HostMetricsUpload,
	type HostRollup,
	type UnitSaving,
	classifyCgroup,
	parseHostLogEntry,
	parseHostMetrics,
} from "../packages/core/src/core";
import {
	type Bucket,
	type HostMetricsDependencies,
	type Sample,
	accumulate,
	drainLog,
	hostMetricsPass,
	metricsDirectory,
	nixStoreBytes,
	questTasksBytes,
	readSample,
	rollup,
} from "../packages/cli/src/host-metrics";
import { tempDir } from "./fixture";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-11-30T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

function write(path: string, text: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

/** A cgroup's counters, as the fixture writes them. */
interface Group {
	cpu: number;
	mem?: number;
	read?: number;
	psi?: number;
}

/** The counters a fixture `/proc` and `/sys` tree reports at one instant. */
interface Host {
	btime: number;
	/** `/proc/stat` user, system, idle, iowait, steal, in USER_HZ ticks. */
	user: number;
	system: number;
	idle: number;
	majorFaults: number;
	psi: number;
	diskSectors: number;
	tailscaleRx: number;
	ethRx: number;
	vethRx: number;
	groups: Record<string, Group>;
}

const base = (): Host => ({
	btime: 1_700_000_000,
	user: 1000,
	system: 500,
	idle: 10_000,
	majorFaults: 10,
	psi: 1_000_000,
	diskSectors: 100,
	tailscaleRx: 1000,
	ethRx: 5000,
	vethRx: 777,
	groups: {
		"/": { cpu: 100_000_000 },
		"/system.slice/nix-daemon.service": { cpu: 10_000_000, mem: 100, read: 10, psi: 1000 },
		"/user.slice/user-1000.slice/user@1000.service/background.slice": { cpu: 20_000_000, mem: 300, read: 0 },
		"/user.slice/user-1000.slice/user@1000.service/background.slice/quest-gate-1.scope": {
			cpu: 5_000_000,
			mem: 50,
		},
		"/user.slice/user-1000.slice/user@1000.service/app.slice/quest-records.service": { cpu: 1_000_000, mem: 20 },
		"/user.slice/user-1000.slice/user@1000.service/app.slice/agent.scope/quest-worktree-9.scope": {
			cpu: 2_000_000,
			mem: 40,
		},
		"/ci.slice": { cpu: 3_000_000, mem: 60 },
	},
});

/** Write `host` as a `/proc` and `/sys` tree under a fresh root, replacing what an earlier write left. */
function writeHost(root: string, host: Host) {
	const proc = (file: string, text: string) => write(join(root, "proc", file), text);
	proc(
		"stat",
		`cpu  ${host.user} 0 ${host.system} ${host.idle} 7 0 0 3 0 0\ncpu0 1 1 1 1 1 1 1 1 0 0\nbtime ${host.btime}\n`,
	);
	proc(
		"meminfo",
		"MemTotal:       16000000 kB\nMemFree:         2000000 kB\nMemAvailable:    8000000 kB\n" +
			"SwapTotal:       1000000 kB\nSwapFree:         900000 kB\n",
	);
	proc("vmstat", `pgmajfault ${host.majorFaults}\noom_kill 0\n`);
	for (const resource of ["cpu", "memory", "io"])
		proc(
			`pressure/${resource}`,
			`some avg10=0.00 avg60=0.00 avg300=0.00 total=${host.psi}\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=${host.psi / 2}\n`,
		);
	const disk = (name: string) =>
		`259 0 ${name} 1 0 ${host.diskSectors} 0 1 0 ${host.diskSectors} 0 0 40 0 0 0 0 0 0\n`;
	proc("diskstats", disk("nvme0n1") + disk("nvme0n1p1") + disk("dm-0"));
	write(join(root, "sys", "block", "nvme0n1", "device", "uevent"), "");
	write(join(root, "sys", "block", "dm-0", "uevent"), "");
	const iface = (name: string, rx: number) => `${name}: ${rx} 0 0 1 0 0 0 0 ${rx * 2} 0 0 2 0 0 0 0\n`;
	proc(
		"net/dev",
		"Inter-|   Receive\n face |bytes\n" +
			iface("lo", 999) +
			iface("eth0", host.ethRx) +
			iface("tailscale0", host.tailscaleRx) +
			iface("veth1", host.vethRx),
	);
	write(join(root, "sys", "class", "net", "eth0", "device", "uevent"), "");
	proc("loadavg", "1.50 1.00 0.50 1/100 1\n");
	proc(
		"cpuinfo",
		"processor\t: 0\nmodel name\t: Fixture CPU\nphysical id\t: 0\ncore id\t\t: 0\n\nprocessor\t: 1\nmodel name\t: Fixture CPU\nphysical id\t: 0\ncore id\t\t: 0\n",
	);
	const mount = join(root, "sys", "fs", "cgroup");
	write(join(mount, "cgroup.controllers"), "cpu memory io\n");
	for (const [path, group] of Object.entries(host.groups)) {
		const dir = path === "/" ? mount : join(mount, path);
		if (group.cpu >= 0) write(join(dir, "cpu.stat"), `usage_usec ${group.cpu}\nuser_usec 0\n`);
		if (group.mem !== undefined) {
			write(join(dir, "memory.current"), `${group.mem + 7}\n`);
			write(join(dir, "memory.stat"), "anon 1\ninactive_file 7\n");
		}
		write(join(dir, "io.stat"), `259:0 rbytes=${group.read ?? 0} wbytes=0 rios=0 wios=0\n`);
		if (group.psi !== undefined && path !== "/")
			for (const resource of ["cpu", "memory", "io"])
				write(join(dir, `${resource}.pressure`), `some total=${group.psi}\nfull total=0\n`);
	}
}

function linuxDeps(root: string, env: NodeJS.ProcessEnv, clock = { now: T0 }): HostMetricsDependencies {
	return {
		env,
		fetch: (() => {
			throw new Error("unexpected fetch");
		}) as unknown as typeof fetch,
		now: () => clock.now,
		sleep: async () => {},
		host: "fixture",
		platform: "linux",
		root,
		slots: () => ({ agents: 1, gates: 2, queued: 3 }),
		nixStoreBytes: async () => 1234,
	};
}

function emptyBucket(start: number): Bucket {
	return {
		start,
		samples: 0,
		cpu: { user: 0, system: 0, iowait: null, idle: 0, steal: null },
		load: null,
		cgroupSamples: 0,
		groups: null,
		memUsed: [],
		memAvailMin: Number.MAX_SAFE_INTEGER,
		swapMax: null,
		majorFaults: null,
		oomKills: null,
		psi: null,
		diskFreeMin: null,
		diskTotal: null,
		diskRead: null,
		diskWrite: null,
		diskIoTimeMs: null,
		network: null,
		slots: { activeAgentsMax: 0, activeGatesMax: 0, queuedGatesMax: 0 },
		caches: { questTasksBytes: null, nixStoreBytes: null },
	};
}

/** Roll the given host states, a minute apart from T0, into one hour. */
function rollHosts(
	states: Host[],
	env: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: tempDir(), XDG_CACHE_HOME: tempDir() },
): HostRollup {
	const root = tempDir();
	const bucket = emptyBucket(T0);
	let prev: Sample | null = null;
	states.forEach((state, index) => {
		writeHost(root, state);
		const sample = readSample(linuxDeps(root, env), T0 + index * 60_000);
		accumulate(bucket, prev, sample);
		prev = sample;
	});
	return rollup(bucket, {})!;
}

const GATE_SCOPE = "/user.slice/user-1000.slice/user@1000.service/background.slice/quest-gate-1.scope";
const BACKGROUND = "/user.slice/user-1000.slice/user@1000.service/background.slice";

test("cgroups classify by Quest's own scopes, standard units, and configured prefixes first", () => {
	expect(classifyCgroup("/")).toBe("other");
	expect(classifyCgroup("/system.slice")).toBeNull();
	expect(classifyCgroup("/system.slice/nix-daemon.service")).toBe("nix");
	expect(classifyCgroup(BACKGROUND)).toBe("gated");
	expect(classifyCgroup("/user.slice/x/background.slice")).toBeNull();
	expect(classifyCgroup(GATE_SCOPE)).toBe("gated");
	expect(classifyCgroup("/user.slice/a/quest-worktree-1.scope")).toBe("worktree");
	expect(classifyCgroup("/user.slice/user-1000.slice/user@1000.service/app.slice/quest-records.service")).toBe(
		"sender",
	);
	expect(classifyCgroup("/ci.slice/runner.service", { ci: ["/ci.slice"] })).toBe("ci");
	expect(classifyCgroup("/system.slice/nix-daemon.service", { land: ["/system.slice"] })).toBe("land");
});

test("the Linux sampler rolls deltas into exclusive workload groups from /proc and /sys alone", () => {
	const first = base();
	const second = base();
	second.user += 600;
	second.system += 100;
	second.idle += 5000;
	second.majorFaults += 4;
	second.psi += 3000;
	second.diskSectors += 8;
	second.tailscaleRx += 10;
	second.ethRx += 100;
	second.vethRx += 1_000_000;
	const g = second.groups;
	g["/"]!.cpu += 10_000_000;
	g["/system.slice/nix-daemon.service"]!.cpu += 1_000_000;
	g["/system.slice/nix-daemon.service"]!.read! += 4096;
	g["/system.slice/nix-daemon.service"]!.psi! += 2000;
	g[BACKGROUND]!.cpu += 4_000_000;
	// The gate scope ended in the interval, so its last use stays in background.slice; both are gated.
	delete g[GATE_SCOPE];
	// The worktree scope sits inside an ungrouped agent scope, so it starts its own group under the root.
	g["/user.slice/user-1000.slice/user@1000.service/app.slice/agent.scope/quest-worktree-9.scope"]!.cpu += 500_000;
	g["/user.slice/user-1000.slice/user@1000.service/app.slice/quest-records.service"]!.cpu += 250_000;
	g["/ci.slice"]!.cpu += 2_000_000;
	const result = rollHosts([first, second]);
	expect(result.samples).toBe(2);
	expect(result.cpu.userMs).toBe(6000);
	expect(result.cpu.systemMs).toBe(1000);
	expect(result.cpu.idleMs).toBe(50_000);
	expect(result.cpu.iowaitMs).toBe(0);
	expect(result.cpu.load1mMean).toBe(1.5);
	const groups = result.cpu.groups!;
	expect(Object.keys(groups).sort()).toEqual(["gated", "nix", "other", "sender", "worktree"]);
	expect(groups.nix!.cpuMs).toBe(1000);
	expect(groups.nix!.ioReadBytes).toBe(4096);
	expect(groups.nix!.psiCpuSomeMs).toBe(2);
	expect(groups.gated!.cpuMs).toBe(4000);
	expect(groups.worktree!.cpuMs).toBe(500);
	expect(groups.sender!.cpuMs).toBe(250);
	// The root's delta less every group nested in it: 10s - 1 - 4 - 0.5 - 0.25 s; ci.slice is unconfigured, so other.
	expect(groups.other!.cpuMs).toBe(4250);
	expect(groups.other!.psiCpuSomeMs).toBeNull();
	// Memory is exclusive: the root's in-use memory less its nested groups'.
	expect(groups.gated!.memMaxBytes).toBe(300);
	expect(groups.nix!.memMeanBytes).toBe(100);
	expect(result.memory.usedMaxBytes).toBe(8_000_000 * 1024);
	expect(result.memory.swapUsedMaxBytes).toBe(100_000 * 1024);
	expect(result.memory.majorFaults).toBe(4);
	expect(result.psi!.cpuSome).toBe(3);
	expect(result.psi!.cpuFull).toBe(1.5);
	// Only the whole physical disk counts, not its partition or device-mapper volume.
	expect(result.disk.readBytes).toBe(8 * 512);
	// Loopback and the veth pair are skipped; the tunnel is overlay.
	expect(result.network).toEqual({
		overlayRxBytes: 10,
		overlayTxBytes: 20,
		physicalRxBytes: 100,
		physicalTxBytes: 200,
		rxDrops: 0,
		txDrops: 0,
	});
	expect(result.slots).toEqual({ activeAgentsMax: 1, activeGatesMax: 2, queuedGatesMax: 3 });
	parseUpload([result]);
});

test("a configured prefix starts its own group and an unconfigured optional group stays out", () => {
	const first = base();
	const second = base();
	second.groups["/"]!.cpu += 10_000_000;
	second.groups["/ci.slice"]!.cpu += 2_000_000;
	const root = tempDir();
	const config = tempDir();
	write(join(config, "quest", "config.json"), JSON.stringify({ telemetry: { cgroupGroups: { ci: ["/ci.slice"] } } }));
	const env = { XDG_CONFIG_HOME: config, XDG_CACHE_HOME: tempDir() };
	const bucket = emptyBucket(T0);
	writeHost(root, first);
	const a = readSample(linuxDeps(root, env), T0);
	accumulate(bucket, null, a);
	writeHost(root, second);
	accumulate(bucket, a, readSample(linuxDeps(root, env), T0 + 60_000));
	const groups = rollup(bucket, { ci: ["/ci.slice"] })!.cpu.groups!;
	expect(groups.ci!.cpuMs).toBe(2000);
	expect(groups.other!.cpuMs).toBe(8000);
	expect(groups.agents).toBeUndefined();
	expect(groups.land).toBeUndefined();
});

test("a root without cpu.stat attributes the host's busy CPU from /proc/stat", () => {
	const first = base();
	const second = base();
	first.groups["/"]!.cpu = -1;
	second.groups["/"]!.cpu = -1;
	second.user += 600;
	second.system += 100;
	second.groups["/ci.slice"]!.cpu += 2_000_000;
	// 7 s busy from /proc/stat; ci.slice is unconfigured, so it stays in other too.
	expect(rollHosts([first, second]).cpu.groups!.other!.cpuMs).toBe(7000);
});

test("changing the configured prefixes adds no cgroup deltas for that interval", () => {
	const root = tempDir();
	const config = tempDir();
	const env = { XDG_CONFIG_HOME: config, XDG_CACHE_HOME: tempDir() };
	const second = base();
	second.groups["/"]!.cpu += 10_000_000;
	writeHost(root, base());
	const bucket = emptyBucket(T0);
	const a = readSample(linuxDeps(root, env), T0);
	accumulate(bucket, null, a);
	write(join(config, "quest", "config.json"), JSON.stringify({ telemetry: { cgroupGroups: { ci: ["/ci.slice"] } } }));
	writeHost(root, second);
	accumulate(bucket, a, readSample(linuxDeps(root, env), T0 + 60_000));
	const groups = rollup(bucket, { ci: ["/ci.slice"] })!.cpu.groups!;
	// Without the guard, ci.slice's lifetime 3 s would land in this one minute.
	expect(groups.ci!.cpuMs).toBe(0);
	expect(groups.other!.cpuMs).toBe(0);
});

test("an interval spanning a reboot or a long gap adds no counters, and a counter that went back adds none", () => {
	const first = base();
	const rebooted = base();
	rebooted.btime += 100;
	rebooted.user = 10;
	rebooted.groups["/"]!.cpu = 5;
	const result = rollHosts([first, rebooted]);
	expect(result.samples).toBe(2);
	expect(result.cpu.userMs).toBe(0);
	expect(result.cpu.groups!.other!.cpuMs).toBe(0);

	const root = tempDir();
	const env = { XDG_CONFIG_HOME: tempDir(), XDG_CACHE_HOME: tempDir() };
	writeHost(root, base());
	const a = readSample(linuxDeps(root, env), T0);
	const later = base();
	later.user += 100;
	writeHost(root, later);
	const bucket = emptyBucket(T0);
	accumulate(bucket, a, readSample(linuxDeps(root, env), T0 + 10 * 60_000));
	expect(bucket.cpu.user).toBe(0);

	// A recreated interface's counter fell: it adds nothing rather than a negative or a whole lifetime.
	const reset = base();
	reset.ethRx = 10;
	reset.user += 1;
	expect(rollHosts([base(), reset]).network!.physicalRxBytes).toBe(0);
});

test("macOS and Windows report valid rollups with Linux-only fields null", () => {
	for (const platform of ["darwin", "win32"] as const) {
		const env = { XDG_CONFIG_HOME: tempDir(), XDG_CACHE_HOME: tempDir() };
		const deps = { ...linuxDeps("/nonexistent", env), platform };
		const bucket = emptyBucket(T0);
		const a = readSample(deps, T0);
		accumulate(bucket, null, a);
		accumulate(bucket, a, readSample(deps, T0 + 60_000));
		const result = rollup(bucket, {})!;
		expect(result.psi).toBeNull();
		expect(result.cpu.groups).toBeNull();
		expect(result.cpu.iowaitMs).toBeNull();
		expect(result.network).toBeNull();
		expect(result.memory.majorFaults).toBeNull();
		if (platform === "win32") expect(result.cpu.load1mMean).toBeNull();
		parseUpload([result], platform);
	}
});

test("cache sizes come from one flat listing and a read-only database query", async () => {
	const cache = tempDir();
	expect(questTasksBytes({ XDG_CACHE_HOME: cache })).toBeNull();
	const tasks = join(cache, "quest", "tasks");
	write(join(tasks, "a"), "x".repeat(10));
	write(join(tasks, "b"), "y".repeat(5));
	// A subdirectory is neither walked nor counted.
	write(join(tasks, "nested", "c"), "z".repeat(1000));
	expect(questTasksBytes({ XDG_CACHE_HOME: cache })).toBe(15);

	expect(await nixStoreBytes(join(tempDir(), "missing.sqlite"))).toBeNull();
	const path = join(tempDir(), "db.sqlite");
	const db = new Database(path);
	db.run("CREATE TABLE ValidPaths (id INTEGER PRIMARY KEY, narSize INTEGER)");
	db.run("INSERT INTO ValidPaths (narSize) VALUES (100), (250)");
	db.close();
	expect(await nixStoreBytes(path)).toBe(350);
	const other = join(tempDir(), "other.sqlite");
	new Database(other).close();
	expect(await nixStoreBytes(other)).toBeNull();
});

function spec(platform = "linux") {
	return {
		host: "fixture",
		os: platform,
		arch: "x64",
		cpuModel: "Fixture CPU",
		physicalCores: 1,
		logicalCores: 2,
		memTotalBytes: 16e9,
		diskTotalBytes: null,
		isBattery: false,
	};
}

const gateRun = (start: number) => ({
	kind: "gate",
	context: "agent",
	repository: "kixel-ai/quest",
	command: "just check",
	recipe: "check",
	task: null,
	crate: null,
	start: iso(start),
	admitted: iso(start + 1000),
	end: iso(start + 5000),
	waitReason: "load",
	exit: 0,
	cancelled: false,
	cpuMs: 1.5,
	peakMemBytes: 100,
	ioReadBytes: null,
	ioWriteBytes: null,
	cpuUserMs: null,
	cpuSystemMs: null,
	cpuThrottledMs: null,
	peakSwapBytes: null,
	oomKills: 0,
	memHighEvents: null,
	ioReadOps: null,
	ioWriteOps: null,
	psiCpuMs: null,
	psiMemMs: null,
	psiIoMs: null,
	harness: "claude",
	session: "0f18849e-1c60-4c6b-9f6e-7f6e3483aaaa",
});

const savings = (at: number) => ({
	kind: "run",
	at: iso(at),
	repository: null,
	tier: "pr",
	devShellEvalMs: 10,
	devShellCaptureMs: null,
	nix: {
		substituters: { "cache.nixos.org": { paths: 2, downloadBytes: 100 }, peer: { paths: 1, downloadBytes: 0 } },
		builds: 0,
	},
	units: [
		{
			unit: "test:quest-core",
			task: "test",
			crate: "quest-core",
			outcome: "hit-remote",
			baselineProvenance: "remote",
			seconds: null,
			cpuMs: null,
			peakMemBytes: null,
			savedSeconds: 4,
			savedCpuMs: 4000,
			savedPeakMemBytes: 1e6,
			remoteLatencyMs: 30,
			reportBytes: null,
		},
	],
});

const scrape = (start: number) => ({
	kind: "scrape",
	source: "mbx",
	start: iso(start),
	end: iso(start + HOUR),
	counters: { actionHits: 4, actionMisses: null },
});

function parseUpload(rollups: HostRollup[], platform = "linux"): HostMetricsUpload {
	return parseHostMetrics(
		{
			host: "fixture",
			at: iso(T0 + HOUR),
			spec: spec(platform),
			rollups,
			gateRuns: [],
			admitWaits: [],
			cacheSavings: [],
			cacheScrapes: [],
		},
		T0 + HOUR,
	);
}

test("parseHostMetrics keeps a valid upload whole and refuses any malformed or stale part", () => {
	const now = T0 + HOUR;
	const upload = {
		host: "fixture",
		at: iso(now),
		spec: spec(),
		rollups: [rollHosts([base(), base()])],
		// An older sender's run carries no per-reason split.
		gateRuns: [gateRun(T0), { ...gateRun(T0), waited: { load: 600, memory: 0, queue: 400 } }],
		admitWaits: [{ kind: "agent-admit", start: iso(T0), end: iso(T0 + 1), waitReason: "memory" }],
		cacheSavings: [savings(T0)],
		cacheScrapes: [scrape(T0)],
	};
	expect(parseHostMetrics(upload, now)).toEqual(upload as HostMetricsUpload);
	const broken = (change: (copy: any) => void) => {
		const copy = structuredClone(upload);
		change(copy);
		return () => parseHostMetrics(copy, now);
	};
	expect(broken((c) => (c.extra = 1))).toThrow("unknown field extra");
	expect(broken((c) => (c.gateRuns[0].argv = ["secret"]))).toThrow("unknown field argv");
	expect(broken((c) => delete c.gateRuns[1].waited.queue)).toThrow("waited lacks queue");
	expect(broken((c) => (c.gateRuns[1].waited.priority = 1))).toThrow("unknown field priority");
	expect(broken((c) => (c.gateRuns[1].waited.load = -1))).toThrow("waited load");
	expect(broken((c) => (c.gateRuns[1].waited.memory = 0.5))).toThrow("waited memory");
	expect(broken((c) => (c.gateRuns[1].waited = null))).toThrow("waited is not an object");
	expect(broken((c) => (c.rollups[0].cpu.userMs = -1))).toThrow("userMs");
	expect(broken((c) => (c.rollups[0].cpu.groups.build = c.rollups[0].cpu.groups.other))).toThrow("group name");
	expect(broken((c) => (c.gateRuns[0].command = "curl -H token"))).toThrow("command");
	expect(broken((c) => (c.gateRuns[0].command = "nix develop ?; lake build"))).not.toThrow();
	expect(broken((c) => (c.gateRuns[0].command = "nix develop ? x"))).toThrow("command");
	expect(broken((c) => (c.gateRuns[0].recipe = "check; rm"))).toThrow("recipe");
	expect(broken((c) => (c.gateRuns[0].repository = "https://x@github.com/a/b"))).toThrow("repository");
	expect(broken((c) => (c.cacheSavings[0].units[0].unit = "other"))).toThrow("unit's name");
	// A unit or gate run names a scoped npm package up to 200 characters, or a legacy dotted identifier.
	const named = (crate: string) => {
		const copy: any = structuredClone(upload);
		copy.gateRuns[0].crate = crate;
		copy.cacheSavings[0].units[0] = { ...copy.cacheSavings[0].units[0], unit: `test:${crate}`, crate };
		return parseHostMetrics(copy, now);
	};
	const scoped = `@kixel-ai/${"p".repeat(120)}`;
	expect(named(scoped).cacheSavings[0]!.units[0]!.crate).toBe(scoped);
	expect(named(scoped).gateRuns[0]!.crate).toBe(scoped);
	expect(named("legacy.crate.v1").cacheSavings[0]!.units[0]!.crate).toBe("legacy.crate.v1");
	expect(() => named(`@kixel-ai/${"p".repeat(200)}`)).toThrow("crate is malformed");
	expect(() => named("@Kixel/Upper")).toThrow("crate is malformed");
	expect(() => named("../secret")).toThrow("crate is malformed");
	expect(broken((c) => (c.gateRuns[0].task = "@s/task"))).toThrow("task is malformed");
	const baseline = { task: "test", seconds: 2, cpuMs: 2500 };
	expect(
		broken(
			(c) => (c.cacheSavings[0].cargoBaselines = Array(HOST_METRICS_LIMITS.cargoBaselines + 1).fill(baseline)),
		),
	).toThrow("cargoBaselines is not an array of at most");
	expect(broken((c) => (c.cacheSavings[0].cargoBaselines = [baseline, baseline]))).toThrow("baseline's task repeats");
	expect(broken((c) => (c.cacheSavings[0].cargoBaselines = [{ ...baseline, cpuMs: -1 }]))).toThrow(
		"baseline's cpuMs",
	);
	expect(
		broken((c) => (c.cacheSavings[0].nix.substituters["https://user:pw@cache"] = { paths: 0, downloadBytes: 0 })),
	).toThrow("substituter");
	expect(broken((c) => (c.cacheScrapes[0].source = "redis"))).toThrow("source");
	expect(broken((c) => (c.gateRuns[0].start = iso(now - HOST_METRICS_AGE - 1)))).toThrow("last week");
	expect(broken((c) => (c.rollups[0].start = iso(T0 + 1)))).toThrow("clock hour");
	expect(broken((c) => (c.spec.host = "other"))).toThrow("spec's host");
	expect(broken((c) => delete c.rollups[0].psi)).toThrow("lacks psi");
});

test("a unit takes a digest, pass flag, and lookup and finish times only under the epic's null and ordering rules", () => {
	const now = T0 + HOUR;
	const digest = "a".repeat(64);
	const ran = {
		...savings(T0).units[0]!,
		outcome: "ran",
		baselineProvenance: null,
		seconds: 1,
		cpuMs: 1000,
		savedSeconds: null,
		savedCpuMs: null,
		savedPeakMemBytes: null,
		remoteLatencyMs: null,
		digest,
		passed: false,
		lookedUpAt: iso(T0 + 10),
		finishedAt: iso(T0 + 20),
	};
	const hit = { ...savings(T0).units[0]!, digest, passed: null, lookedUpAt: iso(T0 + 10), finishedAt: null };
	const parse = (unit: object) => parseHostLogEntry({ ...savings(T0), units: [unit] }, now) as CacheSavingsSummary;
	expect(parse(ran).units[0]).toEqual(ran as UnitSaving);
	expect(parse(hit).units[0]).toEqual(hit as UnitSaving);
	// Absent fields stay absent, as an upload from a sender that predates them carries none.
	expect(parse(savings(T0).units[0]!).units[0]).toEqual(savings(T0).units[0] as UnitSaving);
	expect(parse({ ...ran, digest: null, lookedUpAt: null }).units[0]).toMatchObject({
		digest: null,
		lookedUpAt: null,
	});
	expect(() => parse({ ...ran, digest: "A".repeat(64) })).toThrow("digest is malformed");
	expect(() => parse({ ...ran, digest: "a".repeat(63) })).toThrow("digest is malformed");
	expect(() => parse({ ...hit, passed: true })).toThrow("passed is not a boolean exactly when it ran");
	expect(() => parse({ ...hit, outcome: "skipped-diff", passed: false })).toThrow("exactly when it ran");
	expect(() => parse({ ...ran, passed: null })).toThrow("exactly when it ran");
	expect(() => parse({ ...ran, passed: "yes" })).toThrow("a unit's passed");
	expect(() => parse({ ...ran, lookedUpAt: iso(T0 - 1) })).toThrow("lookedUpAt is before its run's at");
	expect(() => parse({ ...ran, finishedAt: iso(T0 + 9) })).toThrow("finishedAt is before its lookedUpAt");
	expect(() => parse({ ...ran, lookedUpAt: null, finishedAt: iso(T0 - 1) })).toThrow("finishedAt is before");
	expect(() => parse({ ...hit, finishedAt: iso(T0 + 20) })).toThrow("finishedAt is set though it did not run");
	expect(() => parse({ ...ran, finishedAt: iso(now + HOUR) })).toThrow("last week");
});

test("draining reads only top-level daily logs, skips stale and malformed lines, and resumes at its cursor", () => {
	const dir = tempDir();
	const now = T0 + HOUR;
	const line = (value: unknown) => `\n${JSON.stringify(value)}\n`;
	write(join(dir, "2026-11-01.jsonl"), line(gateRun(Date.parse("2026-11-01T00:00:00Z"))));
	write(
		join(dir, "2026-11-30.jsonl"),
		line(gateRun(T0)) + "\n{not json\n" + line({ kind: "gate", bogus: true }) + line(scrape(T0)) + '{"kind":"gate"',
	);
	write(join(dir, "exits", "2026-11-30.jsonl"), line(gateRun(T0 + 1)));
	write(join(dir, "scrape.json"), "{}");
	const lists = { gateRuns: [], admitWaits: [], cacheSavings: [], cacheScrapes: [] };
	const cursor = drainLog(dir, undefined, now, lists);
	expect(lists.gateRuns).toHaveLength(1);
	expect(lists.cacheScrapes).toHaveLength(1);
	// The unfinished last line waits for its newline.
	const size = readFileSync(join(dir, "2026-11-30.jsonl")).length;
	expect(cursor).toEqual({ day: "2026-11-30", offset: size - '{"kind":"gate"'.length });
	writeFileSync(
		join(dir, "2026-11-30.jsonl"),
		readFileSync(join(dir, "2026-11-30.jsonl"), "utf8").replace(/\{"kind":"gate"$/, "") + line(savings(T0)),
	);
	const more = { gateRuns: [], admitWaits: [], cacheSavings: [], cacheScrapes: [] };
	drainLog(dir, cursor, now, more);
	expect(more.cacheSavings).toHaveLength(1);
	expect(more.gateRuns).toHaveLength(0);
});

test("a logged gate run's local working-set peak is checked but never drained into the upload", () => {
	const dir = tempDir();
	const now = T0 + HOUR;
	const line = (value: unknown) => `${JSON.stringify(value)}\n`;
	write(
		join(dir, "2026-11-30.jsonl"),
		line({ ...gateRun(T0), peakWorkingSetBytes: 4096 }) +
			line({ ...gateRun(T0 + 1), peakWorkingSetBytes: null }) +
			// An older line, from before the field.
			line(gateRun(T0 + 2)) +
			line({ ...gateRun(T0 + 3), peakWorkingSetBytes: -1 }) +
			line({ ...gateRun(T0 + 4), peakWorkingSetBytes: "4096" }),
	);
	const lists = { gateRuns: [], admitWaits: [], cacheSavings: [], cacheScrapes: [] };
	drainLog(dir, undefined, now, lists);
	expect(lists.gateRuns).toEqual([gateRun(T0), gateRun(T0 + 1), gateRun(T0 + 2)]);
});

/** A host opted in to host metrics with an ingest server, whose answers the test scripts. */
function optedIn(answers: (() => Response)[] = []) {
	const env: NodeJS.ProcessEnv = {
		XDG_STATE_HOME: tempDir(),
		XDG_CONFIG_HOME: tempDir(),
		XDG_CACHE_HOME: tempDir(),
		QUEST_INGEST_URL: "https://ingest.example",
		QUEST_INGEST_TOKEN: "host-token",
	};
	write(join(env.XDG_CONFIG_HOME!, "quest", "config.json"), JSON.stringify({ telemetry: { hostMetrics: true } }));
	const root = tempDir();
	writeHost(root, base());
	const clock = { now: T0 + 30_000 };
	const posted: { url: string; token: string; body: HostMetricsUpload }[] = [];
	const deps: HostMetricsDependencies = {
		...linuxDeps(root, env, clock),
		fetch: (async (input: string | URL | Request, init?: RequestInit) => {
			posted.push({
				url: String(input),
				token: String((init?.headers as Record<string, string>).authorization),
				body: JSON.parse(String(init?.body)),
			});
			const answer = answers.shift();
			if (answer === undefined) return new Response(null, { status: 204 });
			return answer();
		}) as typeof fetch,
	};
	const queue = () => {
		const dir = metricsDirectory(env);
		const found: string[] = [];
		if (!existsSync(dir)) return found;
		for (const name of readdirSync(dir)) {
			const pending = join(dir, name, "pending");
			if (existsSync(pending)) found.push(...readdirSync(pending));
		}
		return found;
	};
	const log = (value: unknown, at: number) =>
		write(
			join(env.XDG_STATE_HOME!, "quest", "host-runs", `${iso(at).slice(0, 10)}.jsonl`),
			`\n${JSON.stringify(value)}\n`,
		);
	return { env, deps, clock, posted, queue, log };
}

test("an opted-in sender posts the finished hour's rollup with the logs drained since", async () => {
	const host = optedIn();
	host.log(gateRun(T0 + 1000), T0);
	expect(await hostMetricsPass(host.deps)).toEqual([]);
	host.clock.now += 60_000;
	await hostMetricsPass(host.deps);
	expect(host.posted).toHaveLength(0);
	host.clock.now = T0 + HOUR + 5_000;
	const lines = await hostMetricsPass(host.deps);
	expect(lines[0]).toContain("sent host metrics");
	expect(host.posted).toHaveLength(1);
	const { url, token, body } = host.posted[0]!;
	expect(url).toBe("https://ingest.example/ingest/host-metrics");
	expect(token).toBe("Bearer host-token");
	expect(body.rollups).toHaveLength(1);
	expect(body.rollups[0]!.start).toBe(iso(T0));
	expect(body.rollups[0]!.samples).toBe(2);
	expect(body.rollups[0]!.disk.caches.nixStoreBytes).toBe(1234);
	expect(body.gateRuns).toHaveLength(1);
	expect(body.spec.cpuModel).toBe("Fixture CPU");
	expect(body.spec.physicalCores).toBe(1);
	expect(host.queue()).toEqual([]);
	// The next hour drains only what was logged after the cursor.
	host.clock.now = T0 + 2 * HOUR + 5_000;
	await hostMetricsPass(host.deps);
	expect(host.posted[1]!.body.gateRuns).toHaveLength(0);
});

test("with host metrics off the sender samples and posts nothing and clears its queue", async () => {
	const host = optedIn([() => new Response("down", { status: 503 })]);
	await hostMetricsPass(host.deps);
	host.clock.now = T0 + HOUR + 5_000;
	await hostMetricsPass(host.deps);
	expect(host.queue()).toHaveLength(1);
	write(
		join(host.env.XDG_CONFIG_HOME!, "quest", "config.json"),
		JSON.stringify({ telemetry: { hostMetrics: false } }),
	);
	host.clock.now += 10 * HOUR;
	expect(await hostMetricsPass(host.deps)).toEqual([]);
	expect(existsSync(metricsDirectory(host.env))).toBe(false);
	expect(host.posted).toHaveLength(1);

	// Opted in without an ingest server, it samples nothing either, and says why once.
	const bare = optedIn();
	delete bare.env.QUEST_INGEST_URL;
	delete bare.env.QUEST_INGEST_TOKEN;
	expect((await hostMetricsPass(bare.deps))[0]).toContain("name an ingest server");
	expect(await hostMetricsPass(bare.deps)).toEqual([]);
	expect(readdirSync(metricsDirectory(bare.env))).toEqual(["untargeted"]);
	// A URL alone serves `quest query`; a token alone is a mistake.
	bare.env.QUEST_INGEST_URL = "https://ingest.example";
	expect(await hostMetricsPass(bare.deps)).toEqual([]);
	delete bare.env.QUEST_INGEST_URL;
	bare.env.QUEST_INGEST_TOKEN = "host-token";
	await expect(hostMetricsPass(bare.deps)).rejects.toThrow("without QUEST_INGEST_URL");

	// A config.json that cannot be read fails the pass and keeps the queue and cursors.
	const broken = optedIn([() => new Response("down", { status: 503 })]);
	await hostMetricsPass(broken.deps);
	broken.clock.now = T0 + HOUR + 5_000;
	await hostMetricsPass(broken.deps);
	write(join(broken.env.XDG_CONFIG_HOME!, "quest", "config.json"), "{not json");
	await expect(hostMetricsPass(broken.deps)).rejects.toThrow("not JSON");
	expect(broken.queue()).toHaveLength(1);
});

test("the uploader backs off on 404 and 503, honours Retry-After, expires week-old uploads, and stops on 401", async () => {
	const host = optedIn([
		() => new Response("not yet", { status: 404 }),
		() => new Response("busy", { status: 503, headers: { "retry-after": "600" } }),
		() => new Response("bad token", { status: 401 }),
	]);
	await hostMetricsPass(host.deps);
	host.clock.now = T0 + HOUR + 5_000;
	expect((await hostMetricsPass(host.deps))[0]).toContain("answered 404");
	expect(host.queue()).toHaveLength(1);
	// Within the first minute's backoff nothing is posted.
	host.clock.now += 30_000;
	await hostMetricsPass(host.deps);
	expect(host.posted).toHaveLength(1);
	host.clock.now += 40_000;
	expect((await hostMetricsPass(host.deps))[0]).toContain("answered 503");
	expect(host.posted).toHaveLength(2);
	// Retry-After's ten minutes outlast the doubled two-minute backoff.
	host.clock.now += 5 * 60_000;
	await hostMetricsPass(host.deps);
	expect(host.posted).toHaveLength(2);
	host.clock.now += 6 * 60_000;
	expect((await hostMetricsPass(host.deps)).at(-1)).toContain("401");
	expect(host.queue()).toEqual([]);
	host.clock.now = T0 + 5 * HOUR;
	expect(await hostMetricsPass(host.deps)).toEqual([]);
	expect(host.posted).toHaveLength(3);
	// A new token resumes.
	host.env.QUEST_INGEST_TOKEN = "new-token";
	await hostMetricsPass(host.deps);
	expect(host.posted.at(-1)!.token).toBe("Bearer new-token");

	const stale = optedIn([() => new Response("down", { status: 503 })]);
	await hostMetricsPass(stale.deps);
	stale.clock.now = T0 + HOUR + 5_000;
	await hostMetricsPass(stale.deps);
	expect(stale.queue()).toHaveLength(1);
	stale.clock.now = T0 + HOUR + HOST_METRICS_AGE;
	const lines = await hostMetricsPass(stale.deps);
	expect(lines.some((line) => line.includes("older than a week"))).toBe(true);
	expect(stale.queue()).toEqual([]);
	expect(stale.posted).toHaveLength(1);
});

test("a 401 keeps the queue when the ingest server changed while the post was in flight, even with the same token", async () => {
	const host = optedIn([
		() => {
			host.env.QUEST_INGEST_URL = "https://other.example";
			return new Response("bad token", { status: 401 });
		},
	]);
	await hostMetricsPass(host.deps);
	host.clock.now = T0 + HOUR + 5_000;
	await hostMetricsPass(host.deps);
	expect(host.posted).toHaveLength(1);
	expect(host.queue()).toHaveLength(1);
	expect(existsSync(join(metricsDirectory(host.env), "refused"))).toBe(false);
});

test("a clock stepped back before the open hour drops it instead of failing every pass", async () => {
	const host = optedIn();
	host.clock.now = T0 + 2 * HOUR + 5_000;
	await hostMetricsPass(host.deps);
	host.clock.now = T0 + 10 * 60_000;
	const lines = await hostMetricsPass(host.deps);
	expect(lines[0]).toContain("clock stepped back");
	host.clock.now = T0 + HOUR + 5_000;
	await hostMetricsPass(host.deps);
	expect(host.posted).toHaveLength(1);
	expect(host.posted[0]!.body.rollups.map((r) => r.start)).toEqual([iso(T0)]);
});
