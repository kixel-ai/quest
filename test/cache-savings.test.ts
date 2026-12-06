// What caching saved: Nix's substitution tally, scraped cache counters, and the pass's opted-in resources on the wire.
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "bun:test";

import { parseTaskResult } from "../packages/core/src/core";
import {
	SCRAPE_INTERVAL,
	cacheCounters,
	scrapeCacheMetrics,
} from "../packages/cli/src/cache-metrics";
import { nixLog, substituterName } from "../packages/cli/src/nix-log";
import { cacheMetricsEndpoints } from "../packages/cli/src/telemetry-config";
import { tempDir } from "./fixture";

const fixture = (name: string) =>
	readFileSync(
		fileURLToPath(new URL(`fixtures/${name}`, import.meta.url)),
		"utf8",
	);

test("a real Nix log tallies its download by substituter and prints what Nix would have", () => {
	const log = nixLog([]);
	const text = log.read(
		`shell hook says hi\n${fixture("nix-substitute.jsonl")}`,
	);
	// The download's last progress, not the NAR's unpacked size, from a LAN peer.
	expect(log.summary()).toEqual({
		substituters: { peer: { paths: 1, downloadBytes: 100689 } },
		builds: 0,
	});
	expect(text.split("\n").slice(0, 4)).toEqual([
		"shell hook says hi",
		"these 5 paths will be fetched (36.5 MiB download, 36.7 MiB unpacked):",
		"  /nix/store/754mnxiiif3q5jm5qvczm0a0d50bp9zf-glibc-2.44-57",
		"copying path '/nix/store/5yk9i4x442q0gi3xhjwlkmzq30m8dxmr-xgcc-16.2.0-libgcc' from 'http://192.0.2.1:5000'",
	]);
	// A second run adds to the tally, its ids its own.
	const event = (value: object) => `@nix ${JSON.stringify(value)}`;
	log.read(
		[
			event({
				action: "start",
				id: 7,
				parent: 0,
				type: 108,
				level: 0,
				fields: ["/nix/store/x", "https://cache.nixos.org"],
			}),
			event({
				action: "start",
				id: 8,
				parent: 7,
				type: 100,
				level: 3,
				fields: [],
			}),
			event({
				action: "start",
				id: 9,
				parent: 8,
				type: 101,
				level: 4,
				fields: [],
			}),
			event({ action: "result", id: 9, type: 105, fields: [50, 50, 0, 0] }),
			// A narinfo query's download serves no substitution.
			event({
				action: "start",
				id: 10,
				parent: 0,
				type: 101,
				level: 4,
				fields: [],
			}),
			event({ action: "result", id: 10, type: 105, fields: [9, 9, 0, 0] }),
			event({
				action: "start",
				id: 11,
				parent: 0,
				type: 105,
				level: 3,
				text: "building '/nix/store/y.drv'",
				fields: [],
			}),
			"@nix {not json",
		].join("\n"),
	);
	expect(log.summary()).toEqual({
		substituters: {
			peer: { paths: 1, downloadBytes: 100689 },
			"cache.nixos.org": { paths: 1, downloadBytes: 50 },
		},
		builds: 1,
	});
});

test("input that cannot be a Nix event passes through", () => {
	const log = nixLog([]);
	const lines = [
		"@nix null",
		"@nix 3",
		'@nix "text"',
		"@nix true",
		"@nix {",
		"@nix ",
	];
	expect(log.read(lines.join("\n"))).toBe(lines.join("\n"));
	expect(log.summary()).toEqual({ substituters: {}, builds: 0 });
});

test("a substituter keeps its host name only when it is a public cache", () => {
	const named = ["https://nix.example.com/", "https://10.0.0.5"];
	expect(substituterName("https://cache.nixos.org", named)).toBe(
		"cache.nixos.org",
	);
	expect(substituterName("https://nix.kixel.quest/", named)).toBe(
		"nix.kixel.quest",
	);
	expect(substituterName("https://nix.example.com?priority=30", named)).toBe(
		"nix.example.com",
	);
	for (const peer of [
		"https://other.example.com",
		"https://10.0.0.5",
		"http://[fd00::1]:5000",
		"http://builder:5000",
		"https://cache.tail1234.ts.net",
		"https://box.local",
		"ssh-ng://cache.nixos.org",
		"s3://bucket",
		"daemon",
	])
		expect(substituterName(peer, named), peer).toBe("peer");
});

test("a pass carries its producer's resources only as an exact, opted-in block", () => {
	const pass = { task: "test", crate: null, seconds: 2, reports: [] };
	expect(parseTaskResult(pass)).toEqual(pass);
	expect(parseTaskResult(pass)).not.toHaveProperty("resources");
	const resources = {
		provenance: "remote",
		cpuMs: 10,
		peakMemBytes: null,
		ioReadBytes: 0,
		ioWriteBytes: 5,
	};
	expect(parseTaskResult({ ...pass, resources })).toEqual({
		...pass,
		resources,
	});
	for (const bad of [
		{ ...resources, provenance: "elsewhere" },
		{ ...resources, cpuMs: -1 },
		{ ...resources, wallMs: 1 },
		{ provenance: "local", cpuMs: 1 },
		null,
	])
		expect(
			() => parseTaskResult({ ...pass, resources: bad }),
			JSON.stringify(bad),
		).toThrow(/resources/);
});

const MBX = (hits: number, misses: number) =>
	[
		"# TYPE mbx_cache_action_hits_total counter",
		`mbx_cache_action_hits_total ${hits}`,
		`mbx_cache_action_misses_total ${misses}`,
		"mbx_cache_action_commits_total 3",
		'mbx_cache_pack_blobs_total{kind="requested"} 100',
		'mbx_cache_pack_blobs_total{kind="missing"} 4',
		'mbx_cache_pack_blobs_total{kind="served"} 96',
		'mbx_cache_pack_bytes_total{kind="requested"} 1e6',
		'mbx_cache_pack_duration_seconds_bucket{le="+Inf",outcome="completed"} 9',
	].join("\n");

test("a cache's counters are read from its Prometheus metrics", () => {
	expect(cacheCounters("mbx", MBX(5, 7))).toEqual({
		actionHits: 5,
		actionMisses: 7,
		actionCommits: 3,
		packBlobsRequested: 100,
		packBlobsMissing: 4,
		packBytesRequested: 1e6,
	});
	const harmonia = [
		'harmonia_http_requests_total{method="GET",path="/{hash}.narinfo",status="200"} 10',
		'harmonia_http_requests_total{method="HEAD",path="/{hash}.narinfo",status="200"} 2',
		'harmonia_http_requests_total{method="GET",path="/{hash}.narinfo",status="404"} 30',
		'harmonia_http_requests_total{method="GET",path="/nar/{narhash:[0-9a-z]{52}}.nar",status="200"} 8',
		'harmonia_http_requests_total{method="GET",path="/metrics",status="200"} 1',
	].join("\n");
	expect(cacheCounters("nix", harmonia)).toEqual({
		narinfoHits: 12,
		narinfoMisses: 30,
		narHits: 8,
	});
});

/** An opted-in host whose config names `cacheMetrics`, and a fetch that answers each URL from `bodies`. */
function scraping(cacheMetrics: object | undefined, enabled = true) {
	const home = tempDir();
	mkdirSync(join(home, "quest"));
	writeFileSync(
		join(home, "quest", "config.json"),
		JSON.stringify({
			telemetry: {
				hostMetrics: enabled,
				...(cacheMetrics && { cacheMetrics }),
			},
		}),
	);
	const env = { XDG_CONFIG_HOME: home, XDG_STATE_HOME: home };
	const bodies = new Map<string, string | Error>();
	const asked: string[] = [];
	const fetch = (async (url: string) => {
		asked.push(url);
		const body = bodies.get(url);
		if (body instanceof Error) throw body;
		return new Response(body ?? "", { status: body === undefined ? 404 : 200 });
	}) as unknown as typeof globalThis.fetch;
	const logged = () => {
		const dir = join(home, "quest", "cache-savings");
		if (!existsSync(dir)) return [];
		return readdirSync(dir)
			.filter((file) => file.endsWith(".jsonl"))
			.flatMap((file) =>
				readFileSync(join(dir, file), "utf8").split("\n").filter(Boolean),
			)
			.map((line) => JSON.parse(line));
	};
	return { home, env, bodies, asked, fetch, logged };
}

test("an unconfigured or opted-out host probes nothing", async () => {
	for (const host of [
		scraping(undefined),
		scraping({ mbx: "http://127.0.0.1:1/metrics" }, false),
	]) {
		expect(
			await scrapeCacheMetrics(host.env, SCRAPE_INTERVAL * 5, host.fetch),
		).toEqual([]);
		expect(host.asked).toEqual([]);
		expect(existsSync(join(host.home, "quest", "cache-savings"))).toBe(false);
	}
});

test("a configured cache logs hourly deltas, starting over on a reset and spanning a failed scrape", async () => {
	const url = "http://127.0.0.1:9000/metrics";
	const host = scraping({ mbx: url });
	const hour = SCRAPE_INTERVAL;
	host.bodies.set(url, MBX(5, 7));
	// The first scrape only sets the baseline.
	expect(await scrapeCacheMetrics(host.env, hour, host.fetch)).toEqual([]);
	expect(host.logged()).toEqual([]);
	// Windows has no POSIX modes: a file reads as 0o666 whatever it was created with.
	if (process.platform !== "win32")
		expect(
			statSync(join(host.home, "quest", "cache-savings", "scrape.json")).mode &
				0o777,
		).toBe(0o600);
	// Within the hour, nothing is probed.
	host.bodies.set(url, MBX(9, 8));
	await scrapeCacheMetrics(host.env, hour + 60_000, host.fetch);
	expect(host.asked).toHaveLength(1);
	await scrapeCacheMetrics(host.env, 2 * hour, host.fetch);
	expect(host.logged()).toEqual([
		{
			kind: "scrape",
			source: "mbx",
			start: new Date(hour).toISOString(),
			end: new Date(2 * hour).toISOString(),
			counters: {
				actionHits: 4,
				actionMisses: 1,
				actionCommits: 0,
				packBlobsRequested: 0,
				packBlobsMissing: 0,
				packBytesRequested: 0,
				packBytesServed: null,
			},
		},
	]);
	// A timeout logs nothing and keeps the baseline, so the next delta spans the gap.
	host.bodies.set(
		url,
		Object.assign(new Error("The operation timed out."), {
			name: "TimeoutError",
		}),
	);
	expect(await scrapeCacheMetrics(host.env, 3 * hour, host.fetch)).toEqual([
		"cannot scrape the mbx cache's metrics: The operation timed out.",
	]);
	host.bodies.set(url, MBX(10, 8));
	await scrapeCacheMetrics(host.env, 4 * hour, host.fetch);
	expect(host.logged()[1]).toMatchObject({
		start: new Date(2 * hour).toISOString(),
		end: new Date(4 * hour).toISOString(),
		counters: { actionHits: 1 },
	});
	// A restarted service's counters fall: no delta, and a fresh baseline.
	host.bodies.set(url, MBX(2, 1));
	await scrapeCacheMetrics(host.env, 5 * hour, host.fetch);
	host.bodies.set(url, MBX(3, 1));
	await scrapeCacheMetrics(host.env, 6 * hour, host.fetch);
	expect(host.logged().slice(2)).toMatchObject([
		{
			start: new Date(5 * hour).toISOString(),
			counters: { actionHits: 1, actionMisses: 0 },
		},
	]);
	// A counter that vanishes is a restart too.
	host.bodies.set(
		url,
		MBX(4, 1).replace(/^mbx_cache_action_commits_total.*$/m, ""),
	);
	await scrapeCacheMetrics(host.env, 7 * hour, host.fetch);
	expect(host.logged()).toHaveLength(3);
	// A state file a crash cut short starts over rather than stopping every later scrape.
	writeFileSync(
		join(host.home, "quest", "cache-savings", "scrape.json"),
		'{"attempted":',
	);
	expect(await scrapeCacheMetrics(host.env, 7 * hour + 1, host.fetch)).toEqual(
		[],
	);
	expect(
		JSON.parse(
			readFileSync(
				join(host.home, "quest", "cache-savings", "scrape.json"),
				"utf8",
			),
		),
	).toMatchObject({
		attempted: 7 * hour + 1,
		baselines: { mbx: { url } },
	});
	// An error status is a failure too.
	host.bodies.delete(url);
	expect(await scrapeCacheMetrics(host.env, 9 * hour, host.fetch)).toEqual([
		"cannot scrape the mbx cache's metrics: HTTP 404",
	]);
});

test("a configured endpoint must be an http or https URL", () => {
	expect(
		cacheMetricsEndpoints(
			scraping({ nix: "http://127.0.0.1:5000/metrics" }).env,
		),
	).toEqual({
		nix: "http://127.0.0.1:5000/metrics",
	});
	expect(() =>
		cacheMetricsEndpoints(scraping({ mbx: "file:///etc/passwd" }).env),
	).toThrow(/cacheMetrics.mbx must be an http or https URL/);
});
