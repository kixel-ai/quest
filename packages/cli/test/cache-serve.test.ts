import { expect, test } from "bun:test";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import {
	parseTaskLookupAnswer,
	TASK_LOOKUP_BODY_LIMIT,
	TASK_LOOKUP_LIMIT,
	TASK_UPLOAD_LIMIT,
	type TaskUnit,
} from "@kixel-ai/quest-protocol/task-cache";
import { stubEnv } from "@kixel-ai/quest-test-support/stubs";
import { initRepository, onTestEnd, tempDir } from "./fixture";
import { remoteFixture, runIn } from "./test-shared";

const cli = ["--no-env-file", "packages/cli/src/bin.ts"];
const posix = process.platform !== "win32";

function tokens() {
	const dir = tempDir();
	const read = join(dir, "read");
	const write = join(dir, "write");
	writeFileSync(read, "read_token\n");
	writeFileSync(write, "write-token\n");
	return ["--read-token-file", read, "--write-token-file", write];
}

async function start(dir = tempDir(), args = tokens()) {
	const child = spawn(process.execPath, [...cli, "cache", "serve", "--listen", "127.0.0.1:0", "--dir", dir, ...args]);
	const exited = once(child, "close");
	let errors = "";
	child.stderr.on("data", (data) => (errors += data));
	const stop = async (signal: NodeJS.Signals = "SIGTERM") => {
		if (child.exitCode === null && child.signalCode === null) child.kill(signal);
		expect((await exited)[0], errors).toBe(0);
	};
	onTestEnd(async () => {
		if (child.exitCode === null && child.signalCode === null) await stop();
	});
	for await (const line of createInterface({ input: child.stdout })) {
		const base = new URL(line).origin;
		expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
		return { base, stop };
	}
	await exited;
	throw new Error(errors || "cache serve exited without a URL");
}

const scope = { repository: "owner/repo", os: "linux", arch: "x86_64", visibility: "private" };
const result = { task: "check", crate: "@org/package", seconds: 1.25, reports: [] };
const unit = { task: result.task, crate: result.crate, digest: "a".repeat(64) };
const upload = { ...scope, digest: unit.digest, result };
const lookup = { ...scope, units: [unit] };
const auth = (token?: string): Record<string, string> => (token ? { Authorization: `Bearer ${token}` } : {});
const post = (base: string, route: string, value: unknown, token?: string) =>
	fetch(`${base}/tasks/${route}`, {
		method: "POST",
		headers: { ...auth(token), "Content-Type": "application/json" },
		body: JSON.stringify(value),
	});

async function hits(base: string, body: typeof scope & { units: TaskUnit[] }, token?: string) {
	const response = await post(base, "lookup", body, token);
	expect(response.status).toBe(200);
	return parseTaskLookupAnswer(await response.json(), body.units).results;
}

test("a non-loopback listener needs both token files and every configured token must be usable", async () => {
	const outside = ["--listen", "192.0.2.1:0"];
	const args = tokens();
	const blank = tokens();
	writeFileSync(blank[1]!, "\n");
	const refused = (given: string[], why: string) => expect(start(tempDir(), given)).rejects.toThrow(why);
	await Promise.all([
		refused([...outside, ...args.slice(0, 2)], "outside loopback"),
		refused([...outside, ...args.slice(2)], "outside loopback"),
		refused([...outside, ...args, "--write-token-file", join(tempDir(), "missing")], "missing"),
		refused([...args, "--write-token-file", args[1]!], "must differ"),
		refused(blank, "base64url"),
		refused(["--listen", "127.0.0.1:65536"], "--listen"),
	]);
});

test.if(posix)("an unconfigured loopback server grants only public reads", async () => {
	const { base } = await start(tempDir(), []);
	expect(await hits(base, { ...lookup, visibility: "public" })).toEqual([null]);
	expect((await post(base, "lookup", lookup)).status).toBe(401);
	expect((await post(base, "lookup", lookup, "read_token")).status).toBe(401);
	expect((await post(base, "upload", { ...upload, visibility: "public" }, "write-token")).status).toBe(401);
});

test.if(posix)("loopback with only a write token serves public passes anonymously", async () => {
	const { base } = await start(tempDir(), tokens().slice(2));
	expect((await post(base, "lookup", lookup)).status).toBe(401);
	const published = { ...upload, visibility: "public" };
	expect((await post(base, "upload", published, "write-token")).status).toBe(200);
	const [hit] = await hits(base, { ...lookup, visibility: "public" });
	expect(await (await fetch(new URL(hit!.url, base))).json()).toEqual(result);
});

test.if(posix)(
	"quest test uploads a miss and replays its report in a separate worktree without a local cache",
	async () => {
		const { base } = await start();
		const dir = initRepository();
		const other = tempDir();
		const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args]);
		const report = '<testsuites><testsuite name="check"><testcase name="ok"/></testsuite></testsuites>';
		writeFileSync(join(dir, "flake.nix"), "{}");
		writeFileSync(join(dir, ".gitignore"), "junit.xml\n");
		writeFileSync(
			join(dir, "quest.toml"),
			`[repo]
task_cache = "private"
[tests.check]
tier = "pr"
run = """echo executed
printf '%s' '${report}' > junit.xml"""
junit = "junit.xml"
`,
		);
		git("remote", "add", "origin", "git@github.com:Owner/Repo.git");
		git("add", ".");
		git("commit", "-qm", "fixture");
		git("worktree", "add", "--quiet", "--detach", other);
		// A runner's Cargo flags can tie a cache key to the checkout, even for a task that never runs Cargo.
		const runnerCargoHome = tempDir();
		writeFileSync(join(runnerCargoHome, "config.toml"), '[build]\nrustflags = ["-C", "link-arg=-fuse-ld=mold"]\n');
		stubEnv("CARGO_HOME", runnerCargoHome);
		const cargoHome = tempDir();
		const bin = tempDir();
		writeFileSync(
			join(bin, "nix"),
			`#!/bin/sh
case "$1" in
path-info) echo /nix/store/test-shell.drv ;;
develop) shift 3; exec "$@" ;;
*) exit 1 ;;
esac
`,
			{ mode: 0o755 },
		);
		const run = (root: string, writer: boolean) =>
			promisify(execFile)(
				process.execPath,
				[...cli, "--root", root, "test", "--all", ...(writer ? [] : ["--no-local-cache"])],
				{
					env: {
						...process.env,
						PATH: `${bin}:${process.env.PATH}`,
						CARGO_HOME: cargoHome,
						XDG_CACHE_HOME: tempDir(),
						QUEST_TASK_CACHE_URL: base,
						QUEST_TASK_CACHE_URL_WRITE_TOKEN: writer ? "write-token" : undefined,
						QUEST_TASK_CACHE_URL_TOKEN: "read_token",
						QUEST_TASK_CACHE_FALLBACK_URL: undefined,
					},
				},
			);
		expect((await run(dir, true)).stdout).toContain("executed");
		const reader = await run(other, false);
		expect(reader.stderr).toContain("cached (hit) check");
		expect(reader.stdout).not.toContain("executed");
		expect(readFileSync(join(other, "junit.xml"), "utf8")).toBe(report);
	},
);

test.if(posix)("quest test replays a loopback pass through an HTTPS proxy mounted at /cache", async () => {
	const { base } = await start();
	const { dir } = remoteFixture("private");
	const writer = await runIn(
		dir,
		{ all: true, cache: true },
		{
			XDG_CACHE_HOME: tempDir(),
			QUEST_TASK_CACHE_URL: base,
			QUEST_TASK_CACHE_URL_WRITE_TOKEN: "write-token",
		},
	);
	expect(writer.code, writer.stderr).toBe(0);
	expect(writer.stdout).toContain("ran");

	// Terminate the external URL at the fetch boundary and forward real HTTP to the loopback listener.
	const external = "https://cache.example/cache";
	const requests: string[] = [];
	const proxy = (async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		requests.push(url);
		if (!url.startsWith(`${external}/`)) throw new Error(`unexpected proxy request: ${url}`);
		return fetch(base + url.slice(external.length), init);
	}) as typeof globalThis.fetch;
	const reader = await runIn(
		dir,
		{ all: true, cache: true, localCache: false },
		{
			XDG_CACHE_HOME: tempDir(),
			QUEST_TASK_CACHE_URL: external,
			QUEST_TASK_CACHE_URL_TOKEN: "read_token",
		},
		proxy,
	);
	expect(reader.code, reader.stderr).toBe(0);
	expect(reader.stderr).toContain("cached (hit) check");
	expect(requests).toEqual([
		`${external}/tasks/lookup`,
		expect.stringMatching(/^https:\/\/cache\.example\/cache\/tasks\/pass\/private\/[a-f0-9]{64}$/),
	]);
});

test.if(posix)(
	"only writers publish, and --read-token-file requires either token for private and public passes",
	async () => {
		const { base } = await start();
		expect((await post(base, "upload", upload)).status).toBe(401);
		expect((await post(base, "upload", upload, "read_token")).status).toBe(403);
		expect((await post(base, "lookup", lookup)).status).toBe(401);
		expect((await post(base, "lookup", lookup, "wrong")).status).toBe(401);
		expect(await hits(base, lookup, "write-token")).toEqual([null]);
		expect(await (await post(base, "upload", upload, "write-token")).json()).toEqual({ stored: true });
		const [hit] = await hits(base, lookup, "read_token");
		expect(hit?.seconds).toBe(result.seconds);
		expect(hit!.url).toMatch(/^\/tasks\/pass\/private\/[a-f0-9]{64}$/);
		const url = new URL(hit!.url, base).href;
		expect((await fetch(url)).status).toBe(401);
		expect((await fetch(url.replace("/private/", "/public/"), { headers: auth("read_token") })).status).toBe(404);
		for (const token of ["read_token", "write-token"])
			expect(await (await fetch(url, { headers: auth(token) })).json()).toEqual(result);
		const published = { ...lookup, visibility: "public" };
		expect(await hits(base, published, "read_token")).toEqual([null]);
		expect((await post(base, "upload", { ...upload, visibility: "public" }, "write-token")).status).toBe(200);
		const [publicHit] = await hits(base, published, "read_token");
		expect(publicHit!.url).toMatch(/^\/tasks\/pass\/public\/[a-f0-9]{64}$/);
		const publicUrl = new URL(publicHit!.url, base);
		for (const response of [await post(base, "lookup", published), await fetch(publicUrl)]) {
			expect(response.status).toBe(401);
			expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
		}
		expect(await hits(base, published, "write-token")).toEqual([publicHit]);
		for (const token of ["read_token", "write-token"]) {
			const response = await fetch(publicUrl, { headers: auth(token) });
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual(result);
		}
		for (const change of [{ repository: "owner/other" }, { os: "darwin" }, { arch: "aarch64" }])
			expect(await hits(base, { ...lookup, ...change }, "read_token")).toEqual([null]);
		const others = [
			{ ...unit, task: "other" },
			{ ...unit, crate: null },
		];
		expect(await hits(base, { ...lookup, units: [...others, unit] }, "write-token")).toEqual([null, null, hit]);
	},
);

test.if(posix)("cache serve enforces the wire limits and supports no listing", async () => {
	const { base } = await start();
	for (const units of [
		Array(TASK_LOOKUP_LIMIT + 1).fill(unit),
		[{ ...unit, task: "x".repeat(201) }],
		[{ ...unit, digest: "short" }],
	])
		expect((await post(base, "lookup", { ...lookup, units }, "read_token")).status).toBe(400);
	expect((await post(base, "upload", { ...upload, visibility: "other" }, "write-token")).status).toBe(400);
	expect((await post(base, "lookup", "x".repeat(TASK_LOOKUP_BODY_LIMIT), "read_token")).status).toBe(413);
	expect((await post(base, "upload", "x".repeat(TASK_UPLOAD_LIMIT), "write-token")).status).toBe(413);
	for (const path of [
		"/tasks/pass",
		"/tasks/pass/public/",
		"/tasks/pass/public/x",
		`/tasks/pass/public/${"0".repeat(65)}`,
	])
		expect((await fetch(base + path, { headers: auth("read_token") })).status).toBe(404);
});

test.if(posix)(
	"the byte limit counts overwrites once and evicts the least recently used pass across visibilities",
	async () => {
		const dir = tempDir();
		const args = [...tokens(), "--max-bytes", String(2 * Buffer.byteLength(JSON.stringify(result)))];
		const { base, stop } = await start(dir, args);
		const store = async (digit: string, visibility: string) => {
			const body = { ...upload, digest: digit.repeat(64), visibility };
			expect((await post(base, "upload", body, "write-token")).status).toBe(200);
		};
		await store("a", "private");
		const [first] = await hits(base, lookup, "read_token");
		await store("b", "public");
		await store("b", "public");
		expect((await fetch(new URL(first!.url, base), { headers: auth("read_token") })).status).toBe(200);
		await store("c", "public");
		// A valid pass too large to retain must neither fail the writer nor evict all smaller entries.
		const reports = [{ name: "junit.xml", base64: "YWJj".repeat(50) }];
		const large = { ...upload, digest: "d".repeat(64), result: { ...result, reports } };
		expect(await (await post(base, "upload", large, "write-token")).json()).toEqual({ stored: true });
		await stop("SIGINT");
		const restarted = await start(dir, args);
		expect((await hits(restarted.base, lookup, "read_token"))[0]?.seconds).toBe(result.seconds);
		const units = ["b", "c"].map((digit) => ({ ...unit, digest: digit.repeat(64) }));
		const [b, c] = await hits(restarted.base, { ...scope, visibility: "public", units }, "read_token");
		expect(b).toBeNull();
		expect(c?.seconds).toBe(result.seconds);
		expect(await hits(restarted.base, { ...lookup, units: [{ ...unit, digest: large.digest }] }, "read_token")).toEqual(
			[null],
		);
	},
);

test.if(posix)("SIGTERM drains an accepted upload and releases the store for restart", async () => {
	const dir = tempDir();
	const { base, stop } = await start(dir);
	const body = JSON.stringify(upload);
	const socket = connect(Number(new URL(base).port), "127.0.0.1");
	onTestEnd(async () => {
		socket.destroy();
	});
	socket.write(
		[
			"POST /tasks/upload HTTP/1.1",
			`Host: ${new URL(base).host}`,
			"Authorization: Bearer write-token",
			"Expect: 100-continue",
			"Connection: close",
			`Content-Length: ${body.length}`,
			"",
			"",
		].join("\r\n"),
	);
	expect(String((await once(socket, "data"))[0])).toContain("100 Continue");
	const stopping = stop();
	socket.write(body);
	let answer = "";
	for await (const chunk of socket) answer += chunk;
	await stopping;
	expect(answer).toContain("200 OK");
	const restarted = await start(dir);
	expect((await hits(restarted.base, lookup, "read_token"))[0]?.seconds).toBe(result.seconds);
	await restarted.stop();
	// A truncated file after a power loss must be a miss on the next start.
	writeFileSync(join(dir, readdirSync(dir)[0]!), "");
	expect(await hits((await start(dir)).base, lookup, "read_token")).toEqual([null]);
});
