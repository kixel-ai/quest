import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { Interrupted, processes } from "../src/sys/interrupt";
import { CANCEL_GRACE } from "../src/sys/supervise";
import { implementer } from "../src/telemetry/models-record";
import { fold, parseSessions, pricingKey, runTokenMax } from "../src/telemetry/sessions";
import { pipeReceipt, tempDir } from "./fixture";

const THREAD = "01a1b8e8-8fca-7793-99d1-062f41f8a7b0";
const CLAUDE = "0d8d9084-40a0-48e2-921b-8ba0d67baa2f";
const OTHER = "961c731d-399c-46c5-81ef-069105f87cc4";

// Checkouts since deleted: directories the test created and removed, so no host path of the same name is read.
const removed = () => {
	const path = tempDir();
	rmSync(path, { recursive: true });
	return path;
};
const WORK = removed();

/** A session as `token-max sessions` prints it, on one model and effort. */
const exported = (session: string, model: string, effort: string, cost: number, extra: object = {}) => ({
	host: null,
	harness: model.startsWith("gpt") ? "codex" : "claude",
	session,
	parent: null,
	review: false,
	cwd: WORK,
	repositories: ["https://github.com/acme/proj.git"],
	repositoriesSource: "checkout",
	branches: [{ name: "quest/m0/a", first: "2026-11-06T10:05:00Z", last: "2026-11-06T10:06:00Z" }],
	start: "2026-11-06T10:05:00Z",
	end: "2026-11-06T10:06:00Z",
	models: [
		{
			model,
			effort,
			requests: 3,
			inputTokens: 10,
			cacheWriteTokens: 20,
			cacheReadTokens: 30,
			outputTokens: 40,
			costUsd: cost,
			complete: true,
		},
	],
	costUsd: cost,
	complete: true,
	skippedLines: 0,
	deferredBytes: 0,
	files: [],
	...extra,
});

const parse = (...rows: object[]) => parseSessions(`${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);

/** Keeps timers of these delays from firing on their own, so the test fires them after readiness. */
function holdTimers(...delays: number[]) {
	const held = new Map<number, { handle: ReturnType<typeof setTimeout>; fire: () => void }>();
	const arm = globalThis.setTimeout;
	const disarm = globalThis.clearTimeout;
	const hold = (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		if (delay === undefined || !delays.includes(delay)) return arm(callback, delay, ...args);
		const handle = arm(() => {}, 0);
		held.set(delay, { handle, fire: () => callback(...args) });
		return handle;
	};
	const clear = (handle?: ReturnType<typeof setTimeout>) => {
		for (const [delay, entry] of held) if (entry.handle === handle) held.delete(delay);
		return disarm(handle);
	};
	stubGlobal("setTimeout", hold);
	stubGlobal("clearTimeout", clear);
	return {
		armed: (delay: number) => held.has(delay),
		fire: (delay: number) => {
			const entry = held.get(delay);
			if (entry === undefined) throw new Error(`no timer of ${delay} ms is armed`);
			held.delete(delay);
			entry.fire();
		},
	};
}

/** Creates the FIFO reader before starting `start`, and aborts the read if `start` settles before writing. */
function startWithReceipt<T>(ready: string, start: () => Promise<T>) {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const done = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	const started = pipeReceipt(ready, done);
	const work = start();
	work.then(resolve, reject);
	return { started, work };
}

const TIMEOUT = 30_000;

describe.skipIf(process.platform === "win32")("runTokenMax", () => {
	afterEach(() => {
		unstubAllEnvs();
		unstubAllGlobals();
	});

	// A fake token-max that records its arguments, or fails as v0.1.2 does on --session.
	const fake = (script: string) => {
		const bin = tempDir();
		writeFileSync(join(bin, "token-max"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
		stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
		return () => readFileSync(join(bin, "args"), "utf8").trim().split("\n");
	};
	const since = new Date("2026-12-01T00:00:00.000Z");
	const prices = { path: "/cache/prices.json", digest: "c1" };

	test("names one session's harness, repeats those of session roots, and leaves a window unfiltered", async () => {
		const args = fake(`printf '%s\\n' "$@" > "$(dirname "$0")/args"`);
		const window = ["sessions", "--prices-file", prices.path, "--since", since.toISOString()];
		expect(await runTokenMax(prices, since, { harness: "agy", session: "s1" })).toEqual([]);
		expect(args()).toEqual([...window, "--harness", "antigravity", "--session", "s1"]);
		// v0.1.2 keeps only the last of repeated --harness flags, so a window names none.
		expect(await runTokenMax(prices, since)).toEqual([]);
		expect(args()).toEqual(window);
		await runTokenMax(prices, since, { roots: ["s1", "s2"] });
		expect(args()).toEqual([
			...window,
			...["claude", "codex", "antigravity"].flatMap((harness) => ["--harness", harness]),
			...["--session", "s1", "--session", "s2", "--descendants"],
		]);
	});

	test("keys pricing by token-max's version and the fetched catalog, and by neither without token-max", async () => {
		fake("echo 0.9.0");
		expect(await pricingKey(prices)).toBe("0.9.0 c1");
		expect(await pricingKey({ ...prices, digest: "c2" })).toBe("0.9.0 c2");
		stubEnv("PATH", tempDir());
		expect(await pricingKey(prices)).toBeNull();
	});

	test("fails loudly with an upgrade hint when token-max rejects --session", async () => {
		fake(`echo '{"error":"unknown option --session"}' >&2; exit 2`);
		await expect(runTokenMax(prices, since, { harness: "claude", session: "s1" })).rejects.toThrow(
			`token-max sessions exited 2: {"error":"unknown option --session"}; if it rejects --session, install token-max 0.2.0 or newer with \`cargo install --locked token-max\``,
		);
	});

	test("times out and reaps token-max's descendants", async () => {
		const bin = tempDir();
		const ready = join(tempDir(), "ready");
		writeFileSync(
			join(bin, "token-max"),
			`#!/bin/sh
trap '' TERM
sh -c 'trap "" TERM; printf "%s %s\\n" "$1" "$$" > "$2"; while :; do sleep 1; done' _ "$$" "${ready}" &
while :; do sleep 1; done
`,
			{ mode: 0o755 },
		);
		stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
		const timers = holdTimers(TIMEOUT, CANCEL_GRACE);
		const { started, work: timedOut } = startWithReceipt(ready, () =>
			runTokenMax(prices, since, undefined, { timeout: TIMEOUT }),
		);
		const [parent, child] = (await started).trim().split(/\s+/).map(Number);
		expect(Number.isInteger(parent) && parent! > 0).toBe(true);
		expect(Number.isInteger(child) && child! > 0 && child !== parent).toBe(true);
		expect(timers.armed(CANCEL_GRACE)).toBe(false);
		timers.fire(TIMEOUT);
		timers.fire(CANCEL_GRACE);
		await expect(timedOut).rejects.toThrow("token-max sessions timed out after 30s");
		for (const pid of [parent, child]) {
			// A killed orphan stays a zombie, which signal 0 still finds, until init collects it.
			expect(processes().some((each) => each.pid === pid)).toBe(false);
		}
		const versionReady = join(tempDir(), "version-ready");
		writeFileSync(
			join(bin, "token-max"),
			`#!/bin/sh\ntrap '' TERM\nprintf '%s\\n' "$$" > "${versionReady}"\nwhile :; do sleep 1; done\n`,
			{ mode: 0o755 },
		);
		const { started: versionStarted, work: versionTimedOut } = startWithReceipt(versionReady, () =>
			pricingKey(prices, { timeout: TIMEOUT }),
		);
		const versionPid = Number((await versionStarted).trim());
		expect(Number.isInteger(versionPid) && versionPid > 0).toBe(true);
		expect(timers.armed(CANCEL_GRACE)).toBe(false);
		timers.fire(TIMEOUT);
		timers.fire(CANCEL_GRACE);
		await expect(versionTimedOut).rejects.toThrow("token-max --version timed out after 30s");
		expect(processes().some((each) => each.pid === versionPid)).toBe(false);
	});

	test("forwards SIGTERM and reaps a cancelled token-max", async () => {
		const bin = tempDir();
		const ready = join(tempDir(), "ready");
		writeFileSync(
			join(bin, "token-max"),
			`#!/bin/sh\ntrap '' TERM\nprintf '%s\\n' "$$" > "${ready}"\nwhile :; do sleep 1; done\n`,
			{ mode: 0o755 },
		);
		stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
		const { started, work: running } = startWithReceipt(ready, () =>
			runTokenMax(prices, since, undefined, { timeout: TIMEOUT }),
		);
		const pid = Number((await started).trim());
		expect(Number.isInteger(pid) && pid > 0).toBe(true);
		process.kill(process.pid, "SIGTERM");
		await expect(running).rejects.toBeInstanceOf(Interrupted);
		expect(processes().some((each) => each.pid === pid)).toBe(false);
	});
});

describe("parseSessions", () => {
	test("reads each session's host, ID, repositories, branches, and spend per model and effort", () => {
		const [session] = parse(
			exported(THREAD, "gpt-6.2-sol", "high", 0.5, {
				host: "box",
				repositories: ["https://github.com/Acme/Proj.git", "https://gitlab.com/acme/proj.git"],
			}),
		);
		expect(session).toEqual({
			host: "box",
			harness: "codex",
			id: THREAD,
			parent: null,
			review: false,
			cwd: WORK,
			recorded: false,
			repositories: ["acme/proj"],
			branches: [
				{
					name: "quest/m0/a",
					first: Date.parse("2026-11-06T10:05:00Z"),
					last: Date.parse("2026-11-06T10:06:00Z"),
				},
			],
			start: Date.parse("2026-11-06T10:05:00Z"),
			end: Date.parse("2026-11-06T10:06:00Z"),
			models: [
				{
					model: "gpt-6.2-sol",
					effort: "high",
					input: 10,
					cacheWrite: 20,
					cacheRead: 30,
					output: 40,
					cost: 0.5,
					complete: true,
				},
			],
			cost: 0.5,
			complete: true,
			skippedLines: 0,
			deferredBytes: 0,
			files: [],
		});
		// A session token-max could not resolve a repository, model, or ID for keeps the gap as null.
		const [unknown] = parse({
			...exported(THREAD, "gpt-6.2-sol", "high", 1, { repositories: null, session: null }),
			models: [{ ...exported(THREAD, "x", "y", 1).models[0], model: null, effort: null }],
		});
		expect([unknown!.id, unknown!.repositories, unknown!.models[0]!.model]).toEqual([null, null, null]);
	});

	test("names token-max's Antigravity sessions agy, as quest's routing does, and leaves out harnesses quest does not count", () => {
		const rows = parse(
			exported(THREAD, "gpt-6.2-sol", "high", 1),
			{
				...exported("c1", "gemini-4-neon", "high", 1, { repositories: null, branches: [] }),
				harness: "antigravity",
			},
			{ ...exported(THREAD, "x", "high", 1), harness: "opencode" },
		);
		expect(rows.map((row) => [row.harness, row.id])).toEqual([
			["codex", THREAD],
			["agy", "c1"],
		]);
		expect(() => parse({ ...exported(THREAD, "x", "high", 1), harness: null })).toThrow(/a harness/);
	});

	test("reads each model's unpriced codes and the catalog revision, which older exporters omit", () => {
		const revision = "0123456789abcdef";
		const model = exported(THREAD, "x", "high", 1).models[0]!;
		const gaps = (unpricedCodes: unknown, catalogRevision: unknown = revision) =>
			parse({
				...exported(THREAD, "x", "high", 1, { catalogRevision, complete: false }),
				models: [
					{ ...model, complete: false, unpricedCodes },
					{ ...model, model: "y" },
				],
			});
		const [session] = gaps(["unknown_cache_lifetime", "missing_server_tool_coverage"]);
		expect(session!.catalogRevision).toBe(revision);
		expect(session!.models.map((m) => m.unpricedCodes)).toEqual([
			["unknown_cache_lifetime", "missing_server_tool_coverage"],
			undefined,
		]);
		// A token-max older than the fields omits both.
		const [older] = parse(exported(THREAD, "x", "high", 1));
		expect(older).not.toHaveProperty("catalogRevision");
		expect(older!.models[0]).not.toHaveProperty("unpricedCodes");
		// Anything a record upload would refuse fails here, before it holds back a whole upload.
		for (const bad of ["missing_usage", [false], ["Bad code"], ["missing_usage", "missing_usage"], null])
			expect(() => gaps(bad)).toThrow(/unpriced code/);
		for (const bad of ["unknown", "0123456789ABCDEF", null, 7])
			expect(() => gaps(["missing_usage"], bad)).toThrow(/catalog revision/);
	});

	test("fails on a session missing a field, and on a line that is not JSON", () => {
		const { skippedLines: _, ...missing } = exported(THREAD, "gpt-6.2-sol", "high", 1);
		expect(() => parse(missing)).toThrow(/skipped line count/);
		const { deferredBytes: __, ...older } = exported(THREAD, "gpt-6.2-sol", "high", 1);
		expect(() => parse(older)).toThrow(/deferred byte count/);
		expect(() => parse(exported(THREAD, "gpt-6.2-sol", "high", 1, { start: "soon" }))).toThrow(/a start/);
		expect(() => parseSessions('{"host"\n')).toThrow();
	});
});

describe("fold", () => {
	test("keeps each session's costliest copy across hosts, and leaves alone sessions without an ID", () => {
		const [here, there, alone, anonymous, again] = parse(
			exported(CLAUDE, "claude-opus-5-5", "high", 2),
			exported(CLAUDE, "claude-opus-5-5", "high", 5, { host: "box" }),
			exported(OTHER, "claude-opus-5-5", "high", 1, { host: "box" }),
			exported(THREAD, "gpt-6.2-sol", "high", 1, { session: null }),
			exported(THREAD, "gpt-6.2-sol", "high", 1, { session: null, host: "box" }),
		);
		const { kept, dropped } = fold([here!, there!, alone!, anonymous!, again!]);
		expect(kept).toEqual([there, alone, anonymous, again]);
		expect(dropped).toEqual([here]);
	});
});

describe("PR records", () => {
	test("an Implementer line's own size follows its effort", () => {
		expect(implementer("Implementer: Claude Code, claude-opus-5-5, low effort (iterate, XS)")).toEqual({
			harness: "Claude Code",
			model: "claude-opus-5-5",
			effort: "low",
			size: "XS",
			arm: null,
			cohort: null,
			advisor: null,
		});
		expect(implementer("Implementer: Codex, gpt-6.2-sol, unknown effort")).toEqual({
			harness: "Codex",
			model: "gpt-6.2-sol",
			effort: "unknown",
			size: null,
			arm: null,
			cohort: null,
			advisor: null,
		});
		expect(implementer("Implementer: someone")).toBeNull();
	});
});
