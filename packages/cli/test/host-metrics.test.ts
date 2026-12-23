import { expect, setSystemTime, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type HostSnapshot, parseHostSnapshot } from "@kixel-ai/quest-protocol/host";
import golden from "@kixel-ai/quest-protocol/test/host.json";
import { endpoint } from "@kixel-ai/quest-test-support/host-relay";
import { onTestEnd, tempDir } from "@kixel-ai/quest-test-support/teardown";
import { Snapshot } from "@moq/json";
import { type Origin, Path } from "@moq/net";
import { hostConfig, readGrant } from "../src/telemetry/host/config";
import { Metrics } from "../src/telemetry/host/exporter";
import { mount, psi, workload } from "../src/telemetry/host/native";
import { sampler } from "../src/telemetry/host/sample";

const scope = golden.scope;
function grant(path: string, exp: number, publication = scope) {
	const payload = Buffer.from(JSON.stringify({ root: "project", publish: [publication], exp })).toString("base64url");
	writeFileSync(path, `e30.${payload}.test\n`, { mode: 0o600 });
}

test("clock corrections preserve the publisher and strictly increasing frame times", async () => {
	const config = hostConfig({ host: "build", relay: "https://example.org/project", grant: join(tempDir(), "grant") });
	const next = sampler(config, new AbortController().signal);
	const initial = await next();
	try {
		setSystemTime(new Date(initial.startedAt - 60000));
		const later = await next();
		expect(later.incarnation).toBe(initial.incarnation);
		expect(later.capturedAt).toBeGreaterThan(initial.capturedAt);
		expect(source(later, "cpu").observation!.observedAt).toBeGreaterThan(
			source(initial, "cpu").observation!.observedAt,
		);
		const forward = initial.startedAt + 60000;
		setSystemTime(new Date(forward));
		const resumed = await next();
		expect(source(resumed, "cpu").observation!.observedAt).toBeGreaterThanOrEqual(forward);
		expect(resumed.capturedAt).toBeGreaterThanOrEqual(forward);
	} finally {
		setSystemTime();
	}
});

test("strict config and single-project grant", () => {
	const path = join(tempDir(), "grant");
	const input = { host: "build", relay: "https://example.org/project", grant: path };
	const config = hostConfig(input);
	expect(() => readGrant(config)).toThrow();
	for (const publication of ["hosts/other", "hosts/**", `${scope}/**/**`, ""]) {
		grant(path, 2000000000, publication);
		expect(() => readGrant(config)).toThrow();
	}
	for (const publication of [scope, `${scope}/**`]) {
		grant(path, 2000000000, publication);
		expect(readGrant(config).expires).toBe(2000000000000);
	}
	if (process.platform !== "win32") {
		chmodSync(path, 0o640);
		expect(() => readGrant(config)).toThrow();
	}
	for (const patch of [
		{ other: true },
		{ host: "a/b" },
		{ relay: `${input.relay}?jwt=test` },
		{ services: [{ id: "test", unit: "a", extra: true }] },
	])
		expect(() => hostConfig({ ...input, ...patch })).toThrow();
	expect(psi("some avg10=4.5 total=2000000\nfull avg10=3 total=0", "boot")).toEqual({
		kind: "pressure",
		epoch: "boot",
		someSeconds: 2,
		fullSeconds: 0,
	});
});

test("existing checks take priority, with distinct unchecked, missing, low and failed states", async () => {
	const metrics = new Metrics(`
node_filesystem_size_bytes{mountpoint="/",device="private"} 1000
node_filesystem_avail_bytes{mountpoint="/"} 900
quest_mount_present{id="disk"} 1
quest_mount_floor_bytes{id="disk"} 20
quest_mount_free_bytes{id="disk"} 0
quest_mount_total_bytes{id="disk"} 1000
quest_service_failed{id="agent"} 1
node_systemd_unit_state{state="failed",name="test.service",type="simple"} 0
node_cpu_seconds_total{cpu="0",mode="user"} 1.5
node_cpu_seconds_total{cpu="0",mode="system"} 2
node_cpu_seconds_total{cpu="0",mode="idle"} 4e0
`);
	const disk = { id: "disk", path: "/", floorBytes: 1, check: true };
	expect(metrics.mount(disk)).toMatchObject({ state: "low", floorBytes: 20, freeBytes: 0 });
	expect(metrics.mount({ ...disk, check: false })).toMatchObject({ state: "ok", floorBytes: 1 });
	expect(metrics.mount({ ...disk, check: false, path: "/absent" })).toMatchObject({ state: "missing" });
	expect(await mount({ ...disk, path: tempDir() })).toMatchObject({ state: "missing" });
	const service = { id: "agent", unit: "test.service", check: true };
	expect(metrics.service(service)).toMatchObject({ state: "failed" });
	expect(metrics.service({ ...service, check: false })).toMatchObject({ state: "ok" });
	expect(metrics.service({ ...service, id: "unknown" })).toMatchObject({ state: "unchecked" });
	expect(metrics.cpu("boot")).toMatchObject({ cores: 1, userSeconds: 1.5, systemSeconds: 2, idleSeconds: 4 });
});

test.skipIf(process.platform !== "linux")("a replaced aggregate cgroup gets a new counter epoch", () => {
	const dir = tempDir();
	const path = join(dir, "ci");
	function measure() {
		mkdirSync(path);
		writeFileSync(join(path, "cpu.stat"), "usage_usec 1500000\n");
		writeFileSync(join(path, "memory.current"), "1024\n");
		return workload(path, (identity) => identity);
	}
	const initial = measure();
	expect(initial).toMatchObject({ kind: "ci", cpuSeconds: 1.5, memoryBytes: 1024 });
	renameSync(path, join(dir, "retired"));
	expect(measure()).not.toEqual(initial);
});

async function consume(origin: Origin.Producer) {
	const request = origin.request(Path.from(scope));
	const broadcast = await request.broadcast();
	const consumer = new Snapshot.Consumer({ track: broadcast.track("snapshot") });
	onTestEnd(async () => {
		consumer.close();
		broadcast.close();
		request.close();
	});
	return async (until: (sample: HostSnapshot) => boolean = () => true) => {
		for (;;) {
			const frame = await consumer.latest();
			if (!frame) throw new Error("track ended");
			const value = parseHostSnapshot(frame.value, scope);
			expect(frame.at.asMillis()).toBe(value.capturedAt);
			if (until(value)) return value;
		}
	};
}

function source(sample: HostSnapshot, kind: string) {
	return sample.sources.find((item) => item.kind === kind)!;
}

test("packaged publisher serves late and slow readers, survives loss, rotates grants and restarts", async () => {
	expect(parseHostSnapshot(golden, scope)).toEqual(golden);
	const cwd = tempDir();
	const cli = join(cwd, "quest.js");
	execFileSync(process.execPath, ["build", resolve("packages/cli/src/bin.ts"), "--target=bun", "--outfile", cli]);
	let count = 100;
	let failed = false;
	const server = endpoint(() =>
		failed
			? new Response(null, { status: 503 })
			: new Response(`
node_disk_read_bytes_total{device="sda",secret="private"} ${count}
node_disk_written_bytes_total{device="sda"} 1
node_network_receive_bytes_total{device="eth0"} 10
node_network_transmit_bytes_total{device="eth0"} 20
mbx_cache_action_hits_total ${count}
mbx_cache_action_misses_total 0
node_memory_MemTotal_bytes 200
node_memory_MemAvailable_bytes 100
private_metric{cmd="secret"} 1
`),
	);
	const file = join(cwd, "grant");
	const path = join(cwd, "config.json");
	const base = {
		host: "build",
		relay: server.relay,
		grant: file,
		intervalMs: 60,
		disks: [{ id: "data", device: "sda" }],
		interfaces: [{ id: "lan", device: "eth0" }],
	};
	const expiry = () => Math.floor(Date.now() / 1000) + 3600;
	grant(file, expiry());
	function start(inputs: object) {
		writeFileSync(path, JSON.stringify({ ...base, ...inputs }));
		const child = spawn(process.execPath, [cli, "host-metrics", path], { cwd, stdio: "inherit" });
		const exit = once(child, "exit");
		const stop = async () => {
			if (child.exitCode === null && child.signalCode === null) child.kill();
			await exit;
		};
		onTestEnd(stop);
		return stop;
	}
	const stop = start({ node: server.metrics, cache: server.metrics });
	const first = await server.accept();
	const slow = await consume(first.origin);
	const initial = await slow();
	expect(JSON.stringify(initial)).not.toMatch(/private|secret|sda|eth0/);
	for (const device of ["sda", "eth0"])
		expect(JSON.stringify(initial)).not.toContain(createHash("sha256").update(device).digest("hex"));
	if (process.platform === "linux")
		expect(JSON.stringify(initial)).not.toContain(readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());
	expect(source(initial, "disk").observation?.reading).toMatchObject({ readBytes: 100 });
	const fast = await consume(first.origin);
	const late = await fast((s) => s.sample >= initial.sample + 3);
	expect((await slow()).sample).toBeGreaterThan(initial.sample + 1);
	failed = true;
	const stale = await fast((s) => source(s, "disk").status === "error");
	const staleAgain = await fast();
	expect(source(stale, "disk").observation).not.toBeNull();
	expect(source(staleAgain, "disk")).toEqual(source(stale, "disk"));
	expect(stale.incarnation).toBe(initial.incarnation);
	expect(source(stale, "disk").observation!.observedAt).toBeGreaterThanOrEqual(
		source(late, "disk").observation!.observedAt,
	);
	first.session.abort();
	const second = await server.accept();
	const rejoined = await consume(second.origin);
	const replay = await rejoined((s) => s.sample > stale.sample);
	expect(replay.incarnation).toBe(initial.incarnation);
	expect(source(replay, "disk")).toEqual(source(stale, "disk"));
	count = 0;
	failed = false;
	const reset = await rejoined((s) => source(s, "disk").status === "ok");
	for (const kind of ["cache", "disk", "network"]) {
		const epoch = (s: HostSnapshot) => {
			const reading = source(s, kind).observation!.reading;
			if (!("epoch" in reading)) throw new Error("missing epoch");
			return reading.epoch;
		};
		expect(epoch(initial) === epoch(reset)).toBe(kind === "network");
	}
	grant(file, expiry() + 100);
	await second.session.closed;
	const rotated = await server.accept();
	const refreshed = await (await consume(rotated.origin))();
	expect(refreshed.incarnation).toBe(initial.incarnation);
	expect(refreshed.sample).toBeGreaterThan(reset.sample);
	unlinkSync(file);
	await rotated.session.closed;
	grant(file, Math.floor(Date.now() / 1000) + 3);
	const short = await server.accept();
	await short.session.closed;
	grant(file, expiry());
	await server.accept();
	await stop();
	const stopNative = start({});
	const native = await (await consume((await server.accept()).origin))();
	expect(native.incarnation).not.toBe(initial.incarnation);
	expect(native.startedAt).toBeGreaterThan(initial.startedAt);
	expect(source(native, "cpu").status).toBe("ok");
	for (const kind of ["network", "disk", "cache"]) expect(source(native, kind).status).toBe("unavailable");
	await stopNative();
});
