// `quest test`'s remote cache: who uploads and reads passes, and what a refusal or outage does.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseTaskLookup, parseTaskUpload, type TaskResult, type TaskUnit } from "@kixel-ai/quest-protocol/task-cache";
import { unitNameSegment } from "@kixel-ai/quest-protocol/unit-name";
import { taskSystem } from "../src/ci/task-cache-remote";
import type { TestOptions } from "../src/ci/test-types";
import { writeObject } from "../src/sys/user-config";
import { tempDir } from "./fixture";
import { jsFiles } from "./js-fixture";
import { cachedPasses, posix, remoteFixture, runIn, stubs, TASK_STORAGE } from "./test-shared";

test("the remote cache takes a pass from every system a toolchain can pin tasks on", () => {
	expect(taskSystem("win32", "x64")).toEqual({ os: "windows", arch: "x86_64" });
	expect(taskSystem("darwin", "arm64")).toEqual({ os: "darwin", arch: "aarch64" });
	expect(() => taskSystem("linux", "arm")).toThrow("not arm linux");
	const units = [{ task: "check", crate: null, digest: "a".repeat(64) }];
	for (const platform of ["linux", "darwin", "win32"] as const) {
		const lookup = { repository: "o/r", ...taskSystem(platform, "arm64"), units };
		expect(parseTaskLookup(lookup)).toEqual(lookup);
	}
});

test.if(posix)("a queue candidate's OIDC token reads and records private passes only on a protected push", async () => {
	const { dir, producer, calls, claims, fetch, passes } = remoteFixture("private");
	const run = () => runIn(dir, { all: true, cache: true }, { XDG_CACHE_HOME: tempDir(), ...producer }, fetch);
	for (const refused of [
		{ ref: "refs/heads/quest-queue/main/candidate", ref_protected: "false" },
		{ ref: "refs/heads/quest-queue/release/candidate", ref_protected: "true" },
	]) {
		Object.assign(claims, refused);
		const out = await run();
		expect(out.code, out.stderr).toBe(0);
		expect(out.stdout).toContain("ran");
		expect(calls).toEqual([]);
	}
	for (const base of ["main", "nightly", "stable"]) {
		Object.assign(claims, { ref: `refs/heads/quest-queue/${base}/candidate`, ref_protected: "true" });
		passes.clear();
		calls.length = 0;
		const recorded = await run();
		expect(recorded.code, recorded.stderr).toBe(0);
		const replayed = await run();
		expect(replayed.stderr).toContain("quest: cached (hit) check\n");
		expect(calls.map((c) => c.op)).toEqual(["lookup", "upload", "lookup", "download"]);
	}
});

test.if(posix)("scoped npm packages round-trip through remote lookup and upload", async () => {
	const { dir, producer, fetch, calls, passes } = remoteFixture("public", {
		...jsFiles({ "packages/a": { name: "@s/a" } }, {}),
		"packages/a/src/index.ts": "",
		"quest.toml": `[repo]
task_cache = "public"

[tests.test]
tier = "pr"
workspace = "js"
run = 'echo "ran $QUEST_UNITS"'
`,
	});
	const first = await runIn(dir, { all: true, cache: true }, { XDG_CACHE_HOME: tempDir(), ...producer }, fetch);
	expect(first.code, first.stderr).toBe(0);
	expect([...passes.keys()][0]).toContain("/%2540s%252Fa/");
	const second = await runIn(dir, { all: true, cache: true }, { XDG_CACHE_HOME: tempDir() }, fetch);
	expect(second.code, second.stderr).toBe(0);
	expect(second.stderr).toContain("quest: cached (hit) test:@s/a\n");
	expect(calls.map((c) => c.op)).toEqual(["lookup", "upload", "lookup", "download"]);
});

test.if(posix)("anonymous Kixel Quest lookups identify their bounded caller class", async () => {
	const fixture = remoteFixture("public");
	const run = (extra: NodeJS.ProcessEnv = {}, fetch = fixture.fetch) =>
		runIn(fixture.dir, { all: true, cache: true }, { XDG_CACHE_HOME: tempDir(), ...extra }, fetch);

	const local = await run({ GITHUB_ACTIONS: "false" });
	expect(local.code, local.stderr).toBe(0);
	expect(fixture.calls.at(-1)).toMatchObject({ op: "lookup", auth: null, caller: "local" });

	const gha = await run({ GITHUB_ACTIONS: "true" });
	expect(gha.code, gha.stderr).toBe(0);
	expect(fixture.calls.at(-1)).toMatchObject({ op: "lookup", auth: null, caller: "gha-no-oidc" });

	const primary = "http://127.0.0.1:8123";
	const primaryCalls: Request[] = [];
	const fallbackFetch = (async (input: string | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.url === `${primary}/tasks/lookup`) {
			primaryCalls.push(request);
			return Response.json({ results: [null] });
		}
		return fixture.fetch(input, init);
	}) as typeof globalThis.fetch;
	const beforeFallback = fixture.calls.length;
	const fallback = await run(
		{ QUEST_TASK_CACHE_URL: primary, QUEST_TASK_CACHE_FALLBACK_URL: "https://kixel.quest" },
		fallbackFetch,
	);
	expect(fallback.code, fallback.stderr).toBe(0);
	expect(primaryCalls).toHaveLength(1);
	expect(new Headers(primaryCalls[0]!.headers).get("X-Quest-Cache-Caller")).toBeNull();
	expect(fixture.calls.slice(beforeFallback).at(-1)).toMatchObject({ op: "lookup", auth: null, caller: "fallback" });

	const oidc = await run(fixture.producer);
	expect(oidc.code, oidc.stderr).toBe(0);
	const oidcLookup = fixture.calls.filter((call) => call.op === "lookup").at(-1);
	expect(oidcLookup).toMatchObject({ op: "lookup", auth: expect.stringContaining("Bearer ") });
	expect(oidcLookup).not.toHaveProperty("caller");

	const org = await run(fixture.reader);
	expect(org.code, org.stderr).toBe(0);
	const orgLookup = fixture.calls.filter((call) => call.op === "lookup").at(-1);
	expect(orgLookup).toMatchObject({ op: "lookup", auth: "Bearer org-read-token" });
	expect(orgLookup).not.toHaveProperty("caller");

	const nonKixelCalls: Request[] = [];
	const nonKixelFetch = (async (input: string | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		nonKixelCalls.push(request);
		return Response.json({ results: [null] });
	}) as typeof globalThis.fetch;
	const nonKixel = await run({ QUEST_TASK_CACHE_URL: primary }, nonKixelFetch);
	expect(nonKixel.code, nonKixel.stderr).toBe(0);
	expect(new Headers(nonKixelCalls[0]!.headers).get("X-Quest-Cache-Caller")).toBeNull();
});

test.if(posix)(
	"opt-in and visibility keep unconfigured checkouts on disk, route org tokens on public repos to tasks-public, and isolate private buckets",
	async () => {
		// Unconfigured repo: no remote calls even when OIDC and org tokens are present in the environment.
		const unconfigured = remoteFixture(null);
		const unconfiguredOut = await runIn(
			unconfigured.dir,
			{ all: true, cache: true },
			{ XDG_CACHE_HOME: tempDir(), ...unconfigured.producer, ...unconfigured.reader },
			unconfigured.fetch,
		);
		expect(unconfiguredOut.code, unconfiguredOut.stderr).toBe(0);
		expect(unconfigured.calls).toEqual([]);

		// Public repo with org token in shell profile: sends visibility "public" (never "private") and reads anonymously when unset.
		const pub = remoteFixture("public");
		const withOrg = await runIn(
			pub.dir,
			{ all: true, cache: true },
			{ XDG_CACHE_HOME: tempDir(), ...pub.reader },
			pub.fetch,
		);
		expect(withOrg.code, withOrg.stderr).toBe(0);
		expect(pub.calls).toEqual([{ op: "lookup", auth: "Bearer org-read-token", visibility: "public" }]);

		// Public repo returning JSON 404 (e.g. fork owner not allowlisted on Kixel Quest) treats lookup as miss.
		pub.setLookupStatus(404);
		const forkOut = await runIn(pub.dir, { all: true, cache: true }, { XDG_CACHE_HOME: tempDir() }, pub.fetch);
		expect(forkOut.code, forkOut.stderr).toBe(0);
		expect(forkOut.stderr).toContain("quest: skipping the Kixel Quest task cache, since it does not serve");

		// The same owner under a protected Actions OIDC token gets HTTP 403 JSON: still a miss, and nothing is uploaded.
		pub.setLookupStatus(403);
		const forkOidcBefore = pub.calls.length;
		const forkOidc = await runIn(
			pub.dir,
			{ all: true, cache: true },
			{ XDG_CACHE_HOME: tempDir(), ...pub.producer },
			pub.fetch,
		);
		expect(forkOidc.code, forkOidc.stderr).toBe(0);
		expect(forkOidc.stdout).toContain("ran");
		expect(forkOidc.stderr).toContain("quest: skipping the Kixel Quest task cache, since it does not serve");
		expect(pub.calls.slice(forkOidcBefore).map((call) => call.op)).toEqual(["lookup"]);

		// OIDC visibility mismatch (public quest.toml on a private fork) skips remote cleanly without anonymous leakage.
		pub.setLookupStatus(null);
		pub.claims.repository_visibility = "private";
		const mismatchBefore = pub.calls.length;
		const mismatch = await runIn(
			pub.dir,
			{ all: true, cache: true },
			{ XDG_CACHE_HOME: tempDir(), ...pub.producer },
			pub.fetch,
		);
		expect(mismatch.code, mismatch.stderr).toBe(0);
		expect(mismatch.stderr).toContain("skipping the Kixel Quest task cache");
		expect(pub.calls).toHaveLength(mismatchBefore);

		// Private repo without token skips remote lookup cleanly and keeps disk caching working.
		const priv = remoteFixture("private");
		const localOnly = { XDG_CACHE_HOME: tempDir() };
		const first = await runIn(priv.dir, { all: true, cache: true }, localOnly, priv.fetch);
		expect(first.code, first.stderr).toBe(0);
		expect(priv.calls).toEqual([]);
		const second = await runIn(priv.dir, { all: true, cache: true }, localOnly, priv.fetch);
		expect(second.stderr).toContain("quest: cached (hit) check\n");
		expect(priv.calls).toEqual([]);
	},
);

test.if(posix)("--no-local-cache ignores pre-populated local disk entries and stays read-only", async () => {
	const { dir, producer, reader, calls, fetch } = remoteFixture("private");
	// One stub PATH across runs, since the dev shell's environment entry is keyed by it.
	const { bin, log } = stubs();
	const sharedDisk = {
		PATH: `${bin}:${process.env.PATH}`,
		XDG_CACHE_HOME: tempDir(),
		XDG_CONFIG_HOME: tempDir(),
	};
	const captures = () => {
		const count = readFileSync(log, "utf8")
			.split("\n")
			.filter((line) => line.startsWith("nix develop ")).length;
		writeFileSync(log, "");
		return count;
	};
	// Populate the same-user disk caches, task passes and the dev shell's environment, without the remote cache.
	expect((await runIn(dir, { all: true, cache: true, remoteCache: false }, sharedDisk, fetch)).code).toBe(0);
	expect(cachedPasses(sharedDisk)).toHaveLength(1);
	const envCache = join(sharedDisk.XDG_CACHE_HOME, "quest", "dev-shell-env.sqlite");
	const plantedDatabase = new Database(envCache);
	const planted = plantedDatabase.query<{ key: string; value: string }, []>("SELECT key, value FROM entries").all();
	plantedDatabase.close();
	expect(planted).toHaveLength(1);
	expect(captures()).toBe(1);

	// Remote-only mode ignores those local disk entries and does not upload even with protected OIDC.
	const out = await runIn(
		dir,
		{ all: true, cache: true, localCache: false },
		{ ...sharedDisk, ...producer, ...reader },
		fetch,
	);
	expect(out.code, out.stderr).toBe(0);
	expect(out.stdout).toContain("ran");
	expect(calls.map((c) => c.op)).toEqual(["lookup"]);
	// The dev shell is captured afresh rather than read from the planted environment entry, which stays as it was.
	expect(captures()).toBe(1);
	const unchangedDatabase = new Database(envCache);
	expect(unchangedDatabase.query<{ key: string; value: string }, []>("SELECT key, value FROM entries").all()).toEqual(
		planted,
	);
	unchangedDatabase.close();

	// Nor does a remote-only run leave an environment entry behind for a later run to trust.
	const freshDisk = { ...sharedDisk, XDG_CACHE_HOME: tempDir(), XDG_CONFIG_HOME: tempDir() };
	const fresh = await runIn(dir, { all: true, cache: true, localCache: false }, { ...freshDisk, ...reader }, fetch);
	expect(fresh.code, fresh.stderr).toBe(0);
	expect(captures()).toBe(1);
	expect(existsSync(join(freshDisk.XDG_CACHE_HOME, "quest", "dev-shell-env.sqlite"))).toBe(false);
});

test.if(posix)(
	"corrupt remote passes rerun, refused uploads stay uncached on disk, and an unavailable cache warns once without leaking signed URLs",
	async () => {
		const { dir, producer, reader, calls, fetch, passes, setLookupStatus, setUploadStatus } = remoteFixture("private");
		const host = () => ({ XDG_CACHE_HOME: tempDir(), XDG_CONFIG_HOME: tempDir() });
		expect((await runIn(dir, { all: true, cache: true }, { ...host(), ...producer }, fetch)).code).toBe(0);
		// Corrupt the stored remote pass by removing its declared report -> consumer reruns as a miss.
		for (const pass of passes.values()) pass.reports = [];
		const rerun = await runIn(dir, { all: true, cache: true }, { ...host(), ...reader }, fetch);
		expect(rerun.code, rerun.stderr).toBe(0);
		expect(rerun.stdout).toContain("ran");
		expect(calls.map((c) => c.op)).toEqual(["lookup", "upload", "lookup", "download"]);

		// A refused upload aborts and leaves local disk empty so a retry can publish.
		setUploadStatus(401);
		const refusedHost = { ...host(), ...producer };
		await expect(runIn(dir, { all: true, cache: true }, refusedHost, fetch)).rejects.toThrow(
			"upload failed (HTTP 401)",
		);
		expect(cachedPasses(refusedHost)).toEqual([]);

		// An unavailable upload warns once and still writes the pass to local disk.
		const warning = "quest: skipping the Kixel Quest task cache for the rest of this run";
		setUploadStatus(503);
		const failedHost = { ...host(), ...producer };
		const failed = await runIn(dir, { all: true, cache: true }, failedHost, fetch);
		expect(failed.code, failed.stderr).toBe(0);
		expect(failed.stderr.split(warning)).toHaveLength(2);
		expect(failed.stderr).toContain("upload failed (HTTP 503)");
		expect(cachedPasses(failedHost)).toHaveLength(1);

		// An unavailable lookup runs the task locally, and the writer then skips uploading to it.
		setUploadStatus(null);
		for (const status of [503, 429]) {
			setLookupStatus(status);
			const lookupBefore = calls.length;
			const downHost = { ...host(), ...producer };
			const down = await runIn(dir, { all: true, cache: true }, downHost, fetch);
			expect(down.code, down.stderr).toBe(0);
			expect(down.stdout).toContain("ran");
			expect(down.stderr.split(warning)).toHaveLength(2);
			expect(calls.slice(lookupBefore).map((c) => c.op)).toEqual(["lookup"]);
			expect(cachedPasses(downHost)).toHaveLength(1);
		}

		// A download transport failure misses, and its warning hides the signed URL.
		setLookupStatus(null);
		const broken = (async (input: string | URL, init?: RequestInit) => {
			if (String(input).startsWith(TASK_STORAGE)) throw new Error(`${input}&X-Amz-Signature=secret timed out`);
			return fetch(input, init);
		}) as typeof globalThis.fetch;
		const missed = await runIn(dir, { all: true, cache: true }, { ...host(), ...reader }, broken);
		expect(missed.code, missed.stderr).toBe(0);
		expect(missed.stdout).toContain("ran");
		expect(missed.stderr).toContain(`${warning}: Kixel Quest task cache download did not complete`);
		expect(missed.stderr).not.toContain("X-Amz-Signature=secret");
	},
);

test.if(posix)(
	"task subprocesses never see cache tokens or Actions OIDC request variables, whether or not a cache is in use",
	async () => {
		const { dir, producer, reader, fetch } = remoteFixture("public", {
			"quest.toml": `[repo]
task_cache = "public"

[tests.keyed]
tier = "pr"
pass = ["QUEST_TASK_CACHE_TOKEN", "QUEST_TASK_CACHE_URL_TOKEN", "QUEST_TASK_CACHE_URL_WRITE_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"]
run = 'test -z "$QUEST_TASK_CACHE_TOKEN$QUEST_TASK_CACHE_URL_TOKEN$QUEST_TASK_CACHE_URL_WRITE_TOKEN"; test -z "$ACTIONS_ID_TOKEN_REQUEST_TOKEN"; echo keyed'

[tests.uncached]
tier = "pr"
nix = false
run = 'test -z "$QUEST_TASK_CACHE_TOKEN"; printf "oidc=%s\\n" "$ACTIONS_ID_TOKEN_REQUEST_TOKEN"'
`,
		});
		const env = { ...producer, ...reader, QUEST_TASK_CACHE_URL_TOKEN: "r", QUEST_TASK_CACHE_URL_WRITE_TOKEN: "w" };
		// Active remote caching strips OIDC from both keyed and uncached tasks.
		const active = await runIn(dir, { all: true, cache: true }, { ...env, XDG_CACHE_HOME: tempDir() }, fetch);
		expect(active.code, active.stderr).toBe(0);
		expect(active.stdout).toContain("uncached | oidc=\n");

		// With --no-remote-cache, both keyed and uncached tasks still lose OIDC.
		const diskOnly = await runIn(
			dir,
			{ all: true, cache: true, remoteCache: false },
			{ ...env, XDG_CACHE_HOME: tempDir() },
			fetch,
		);
		expect(diskOnly.code, diskOnly.stderr).toBe(0);
		expect(diskOnly.stdout).toContain("keyed    | keyed\n");
		expect(diskOnly.stdout).toContain("uncached | oidc=\n");

		// With --no-cache, caching is off completely, and tasks still lose cache tokens and OIDC.
		const uncachedOnly = await runIn(
			dir,
			{ all: true, only: ["uncached"], cache: false },
			{ ...env, XDG_CACHE_HOME: tempDir() },
			fetch,
		);
		expect(uncachedOnly.code, uncachedOnly.stderr).toBe(0);
		expect(uncachedOnly.stdout).toContain("uncached | oidc=\n");
	},
);

const HOST_CACHE = "http://127.0.0.1:8123";

test.if(posix)("relative pass URLs stay under the configured host's pass directory", async () => {
	const { dir, reader } = remoteFixture("public");
	const path = `/tasks/pass/public/${"a".repeat(64)}`;
	const calls: { url: string; auth: string | null }[] = [];
	const run = (base: string, url: string) => {
		calls.length = 0;
		const fetch = (async (input: string | URL, init?: RequestInit) => {
			calls.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
			if (String(input) === `${base}/tasks/lookup`) return Response.json({ results: [{ seconds: 1, url }] });
			const reports = [{ name: "junit.xml", base64: Buffer.from("<testsuites/>").toString("base64") }];
			return Response.json({ task: "check", crate: null, seconds: 1, reports });
		}) as typeof globalThis.fetch;
		return runIn(
			dir,
			{ all: true, cache: true },
			{
				XDG_CACHE_HOME: tempDir(),
				...reader,
				QUEST_TASK_CACHE_URL: base,
				QUEST_TASK_CACHE_URL_TOKEN: "r",
			},
			fetch,
		);
	};

	for (const base of [
		HOST_CACHE,
		"https://cache.example",
		"https://cache.example/cache",
		"http://[fd7a:115c:a1e0::7]/cache",
	]) {
		const hit = await run(base, path);
		expect(hit.code, hit.stderr).toBe(0);
		expect(hit.stderr).toContain("quest: cached (hit) check\n");
		expect(calls).toEqual([
			{ url: `${base}/tasks/lookup`, auth: "Bearer r" },
			{ url: base + path, auth: "Bearer r" },
		]);
	}

	const base = "https://cache.example/cache";
	// Existing servers can still supply an absolute pass URL below the configured base.
	expect((await run(base, base + path)).stderr).toContain("quest: cached (hit) check\n");
	expect(calls.at(-1)).toEqual({ url: base + path, auth: "Bearer r" });
	for (const url of [
		"/tasks/pass/../../other",
		"/tasks/pass/%2e%2e/other",
		"https://user@cache.example/cache/tasks/pass/x",
		// Another service on the origin a reverse proxy shares, by itself, by query, or by an escape the proxy decodes.
		`${base}/admin`,
		`${base}/tasks/upload`,
		`${base}/tasks/pass/../upload`,
		`${base}/tasks/passes/x`,
		`${base}${path}?next=/admin`,
		`${base}${path}#x`,
		`${path}?next=/admin`,
		`${path}#x`,
		"/tasks/pass/..%2f..%2fadmin",
		`${base}/tasks/pass/..%5Cadmin`,
	]) {
		await expect(run(base, url)).rejects.toThrow("returned a download URL outside its task storage");
		expect(calls).toEqual([{ url: `${base}/tasks/lookup`, auth: "Bearer r" }]);
	}
	await expect(run("https://kixel.quest", path)).rejects.toThrow(
		"Kixel Quest task cache returned a download URL outside its task storage",
	);
	expect(calls).toEqual([{ url: "https://kixel.quest/tasks/lookup", auth: "Bearer org-read-token" }]);
});

/**
 * A loopback or tailnet cache server at `base` in front of `inner`: it stores passes itself, answers hits with relative
 * `/tasks/pass/` URLs (or, with `presign`, Kixel Quest storage URLs), and refuses uploads without the write token.
 */
function hostCache(inner: typeof globalThis.fetch, base = HOST_CACHE, presign = false) {
	const passes = new Map<string, TaskResult>();
	const calls: { op: string; url: string; auth: string | null; visibility?: string }[] = [];
	let status: number | null = null;
	const objectPath = (lookup: { repository: string; os: string; arch: string }, visibility: string, unit: TaskUnit) =>
		`/tasks-${visibility}/${lookup.repository}/${lookup.os}/${lookup.arch}/${unit.task}/${encodeURIComponent(unitNameSegment(unit.crate ?? "-"))}/${unit.digest}.json`;
	const prefix = new URL(base).pathname.replace(/\/+$/, "");
	const origin = new URL(base).origin;
	const fetch = (async (input: string | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const auth = new Headers(init?.headers).get("authorization");
		const stored = url.origin === TASK_STORAGE ? url.pathname : url.pathname.slice(`${prefix}/tasks/pass`.length);
		if (url.origin === origin && url.pathname === `${prefix}/tasks/lookup`) {
			const asked = parseTaskLookup(JSON.parse(String(init?.body)));
			calls.push({ op: "lookup", url: url.href, auth, visibility: asked.visibility });
			if (status !== null) return Response.json({ error: "refused" }, { status });
			if (auth === null && asked.visibility === "private") return Response.json({}, { status: 401 });
			const results = asked.units.map((unit) => {
				const path = objectPath(asked, asked.visibility!, unit);
				const pass = passes.get(path);
				if (pass === undefined) return null;
				return {
					seconds: pass.seconds,
					url: presign ? `${TASK_STORAGE}${path}?sig=1` : `/tasks/pass${path}`,
				};
			});
			return Response.json({ results });
		}
		if (url.origin === origin && url.pathname === `${prefix}/tasks/upload`) {
			const sent = parseTaskUpload(JSON.parse(String(init?.body)));
			calls.push({ op: "upload", url: url.href, auth, visibility: sent.visibility });
			if (auth !== "Bearer w") return Response.json({ error: "read only" }, { status: 403 });
			passes.set(
				objectPath(sent, sent.visibility, { ...sent.result, digest: sent.digest }),
				structuredClone(sent.result),
			);
			return Response.json({ stored: true });
		}
		if ((url.origin === origin || (presign && url.origin === TASK_STORAGE)) && passes.has(stored)) {
			calls.push({ op: "download", url: url.origin, auth });
			return Response.json(passes.get(stored));
		}
		if (url.origin === origin) throw new Error(`unexpected fetch: ${url}`);
		return inner(input, init);
	}) as typeof globalThis.fetch;
	return {
		fetch,
		calls,
		passes,
		setStatus: (next: number | null) => {
			status = next;
		},
	};
}

test.if(posix)(
	"a loopback cache server takes writer uploads, serves its own passes with its token, and read tokens only look up",
	async () => {
		const { dir, calls: kixel, fetch: inner } = remoteFixture("private");
		const server = hostCache(inner);
		const host = (extra: NodeJS.ProcessEnv) => ({
			XDG_CACHE_HOME: tempDir(),
			QUEST_TASK_CACHE_URL: HOST_CACHE,
			...extra,
		});
		const run = (env: NodeJS.ProcessEnv, options: Partial<TestOptions> = {}) =>
			runIn(dir, { all: true, cache: true, ...options }, env, server.fetch);
		const ops = () => server.calls.map((call) => `${call.op} ${call.auth}`);

		// No token reads nothing private; a read token misses and uploads nothing.
		expect((await run(host({}))).stdout).toContain("ran");
		expect(server.calls).toEqual([]);
		// Nor does a fallback, which never gets a host token, and the skip names it.
		const skipped = await run(
			host({ QUEST_TASK_CACHE_URL_TOKEN: "r", QUEST_TASK_CACHE_FALLBACK_URL: "http://[::1]:8124" }),
		);
		expect(skipped.stderr).toContain(
			"quest: skipping the fallback task cache at http://[::1]:8124, since this run has no credential to read it with\n",
		);
		server.calls.length = 0;
		expect((await run(host({ QUEST_TASK_CACHE_URL_TOKEN: "r" }))).stdout).toContain("ran");
		expect(ops()).toEqual(["lookup Bearer r"]);
		// A write token stays read-only under --no-local-cache.
		expect((await run(host({ QUEST_TASK_CACHE_URL_WRITE_TOKEN: "w" }), { localCache: false })).stdout).toContain("ran");
		expect(ops().slice(1)).toEqual(["lookup Bearer w"]);

		const writer = await run(host({ QUEST_TASK_CACHE_URL_TOKEN: "r", QUEST_TASK_CACHE_URL_WRITE_TOKEN: "w" }));
		expect(writer.code, writer.stderr).toBe(0);
		expect(ops().slice(2)).toEqual(["lookup Bearer w", "upload Bearer w"]);
		expect(server.calls.every((call) => call.visibility === "private")).toBe(true);

		const reader = await run(host({ QUEST_TASK_CACHE_URL_TOKEN: "r" }));
		expect(reader.code, reader.stderr).toBe(0);
		expect(reader.stderr).toContain("quest: cached (hit) check\n");
		expect(server.calls.slice(4)).toEqual([
			{ op: "lookup", url: `${HOST_CACHE}/tasks/lookup`, auth: "Bearer r", visibility: "private" },
			{ op: "download", url: HOST_CACHE, auth: "Bearer r" },
		]);
		// Kixel Quest never sees a request or a host token.
		expect(kixel).toEqual([]);
	},
);

test.if(posix)(
	"task-cache.json configures the host cache, is reread each run, and any variable replaces it whole",
	async () => {
		const { dir, calls: kixel, fetch: inner } = remoteFixture("private");
		const server = hostCache(inner);
		const config = tempDir();
		const file = join(config, "quest", "task-cache.json");
		const run = (env: NodeJS.ProcessEnv = {}, options: Partial<TestOptions> = {}) =>
			runIn(
				dir,
				{ all: true, cache: true, ...options },
				{ XDG_CACHE_HOME: tempDir(), XDG_CONFIG_HOME: config, ...env },
				server.fetch,
			);
		const ops = () => server.calls.splice(0).map((call) => `${call.op} ${call.auth}`);

		// The read token alone looks up; replacing the file rotates it on the next run.
		writeObject(file, { url: HOST_CACHE, read_token: "r" });
		expect((await run()).code).toBe(0);
		writeObject(file, { url: HOST_CACHE, read_token: "r2" });
		expect((await run()).code).toBe(0);
		expect(ops()).toEqual(["lookup Bearer r", "lookup Bearer r2"]);

		// With a write token it publishes, and a read-only run reads with the read token.
		writeObject(file, {
			url: HOST_CACHE,
			fallback_url: "http://127.0.0.1:8124",
			read_token: "r",
			write_token: "w",
		});
		expect((await run({}, { localCache: false })).code).toBe(0);
		expect(ops()).toEqual(["lookup Bearer r"]);
		const writer = await run({ QUEST_TASK_CACHE_URL: " " });
		expect(writer.code, writer.stderr).toBe(0);
		expect(ops()).toEqual(["lookup Bearer w", "upload Bearer w"]);
		// The file's fallback gets no host token, so this private repository skips it.
		expect(writer.stderr).toContain("skipping the fallback task cache at http://127.0.0.1:8124");

		// Any variable makes the environment the only source: no file token, fallback, or write access.
		const url = await run({ QUEST_TASK_CACHE_URL: HOST_CACHE });
		expect(ops()).toEqual([]);
		const reader = await run({ QUEST_TASK_CACHE_URL: HOST_CACHE, QUEST_TASK_CACHE_URL_TOKEN: "r9" });
		expect(ops()).toEqual(["lookup Bearer r9", "download Bearer r9"]);
		for (const { stderr } of [url, reader]) expect(stderr).not.toContain("fallback");
		expect(kixel).toEqual([]);

		// Invalid files fail loud without repeating a token.
		const refused = async (value: object, message: string) => {
			writeObject(file, value);
			const error = await run().then(
				() => null,
				(error: Error) => error.message,
			);
			expect(error).toContain(message);
			expect(error).not.toContain("s3cret");
		};
		await refused({ url: HOST_CACHE, token: "s3cret" }, `${file} must hold {"url"`);
		await refused({ read_token: "s3cret" }, `${file} must hold {"url"`);
		await refused([], `${file} must hold {"url"`);
		await refused({ url: HOST_CACHE, write_token: "" }, `${file}: write_token must be a non-empty string`);
		await refused({ url: HOST_CACHE, read_token: "s3cret!" }, `${file}: read_token must be a base64url bearer token`);
		await refused({ url: "http://cache.example" }, `${file}: url must use HTTPS, or HTTP to a loopback`);
		await refused(
			{ url: HOST_CACHE, fallback_url: "https://cache.example" },
			`${file}: fallback_url must be https://kixel.quest or a loopback HTTP(S) URL`,
		);
		await refused(
			{ url: HOST_CACHE, fallback_url: `${HOST_CACHE}/` },
			`${file}: fallback_url names the same server as ${file}: url`,
		);
		writeObject(file, { url: HOST_CACHE, read_token: "s3cret" });
		chmodSync(file, 0o644);
		await expect(run()).rejects.toThrow(`${file} is accessible by other users`);
	},
);

test.if(posix)("only loopback servers can serve anonymous fallbacks outside Kixel Quest", async () => {
	const { dir, fetch: inner } = remoteFixture("public");
	const primary = hostCache(inner, "https://cache.example");
	const run = (url: string, fetch = primary.fetch) =>
		runIn(
			dir,
			{ all: true, cache: true },
			{
				XDG_CACHE_HOME: tempDir(),
				QUEST_TASK_CACHE_URL: "https://cache.example",
				QUEST_TASK_CACHE_URL_TOKEN: "r",
				QUEST_TASK_CACHE_FALLBACK_URL: url,
			},
			fetch,
		);
	for (const url of [
		"http://100.64.0.7:8080",
		"https://remote.example",
		"https://kixel.quest/cache",
		"ftp://localhost",
		"http://localhost:8124",
	])
		await expect(run(url)).rejects.toThrow(
			"QUEST_TASK_CACHE_FALLBACK_URL must be https://kixel.quest or a loopback HTTP(S) URL, with HTTP to 127.0.0.1 or [::1]. Non-loopback quest cache serve requires authentication.",
		);
	expect(primary.calls).toEqual([]);
	for (const url of ["http://127.0.0.1:8124", "http://[::1]:8124", "https://localhost:8124"]) {
		const fallback = hostCache(primary.fetch, url);
		const out = await run(url, fallback.fetch);
		expect(out.code, out.stderr).toBe(0);
		expect(fallback.calls).toEqual([{ op: "lookup", url: `${url}/tasks/lookup`, auth: null, visibility: "public" }]);
	}
});

test.if(posix)(
	"a primary cache miss falls back read-only, and presigned storage URLs never get the host token",
	async () => {
		const { dir, producer, reader, calls: kixel, fetch: inner } = remoteFixture("public");
		const server = hostCache(inner, "http://[fd7a:115c:a1e0::7]/cache/");
		const fallback = {
			QUEST_TASK_CACHE_URL: "http://[fd7a:115c:a1e0::7]/cache/",
			QUEST_TASK_CACHE_URL_WRITE_TOKEN: "w",
			QUEST_TASK_CACHE_FALLBACK_URL: "https://kixel.quest",
			...reader,
		};
		const run = (env: NodeJS.ProcessEnv) =>
			runIn(dir, { all: true, cache: true }, { XDG_CACHE_HOME: tempDir(), ...env }, server.fetch);
		// A protected Actions run publishes to Kixel Quest.
		expect((await run(producer)).code).toBe(0);
		expect(kixel.map((call) => call.op)).toEqual(["lookup", "upload"]);

		// The host server misses; Kixel Quest's hit replays with its org token and is not copied back.
		const hit = await run(fallback);
		expect(hit.code, hit.stderr).toBe(0);
		expect(hit.stderr).toContain("quest: cached (hit) check\n");
		expect(server.calls.map((call) => `${call.op} ${call.url} ${call.auth}`)).toEqual([
			"lookup http://[fd7a:115c:a1e0::7]/cache/tasks/lookup Bearer w",
		]);
		expect(kixel.slice(2)).toEqual([
			{ op: "lookup", auth: "Bearer org-read-token", visibility: "public" },
			{ op: "download", auth: null },
		]);

		// An unavailable host server falls back to Kixel Quest's hit with one warning.
		server.setStatus(503);
		const fellBack = await run(fallback);
		expect(fellBack.code, fellBack.stderr).toBe(0);
		expect(fellBack.stderr).toContain("quest: cached (hit) check\n");
		expect(fellBack.stderr).toContain(
			"quest: skipping the task cache at http://[fd7a:115c:a1e0::7]/cache for the rest of this run",
		);
		server.setStatus(null);

		// Kixel Quest's hits must be its presigned storage objects, never its own origin.
		const ownUrls = (async (input: string | URL, init?: RequestInit) => {
			const response = await server.fetch(input, init);
			if (String(input) !== "https://kixel.quest/tasks/lookup") return response;
			return new Response((await response.text()).replaceAll(TASK_STORAGE, "https://kixel.quest/tasks/pass"), response);
		}) as typeof globalThis.fetch;
		await expect(
			runIn(dir, { all: true, cache: true }, { XDG_CACHE_HOME: tempDir(), ...reader }, ownUrls),
		).rejects.toThrow("Kixel Quest task cache returned a download URL outside its task storage");

		// A host server answering with presigned storage URLs gets no token sent to storage.
		const presigning = hostCache(inner, "http://100.100.1.2:9000", true);
		const writer = await runIn(
			dir,
			{ all: true, cache: true },
			{
				XDG_CACHE_HOME: tempDir(),
				QUEST_TASK_CACHE_URL: "http://100.100.1.2:9000",
				QUEST_TASK_CACHE_URL_WRITE_TOKEN: "w",
			},
			presigning.fetch,
		);
		expect(writer.code, writer.stderr).toBe(0);
		const replay = await runIn(
			dir,
			{ all: true, cache: true },
			{
				XDG_CACHE_HOME: tempDir(),
				QUEST_TASK_CACHE_URL: "http://100.100.1.2:9000",
				QUEST_TASK_CACHE_URL_TOKEN: "r",
			},
			presigning.fetch,
		);
		expect(replay.stderr).toContain("quest: cached (hit) check\n");
		expect(presigning.calls.at(-1)).toEqual({ op: "download", url: TASK_STORAGE, auth: null });
	},
);

test.if(posix)(
	"cache server URLs refuse plain public HTTP, refusals fail loud, and unavailable servers degrade",
	async () => {
		const { dir, fetch: inner } = remoteFixture("public");
		const server = hostCache(inner, "https://cache.example");
		const run = (env: NodeJS.ProcessEnv) =>
			runIn(dir, { all: true, cache: true }, { XDG_CACHE_HOME: tempDir(), ...env }, server.fetch);
		for (const url of ["http://cache.example", "http://100.128.0.1", "http://[fd7a:115c:a1e1::1]", "http://localhost"])
			await expect(run({ QUEST_TASK_CACHE_URL: url })).rejects.toThrow(
				"QUEST_TASK_CACHE_URL must use HTTPS, or HTTP to a loopback or Tailscale address",
			);
		await expect(
			run({ QUEST_TASK_CACHE_URL: "https://kixel.quest/", QUEST_TASK_CACHE_FALLBACK_URL: "https://kixel.quest" }),
		).rejects.toThrow("QUEST_TASK_CACHE_FALLBACK_URL names the same server");

		// An HTTPS host server works anonymously for a public repository, and its refusals stop the run.
		expect((await run({ QUEST_TASK_CACHE_URL: "https://cache.example" })).code).toBe(0);
		expect(server.calls.map((call) => `${call.op} ${call.auth}`)).toEqual(["lookup null"]);
		for (const status of [401, 403, 404]) {
			server.setStatus(status);
			await expect(run({ QUEST_TASK_CACHE_URL: "https://cache.example" })).rejects.toThrow(
				`task cache at https://cache.example lookup failed (HTTP ${status}); use --no-remote-cache`,
			);
		}
		// A redirect is a misconfigured URL, not an outage.
		const redirecting = (async () =>
			new Response(null, {
				status: 302,
				headers: { location: "https://elsewhere.example/" },
			})) as unknown as typeof globalThis.fetch;
		await expect(
			runIn(
				dir,
				{ all: true, cache: true },
				{ XDG_CACHE_HOME: tempDir(), QUEST_TASK_CACHE_URL: "https://cache.example" },
				redirecting,
			),
		).rejects.toThrow("task cache at https://cache.example lookup answered a redirect (HTTP 302)");
		// An unavailable one warns and runs the task locally.
		for (const status of [502, 503]) {
			server.setStatus(status);
			const down = await run({ QUEST_TASK_CACHE_URL: "https://cache.example" });
			expect(down.code, down.stderr).toBe(0);
			expect(down.stdout).toContain("ran");
			expect(down.stderr).toContain(
				`quest: skipping the task cache at https://cache.example for the rest of this run: task cache at https://cache.example lookup failed (HTTP ${status})`,
			);
		}
		// A hit outside the server's base path is refused, before its token is sent there.
		server.setStatus(null);
		const based = hostCache(inner, "https://cache.example/cache");
		const env = { QUEST_TASK_CACHE_URL: "https://cache.example/cache", QUEST_TASK_CACHE_URL_WRITE_TOKEN: "w" };
		const call = (fetch: typeof globalThis.fetch) =>
			runIn(dir, { all: true, cache: true }, { XDG_CACHE_HOME: tempDir(), ...env }, fetch);
		expect((await call(based.fetch)).code).toBe(0);
		const escaping = (async (input: string | URL, init?: RequestInit) => {
			const response = await based.fetch(input, init);
			if (!String(input).endsWith("/tasks/lookup")) return response;
			return new Response((await response.text()).replaceAll("/tasks/pass/", "https://cache.example/other/"), response);
		}) as typeof globalThis.fetch;
		await expect(call(escaping)).rejects.toThrow("returned a download URL outside its task storage");
		expect(based.calls.map((c) => c.op)).toEqual(["lookup", "upload", "lookup"]);

		// A fallback's refusal stops the run too.
		server.setStatus(null);
		const withFallback = {
			QUEST_TASK_CACHE_URL: "https://cache.example",
			QUEST_TASK_CACHE_FALLBACK_URL: "https://kixel.quest",
		};
		const answering = (status: number | null, primaryDown: boolean) =>
			(async (input: string | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				if (url.origin === "https://cache.example" && primaryDown) throw new Error("connection refused");
				if (url.origin === "https://kixel.quest" && status !== null)
					return Response.json({ error: "down" }, { status });
				return server.fetch(input, init);
			}) as typeof globalThis.fetch;
		const fallbackRun = (fetch: typeof globalThis.fetch) =>
			runIn(dir, { all: true, cache: true }, { XDG_CACHE_HOME: tempDir(), ...withFallback }, fetch);
		await expect(fallbackRun(answering(403, false))).rejects.toThrow("Kixel Quest task cache lookup failed (HTTP 403)");

		// An unavailable primary falls back, and with every server unavailable the run warns once per server and runs
		// locally.
		const primaryWarning = "quest: skipping the task cache at https://cache.example for the rest of this run";
		const fallbackWarning = "quest: skipping the Kixel Quest task cache for the rest of this run";
		const fellBack = await fallbackRun(answering(null, true));
		expect(fellBack.code, fellBack.stderr).toBe(0);
		expect(fellBack.stderr.split(primaryWarning)).toHaveLength(2);
		expect(fellBack.stderr).not.toContain(fallbackWarning);
		const allDown = await fallbackRun(answering(503, true));
		expect(allDown.code, allDown.stderr).toBe(0);
		expect(allDown.stdout).toContain("ran");
		expect(allDown.stderr.split(primaryWarning)).toHaveLength(2);
		expect(allDown.stderr.split(fallbackWarning)).toHaveLength(2);
	},
);

test.if(process.platform === "linux")(
	"an armv7 pass is reused on its host and never asked of the remote cache",
	async () => {
		const { dir, calls, fetch, producer } = remoteFixture("public", {
			"quest.toml": `[repo]
task_cache = "public"
[tests.check]
tier = "pr"
platforms = ["linux/aarch64", "linux/armv7"]
run = "echo $QUEST_PLATFORM"
`,
		});
		const { bin } = stubs();
		writeFileSync(join(bin, "setarch"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		const env = { PATH: `${bin}:${process.env.PATH}`, XDG_CACHE_HOME: tempDir(), ...producer };
		const go = (options: Partial<TestOptions>) => runIn(dir, { all: true, cache: true, ...options }, env, fetch);
		const armv7: Partial<TestOptions> = { platforms: ["linux/armv7"] };
		const arch = Object.getOwnPropertyDescriptor(process, "arch")!;
		Object.defineProperty(process, "arch", { ...arch, value: "arm64" });
		try {
			expect((await go(armv7)).stdout).toContain("linux/armv7");
			expect((await go(armv7)).stderr).toContain("cached (hit) check");
			// Nor does a run with no disk cache fall back to it.
			expect((await go({ ...armv7, localCache: false })).stdout).toContain("linux/armv7");
			expect(calls).toEqual([]);
			// The 64-bit host's own pass is another, and shared.
			expect((await go({})).stdout).toContain("linux/aarch64");
			expect(calls.map(({ op }) => op)).toEqual(["lookup", "upload"]);
		} finally {
			Object.defineProperty(process, "arch", arch);
		}
	},
);
