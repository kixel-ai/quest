import { expect, spyOn, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type CacheSavingsSummary,
	emptyHostMetrics,
	freshHostMetrics,
	HOST_METRICS_AGE,
	HOST_METRICS_LIMITS,
	type HostMetricsUpload,
	parseHostLogEntry,
	parseHostMetrics,
	type UnitSaving,
} from "@kixel-ai/quest-core/host-metrics";
import { drainLog, type HostLogsDependencies, hostLogsPass, metricsDirectory } from "../src/telemetry/host-logs";
import { tempDir } from "./fixture";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-11-30T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

function write(path: string, text: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

const spec = {
	host: "fixture",
	os: "linux",
	arch: "x64",
	cpuModel: "Fixture CPU",
	physicalCores: 1,
	logicalCores: 2,
	memTotalBytes: 16e9,
	diskTotalBytes: null,
	isBattery: false,
};

const usage = {
	cpuMs: 1,
	memMeanBytes: 2,
	memMaxBytes: 3,
	ioReadBytes: 4,
	ioWriteBytes: 5,
	psiCpuSomeMs: 6,
	psiCpuFullMs: 7,
	psiMemSomeMs: 8,
	psiMemFullMs: 9,
	psiIoSomeMs: 10,
	psiIoFullMs: 11,
};

/** An hour's rollup as a `quest` before this one sent it, which the server still takes. */
const rollup = {
	start: iso(T0),
	end: iso(T0 + HOUR),
	samples: 60,
	cpu: {
		userMs: 1,
		systemMs: 2,
		iowaitMs: 3,
		idleMs: 4,
		stealMs: 5,
		load1mMean: 0.5,
		load1mMax: 1.5,
		groups: { gated: usage, other: usage },
	},
	memory: {
		usedMeanBytes: 1,
		usedP95Bytes: 2,
		usedMaxBytes: 3,
		availMinBytes: 4,
		swapUsedMaxBytes: 5,
		majorFaults: 6,
		oomKills: 0,
	},
	psi: { cpuSome: 1, cpuFull: 2, memSome: 3, memFull: 4, ioSome: 5, ioFull: 6 },
	disk: {
		freeMinBytes: 1,
		totalBytes: 2,
		readBytes: 3,
		writeBytes: 4,
		ioTimeMs: 5,
		caches: { questTasksBytes: 6, nixStoreBytes: 7 },
	},
	network: {
		overlayRxBytes: 1,
		overlayTxBytes: 2,
		physicalRxBytes: 3,
		physicalTxBytes: 4,
		rxDrops: 0,
		txDrops: 0,
	},
	slots: { activeAgentsMax: 1, activeGatesMax: 2, queuedGatesMax: 3 },
};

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

const emptyLists = () => ({ gateRuns: [], admitWaits: [] });

test("filtering a slim upload preserves omitted fields and drops expired entries", () => {
	const now = T0 + HOUR;
	const slim = { host: spec.host, at: iso(now), gateRuns: [gateRun(T0)], admitWaits: [] };
	const parsed = parseHostMetrics(slim, now);
	expect(emptyHostMetrics(parsed)).toBe(false);
	expect(freshHostMetrics(parsed, now)).toStrictEqual(slim);
	const expired = freshHostMetrics(parsed, now + HOST_METRICS_AGE);
	expect(expired).toStrictEqual({ ...slim, gateRuns: [] });
	expect(emptyHostMetrics(expired)).toBe(true);
});

test("only nonempty legacy lists require a host spec", () => {
	const now = T0 + HOUR;
	const slim = { host: spec.host, at: iso(now), gateRuns: [], admitWaits: [] };
	const empty = { ...slim, rollups: [], cacheSavings: [], cacheScrapes: [] };
	expect(parseHostMetrics(empty, now)).toEqual(empty);
	for (const entries of [{ rollups: [rollup] }, { cacheSavings: [savings(T0)] }, { cacheScrapes: [scrape(T0)] }]) {
		expect(() => parseHostMetrics({ ...slim, ...entries }, now)).toThrow("spec is required");
		expect(emptyHostMetrics(parseHostMetrics({ ...slim, spec, ...entries }, now))).toBe(false);
	}
});

test("parseHostMetrics keeps a valid upload whole, an older sender's rollups and scrapes included, and refuses any malformed or stale part", () => {
	const now = T0 + HOUR;
	const upload = {
		host: "fixture",
		at: iso(now),
		spec,
		rollups: [rollup],
		// An older sender's run carries no per-reason split.
		gateRuns: [gateRun(T0), { ...gateRun(T0), waited: { load: 600, memory: 0, queue: 400 } }],
		admitWaits: [{ kind: "agent-admit", start: iso(T0), end: iso(T0 + 1), waitReason: "memory" }],
		cacheSavings: [savings(T0)],
		cacheScrapes: [scrape(T0)],
	};
	expect(parseHostMetrics(upload, now)).toEqual(upload as HostMetricsUpload);
	// biome-ignore lint/suspicious/noExplicitAny: untyped JSON the test reads or breaks
	const broken = (change: (copy: any) => void) => {
		const copy = structuredClone(upload);
		change(copy);
		return () => parseHostMetrics(copy, now);
	};
	expect(broken((c) => (c.extra = 1))).toThrow("unknown field extra");
	expect(broken((c) => (c.gateRuns[0].argv = ["secret"]))).toThrow("unknown field argv");
	expect(broken((c) => delete c.gateRuns[1].waited.queue)).toThrow("waited.queue is missing");
	expect(broken((c) => (c.gateRuns[1].waited.priority = 1))).toThrow("unknown field priority");
	expect(broken((c) => (c.gateRuns[1].waited.load = -1))).toThrow("waited.load");
	expect(broken((c) => (c.gateRuns[1].waited.memory = 0.5))).toThrow("waited.memory");
	expect(broken((c) => (c.gateRuns[1].waited = null))).toThrow("waited is not an object");
	expect(broken((c) => (c.rollups[0].cpu.userMs = -1))).toThrow("userMs");
	expect(broken((c) => (c.rollups[0].cpu.groups.build = c.rollups[0].cpu.groups.other))).toThrow(
		"cpu.groups.build is not one of",
	);
	expect(broken((c) => (c.gateRuns[0].command = "curl -H token"))).toThrow("command");
	expect(broken((c) => (c.gateRuns[0].command = "nix develop ?; lake build"))).not.toThrow();
	expect(broken((c) => (c.gateRuns[0].command = "nix develop ? x"))).toThrow("command");
	expect(broken((c) => (c.gateRuns[0].recipe = "check; rm"))).toThrow("recipe");
	expect(broken((c) => (c.gateRuns[0].repository = "https://x@github.com/a/b"))).toThrow("repository");
	expect(broken((c) => (c.cacheSavings[0].units[0].unit = "other"))).toThrow("units[0].unit is not its task and crate");
	// A unit or gate run names a scoped npm package up to 200 characters, or a legacy dotted identifier.
	const named = (crate: string) => {
		// biome-ignore lint/suspicious/noExplicitAny: untyped JSON the test reads or breaks
		const copy: any = structuredClone(upload);
		copy.gateRuns[0].crate = crate;
		copy.cacheSavings[0].units[0] = { ...copy.cacheSavings[0].units[0], unit: `test:${crate}`, crate };
		return parseHostMetrics(copy, now);
	};
	const scoped = `@kixel-ai/${"p".repeat(120)}`;
	expect(named(scoped).cacheSavings![0]!.units[0]!.crate).toBe(scoped);
	expect(named(scoped).gateRuns[0]!.crate).toBe(scoped);
	expect(named("legacy.crate.v1").cacheSavings![0]!.units[0]!.crate).toBe("legacy.crate.v1");
	expect(() => named(`@kixel-ai/${"p".repeat(200)}`)).toThrow("crate is not");
	expect(() => named("@Kixel/Upper")).toThrow("crate is not");
	expect(() => named("../secret")).toThrow("crate is not");
	expect(broken((c) => (c.gateRuns[0].task = "@s/task"))).toThrow("task is not");
	const baseline = { task: "test", seconds: 2, cpuMs: 2500 };
	expect(
		broken((c) => (c.cacheSavings[0].cargoBaselines = Array(HOST_METRICS_LIMITS.cargoBaselines + 1).fill(baseline))),
	).toThrow("cargoBaselines holds more than");
	expect(broken((c) => (c.cacheSavings[0].cargoBaselines = [baseline, baseline]))).toThrow(
		"cargoBaselines[1] appears twice",
	);
	expect(broken((c) => (c.cacheSavings[0].cargoBaselines = [{ ...baseline, cpuMs: -1 }]))).toThrow(
		"cargoBaselines[0].cpuMs",
	);
	expect(
		broken((c) => (c.cacheSavings[0].nix.substituters["https://user:pw@cache"] = { paths: 0, downloadBytes: 0 })),
	).toThrow("substituter");
	expect(broken((c) => (c.cacheScrapes[0].source = "redis"))).toThrow("source");
	expect(broken((c) => (c.gateRuns[0].start = iso(now - HOST_METRICS_AGE - 1)))).toThrow("not within the last 7 days");
	expect(broken((c) => (c.rollups[0].start = iso(T0 + 1)))).toThrow("clock hour");
	expect(broken((c) => (c.spec.host = "other"))).toThrow("spec.host");
	expect(broken((c) => delete c.rollups[0].psi)).toThrow("psi is missing");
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
	expect(() => parse({ ...ran, digest: "A".repeat(64) })).toThrow("digest is not a hex SHA-256");
	expect(() => parse({ ...ran, digest: "a".repeat(63) })).toThrow("digest is not a hex SHA-256");
	expect(() => parse({ ...hit, passed: true })).toThrow("passed is not a boolean exactly when it ran");
	expect(() => parse({ ...hit, outcome: "skipped-diff", passed: false })).toThrow("exactly when it ran");
	expect(() => parse({ ...ran, passed: null })).toThrow("exactly when it ran");
	expect(() => parse({ ...ran, passed: "yes" })).toThrow("passed is not a boolean");
	expect(() => parse({ ...ran, lookedUpAt: iso(T0 - 1) })).toThrow("lookedUpAt is before its run's at");
	expect(() => parse({ ...ran, finishedAt: iso(T0 + 9) })).toThrow("finishedAt is before its lookedUpAt");
	expect(() => parse({ ...ran, lookedUpAt: null, finishedAt: iso(T0 - 1) })).toThrow("finishedAt is before");
	expect(() => parse({ ...hit, finishedAt: iso(T0 + 20) })).toThrow("finishedAt is set though it did not run");
	expect(() => parse({ ...ran, finishedAt: iso(now + HOUR) })).toThrow("not within the last 7 days");
});

test("draining reads only top-level daily logs, skips stale, malformed, and scrape lines, and resumes at its cursor", () => {
	const dir = tempDir();
	const now = T0 + HOUR;
	const line = (value: unknown) => `\n${JSON.stringify(value)}\n`;
	write(join(dir, "2026-11-01.jsonl"), line(gateRun(Date.parse("2026-11-01T00:00:00Z"))));
	write(
		join(dir, "2026-11-30.jsonl"),
		`${line(gateRun(T0))}\n{not json\n${line({ kind: "gate", bogus: true })}${line(scrape(T0))}{"kind":"gate"`,
	);
	write(join(dir, "exits", "2026-11-30.jsonl"), line(gateRun(T0 + 1)));
	write(join(dir, "scrape.json"), "{}");
	const lists = emptyLists();
	const { cursor, skipped, reason } = drainLog(dir, undefined, now, lists);
	// The expired run, the broken JSON, the malformed run, and the scrape.
	expect(skipped).toBe(4);
	expect(reason).toContain("not within the last 7 days");
	expect(lists.gateRuns).toHaveLength(1);
	// The unfinished last line waits for its newline.
	const size = readFileSync(join(dir, "2026-11-30.jsonl")).length;
	expect(cursor).toEqual({ day: "2026-11-30", offset: size - '{"kind":"gate"'.length });
	writeFileSync(
		join(dir, "2026-11-30.jsonl"),
		readFileSync(join(dir, "2026-11-30.jsonl"), "utf8").replace(/\{"kind":"gate"$/, "") +
			line(savings(T0)) +
			line(gateRun(T0 + 1)),
	);
	const more = emptyLists();
	expect(drainLog(dir, cursor, now, more).skipped).toBe(0);
	expect(more).toEqual({ gateRuns: [gateRun(T0 + 1)], admitWaits: [] });
});

test("an earlier version's local-only fields are never drained into the upload", () => {
	const dir = tempDir();
	const line = JSON.stringify({ ...gateRun(T0), peakWorkingSetBytes: 4096, lane: "quick" });
	write(join(dir, "2026-11-30.jsonl"), `${line}\n`);
	const lists = emptyLists();
	drainLog(dir, undefined, T0 + HOUR, lists);
	expect(lists.gateRuns).toEqual([gateRun(T0)]);
});

test("an entry too large for an upload of its own is skipped, while one that only ran out of room waits", () => {
	const dir = tempDir();
	const big = { ...gateRun(T0 + 1), crate: `@kixel-ai/${"p".repeat(150)}` };
	const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) + 1;
	write(
		join(dir, "2026-11-30.jsonl"),
		[gateRun(T0), big, gateRun(T0 + 2)].map((run) => `${JSON.stringify(run)}\n`).join(""),
	);
	const bytes = size(gateRun(T0));
	expect(size(big)).toBeGreaterThan(bytes);
	const drain = (from: Parameters<typeof drainLog>[1]) => {
		const lists = { gateRuns: [] as HostMetricsUpload["gateRuns"], admitWaits: [] };
		const { cursor, skipped, reason } = drainLog(dir, from, T0 + HOUR, lists, { bytes });
		return { cursor, skipped, reason, starts: lists.gateRuns.map((run) => run.start) };
	};
	const first = drain(undefined);
	expect(first).toMatchObject({ skipped: 0, starts: [iso(T0)] });
	const second = drain(first.cursor);
	expect(second).toMatchObject({ skipped: 1, starts: [iso(T0 + 2)] });
	expect(second.reason).toContain(`over the ${bytes} an upload has room for`);
	expect(drain(second.cursor)).toMatchObject({ skipped: 0, starts: [] });
});

/** A host opted in to host metrics, whose ingest server answers posts with `answers` and covers `covered`, or cannot list them. */
function optedIn(
	answers: (() => Response)[] = [],
	covered: { repositories: readonly string[] } | null = { repositories: ["kixel-ai/quest"] },
) {
	const env: NodeJS.ProcessEnv = {
		XDG_STATE_HOME: tempDir(),
		XDG_CONFIG_HOME: tempDir(),
		QUEST_INGEST_URL: "https://ingest.example",
		QUEST_INGEST_TOKEN: "host-token",
	};
	write(join(env.XDG_CONFIG_HOME!, "quest", "config.json"), JSON.stringify({ telemetry: { hostMetrics: true } }));
	const clock = { now: T0 + 30_000 };
	const posted: { url: string; token: string; body: HostMetricsUpload }[] = [];
	const deps: HostLogsDependencies = {
		env,
		host: "fixture",
		now: () => clock.now,
		fetch: (async (input: string | URL | Request, init?: RequestInit) => {
			if (String(input) === "https://ingest.example/ingest/repositories") {
				expect((init!.headers as Record<string, string>).authorization).toBe(`Bearer ${env.QUEST_INGEST_TOKEN}`);
				return covered === null ? new Response("down", { status: 503 }) : Response.json(covered);
			}
			posted.push({
				url: String(input),
				token: String((init!.headers as Record<string, string>).authorization),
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
			if (existsSync(pending)) found.push(...readdirSync(pending).map((name) => join(pending, name)));
		}
		return found;
	};
	const log = (value: unknown, at: number) => {
		const dir = join(env.XDG_STATE_HOME!, "quest", "host-runs");
		mkdirSync(dir, { recursive: true });
		appendFileSync(join(dir, `${iso(at).slice(0, 10)}.jsonl`), `${JSON.stringify(value)}\n`);
	};
	return { env, deps, clock, posted, queue, log };
}

test("an opted-in pass posts only gate runs and admission waits logged since the last pass", async () => {
	const host = optedIn();
	// Nothing logged, nothing posted.
	expect(await hostLogsPass(host.deps)).toEqual([]);
	host.log(gateRun(T0 + 1000), T0);
	const wait = { kind: "agent-admit", start: iso(T0), end: iso(T0 + 1), waitReason: "memory" };
	host.log(wait, T0);
	// What an older quest logged stays on the host.
	write(
		join(host.env.XDG_STATE_HOME!, "quest", "cache-savings", `${iso(T0).slice(0, 10)}.jsonl`),
		`${JSON.stringify(savings(T0))}\n`,
	);
	const lines = await hostLogsPass(host.deps);
	expect(lines[0]).toContain("sent host metrics");
	expect(host.posted).toHaveLength(1);
	const { url, token, body } = host.posted[0]!;
	expect(url).toBe("https://ingest.example/ingest/host-metrics");
	expect(token).toBe("Bearer host-token");
	expect(body).toStrictEqual({
		host: "fixture",
		at: iso(host.clock.now),
		gateRuns: [gateRun(T0 + 1000)],
		admitWaits: [wait],
	});
	expect(parseHostMetrics(body, host.clock.now)).toEqual(body);
	expect(host.queue()).toEqual([]);
	// The next pass drains only what was logged after the cursor.
	host.log(gateRun(T0 + 2000), T0);
	await hostLogsPass(host.deps);
	expect(host.posted[1]!.body.gateRuns.map((run) => run.start)).toEqual([iso(T0 + 2000)]);
});

test("a retry sends only the current fields even if a previous version queued the upload", async () => {
	const host = optedIn([() => new Response("down", { status: 503 })]);
	host.log(gateRun(T0), T0);
	await hostLogsPass(host.deps);
	const path = host.queue()[0]!;
	const queued = JSON.parse(readFileSync(path, "utf8"));
	expect(queued).toStrictEqual({ host: "fixture", at: iso(host.clock.now), gateRuns: [gateRun(T0)], admitWaits: [] });
	const legacy = { ...queued, spec, rollups: [], cacheSavings: [savings(T0)], cacheScrapes: [] };
	write(path, JSON.stringify(legacy));
	write(join(dirname(path), "cache-only.json"), JSON.stringify({ ...legacy, gateRuns: [] }));
	host.clock.now += 60_000;
	const lines = await hostLogsPass(host.deps);
	expect(lines).toContain("dropped the queued host metrics cache-only.json: no recent gate runs or admission waits");
	expect(host.posted).toHaveLength(2);
	expect(host.posted[1]!.body).toStrictEqual(queued);
	expect(host.queue()).toEqual([]);
});

test("with host metrics off a pass posts nothing and clears its queue", async () => {
	const host = optedIn([() => new Response("down", { status: 503 })]);
	host.log(gateRun(T0), T0);
	await hostLogsPass(host.deps);
	expect(host.queue()).toHaveLength(1);
	write(join(host.env.XDG_CONFIG_HOME!, "quest", "config.json"), JSON.stringify({ telemetry: { hostMetrics: false } }));
	host.clock.now += 10 * HOUR;
	expect(await hostLogsPass(host.deps)).toEqual([]);
	expect(existsSync(metricsDirectory(host.env))).toBe(false);
	expect(host.posted).toHaveLength(1);

	// Opted in without an ingest server, it posts nothing either, and says why once.
	const bare = optedIn();
	delete bare.env.QUEST_INGEST_URL;
	delete bare.env.QUEST_INGEST_TOKEN;
	expect((await hostLogsPass(bare.deps))[0]).toContain("name an ingest server");
	expect(await hostLogsPass(bare.deps)).toEqual([]);
	expect(readdirSync(metricsDirectory(bare.env))).toEqual(["untargeted"]);
	// A URL alone serves `quest query`; a token alone is a mistake.
	bare.env.QUEST_INGEST_URL = "https://ingest.example";
	expect(await hostLogsPass(bare.deps)).toEqual([]);
	delete bare.env.QUEST_INGEST_URL;
	bare.env.QUEST_INGEST_TOKEN = "host-token";
	await expect(hostLogsPass(bare.deps)).rejects.toThrow("without QUEST_INGEST_URL");

	// A config.json that cannot be read fails the pass and keeps the queue and cursors.
	const broken = optedIn([() => new Response("down", { status: 503 })]);
	broken.log(gateRun(T0), T0);
	await hostLogsPass(broken.deps);
	write(join(broken.env.XDG_CONFIG_HOME!, "quest", "config.json"), "{not json");
	await expect(hostLogsPass(broken.deps)).rejects.toThrow("not JSON");
	expect(broken.queue()).toHaveLength(1);
});

test("the uploader backs off on 403, 404, and 503, honours Retry-After, expires week-old uploads, and stops on 401", async () => {
	const host = optedIn([
		() => new Response("not yet", { status: 404 }),
		() => new Response("busy", { status: 503, headers: { "retry-after": "600" } }),
		() => new Response("blocked", { status: 403 }),
		() => new Response("bad token", { status: 401 }),
	]);
	host.log(gateRun(T0), T0);
	expect((await hostLogsPass(host.deps))[0]).toContain("answered 404");
	expect(host.queue()).toHaveLength(1);
	// Within the first minute's backoff nothing is posted.
	host.clock.now += 30_000;
	await hostLogsPass(host.deps);
	expect(host.posted).toHaveLength(1);
	host.clock.now += 40_000;
	expect((await hostLogsPass(host.deps))[0]).toContain("answered 503");
	expect(host.posted).toHaveLength(2);
	// Retry-After's ten minutes outlast the doubled two-minute backoff.
	host.clock.now += 5 * 60_000;
	await hostLogsPass(host.deps);
	expect(host.posted).toHaveLength(2);
	host.clock.now += 6 * 60_000;
	expect((await hostLogsPass(host.deps))[0]).toContain("answered 403, so host metrics stay queued");
	expect(host.queue()).toHaveLength(1);
	host.clock.now += HOUR;
	expect((await hostLogsPass(host.deps)).at(-1)).toContain("401");
	expect(host.queue()).toHaveLength(1);
	host.log(gateRun(T0 + 1000), T0);
	expect(await hostLogsPass(host.deps)).toEqual([]);
	expect(host.posted).toHaveLength(4);
	// A new token resumes with what the refused one left.
	host.env.QUEST_INGEST_TOKEN = "new-token";
	host.log(gateRun(T0 + 2000), T0);
	await hostLogsPass(host.deps);
	const resumed = host.posted.slice(4);
	expect(resumed.every(({ token }) => token === "Bearer new-token")).toBe(true);
	expect(resumed.flatMap(({ body }) => body.gateRuns.map((run) => run.start))).toEqual([
		iso(T0),
		iso(T0 + 1000),
		iso(T0 + 2000),
	]);
	expect(host.queue()).toEqual([]);

	const stale = optedIn([() => new Response("down", { status: 503 })]);
	stale.log(gateRun(T0), T0);
	await hostLogsPass(stale.deps);
	expect(stale.queue()).toHaveLength(1);
	// Its entries are past a week while the upload itself, built later, is not.
	stale.clock.now = T0 + HOST_METRICS_AGE + 10_000;
	const lines = await hostLogsPass(stale.deps);
	expect(lines).toEqual([expect.stringContaining("no recent gate runs or admission waits")]);
	expect(stale.queue()).toEqual([]);
	expect(stale.posted).toHaveLength(1);
});

test("a host metrics post that never answers is given up on, and backs off", async () => {
	const host = optedIn();
	host.log(gateRun(T0), T0);
	const allowed: number[] = [];
	const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		allowed.push(ms);
		return AbortSignal.abort(new DOMException("The operation timed out.", "TimeoutError"));
	});
	try {
		const stalled = ((_input: string, init: RequestInit) =>
			new Promise((_, reject) => {
				if (init.signal?.aborted) reject(init.signal.reason);
			})) as unknown as typeof fetch;
		expect(await hostLogsPass({ ...host.deps, fetch: stalled })).toEqual([expect.stringContaining("timed out")]);
	} finally {
		timeout.mockRestore();
	}
	// Coverage alone, without which nothing is posted.
	expect(allowed).toEqual([30_000]);
	expect(host.queue()).toHaveLength(1);
	expect(await hostLogsPass(host.deps)).toEqual([]);
});

test("a 401 keeps the queue when the ingest server changed while the post was in flight, even with the same token", async () => {
	const host = optedIn([
		() => {
			host.env.QUEST_INGEST_URL = "https://other.example";
			return new Response("bad token", { status: 401 });
		},
	]);
	host.log(gateRun(T0), T0);
	await hostLogsPass(host.deps);
	expect(host.posted).toHaveLength(1);
	expect(host.queue()).toHaveLength(1);
	expect(existsSync(join(metricsDirectory(host.env), "refused"))).toBe(false);
});

test.each([
	{ covered: { repositories: ["Kixel-AI/Quest"] }, named: ["kixel-ai/quest"] },
	{ covered: { repositories: [] }, named: [null] },
])("host metrics name only repositories the ingest server covers ($covered)", async ({ covered, named }) => {
	const host = optedIn([], covered);
	host.log(gateRun(T0 + 1000), T0);
	await hostLogsPass(host.deps);
	const { body } = host.posted[0]!;
	expect(body.gateRuns.map((run) => run.repository)).toEqual(named);
});

test("host metrics wait, repositories intact, while the covered repositories cannot be read", async () => {
	const covered = { repositories: ["kixel-ai/quest"] };
	const host = optedIn([], covered);
	host.log(gateRun(T0 + 1000), T0);
	host.log({ kind: "gate", bogus: true }, T0);
	const failing = (status: number): HostLogsDependencies => ({
		...host.deps,
		fetch: (async () => new Response("down", { status })) as unknown as typeof fetch,
	});
	expect(await hostLogsPass(failing(503))).toEqual([
		expect.stringContaining("skipped 1 malformed, expired, or oversized host-runs log lines"),
		expect.stringContaining("host metrics stay queued"),
	]);
	expect(host.queue()).toHaveLength(1);
	// Backing off, it asks for nothing.
	expect(await hostLogsPass(host.deps)).toEqual([]);
	expect(host.posted).toEqual([]);
	host.clock.now += 60_000;
	await hostLogsPass(host.deps);
	expect(host.posted.flatMap(({ body }) => body.gateRuns.map((run) => run.repository))).toEqual(["kixel-ai/quest"]);
	expect(host.queue()).toEqual([]);

	// A token refused here stops uploads as one refused by a post does.
	host.log(gateRun(T0 + 2000), T0);
	expect((await hostLogsPass(failing(401))).at(-1)).toContain("401");
	expect(await hostLogsPass(host.deps)).toEqual([]);
	expect(host.queue()).toHaveLength(1);
});

test("uploads queued in one millisecond are all kept, and the queue drains oldest first", async () => {
	const down = () => new Response("down", { status: 503 });
	const host = optedIn([down]);
	for (const start of [T0, T0 + 1]) {
		host.log(gateRun(start), T0);
		await hostLogsPass(host.deps);
	}
	expect(host.queue()).toHaveLength(2);
	for (const start of [T0 + 2, T0 + 3]) {
		host.clock.now += 1;
		host.log(gateRun(start), T0);
		await hostLogsPass(host.deps);
	}
	host.posted.length = 0;
	host.clock.now += 60_000;
	await hostLogsPass(host.deps);
	const starts = host.posted.flatMap(({ body }) => body.gateRuns.map((run) => run.start));
	expect(starts.slice(0, 2).sort()).toEqual([iso(T0), iso(T0 + 1)]);
	expect(starts.slice(2)).toEqual([iso(T0 + 2), iso(T0 + 3)]);
	expect(host.queue()).toEqual([]);
});

test("an upload sent resets the backoff the next failure of the same pass starts from", async () => {
	const down = () => new Response("down", { status: 503 });
	const host = optedIn([down, down, () => new Response(null, { status: 204 }), down]);
	host.log(gateRun(T0), T0);
	await hostLogsPass(host.deps);
	host.clock.now += 60_000;
	host.log(gateRun(T0 + 1), T0);
	// The second failure waits two minutes.
	await hostLogsPass(host.deps);
	host.clock.now += 60_000;
	await hostLogsPass(host.deps);
	expect(host.posted).toHaveLength(2);
	host.clock.now += 60_000;
	await hostLogsPass(host.deps);
	expect(host.posted).toHaveLength(4);
	expect(host.queue()).toHaveLength(1);
	host.clock.now += 60_000;
	await hostLogsPass(host.deps);
	expect(host.posted).toHaveLength(5);
	expect(host.queue()).toEqual([]);
});
