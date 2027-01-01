// When a flush runs, waits, and leaves its request to another.

import { expect, mock, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { recordHold } from "../src/pr/hold-owners";
import { saveRole, saveRouting } from "../src/review/routing";
import { Interrupted } from "../src/sys/interrupt";
import { flush, Maintenance, schedule } from "../src/telemetry/flush";
import { flushRequest, queue } from "../src/telemetry/queue";
import * as staleness from "../src/telemetry/release";
import { HEARTBEAT_INTERVAL, sendPass } from "../src/telemetry/send";
import { TOKEN_MAX_TIMEOUT } from "../src/telemetry/sessions";
import { RECORDS_INTERVAL, startFlush } from "../src/telemetry/start-flush";
import { tempDir } from "./fixture";
import {
	checkout,
	flushing,
	home,
	pending,
	remembered,
	sender,
	session,
	stopped,
	transcript,
	URL_,
	unpriced,
} from "./send-fixture";

/** Maintain `roots` at `now` and return what it logged. */
async function maintain(env: NodeJS.ProcessEnv, roots: string[], now: number): Promise<string[]> {
	const lines: string[] = [];
	const maintenance = new Maintenance((line) => lines.push(line));
	maintenance.start(env, roots, now);
	await maintenance.finish();
	return lines;
}

test("repository maintenance runs once daily and keeps the shared checkout", async () => {
	const env = home();
	const root = tempDir();
	execFileSync("git", ["init", "-q", root]);
	execFileSync("git", ["-C", root, "config", "user.email", "test@example.com"]);
	execFileSync("git", ["-C", root, "config", "user.name", "Test"]);
	writeFileSync(join(root, "file"), "content");
	execFileSync("git", ["-C", root, "add", "file"]);
	execFileSync("git", ["-C", root, "commit", "-qm", "initial"]);
	const linked = join(tempDir(), "linked");
	execFileSync("git", ["-C", root, "worktree", "add", "-q", linked]);
	const at = Date.parse("2026-11-06T12:00:00Z");
	mkdirSync(join(env.XDG_STATE_HOME!, "quest", "records", "flush"), { recursive: true });
	writeFileSync(join(env.XDG_STATE_HOME!, "quest", "records", "flush", "maintenance.json"), "{");
	expect(await maintain(env, [join(root, "missing"), linked], at)).toEqual([`ran git maintenance for ${root}`]);
	expect(await maintain(env, [linked], at + 12 * 60 * 60_000)).toEqual([]);
	execFileSync("git", ["-C", root, "config", "maintenance.auto", "false"]);
	expect((await maintain(env, [linked], at + 24 * 60 * 60_000))[0]).toContain("automatic maintenance is disabled");
	expect(existsSync(linked)).toBe(true);
});

test("daily maintenance prunes routing state and deprecated cache-savings", async () => {
	const env = home();
	const now = Date.parse("2026-11-06T12:00:00Z");
	const old = join(env.XDG_STATE_HOME!, "quest", "routing");
	saveRole(env, "claude", "old", "planning", now);
	saveRouting(
		env,
		"claude",
		"old",
		{
			size: "M",
			picked: { harness: "claude", model: "claude-opus-5-5", effort: "medium" },
			arm: null,
			cohort: null,
			passed: [],
		},
		now,
	);
	const file = join(old, readdirSync(old).find((name) => name.endsWith(".json"))!);
	const aged = new Date(now - 91 * 24 * 60 * 60_000);
	// `saveRouting` and `saveRole` keep the write path scan-free. Age the routing file after both writes.
	mkdirSync(join(env.XDG_STATE_HOME!, "quest", "cache-savings"), { recursive: true });
	writeFileSync(join(env.XDG_STATE_HOME!, "quest", "cache-savings", "old.json"), "old");
	utimesSync(file, aged, aged);
	await maintain(env, [], now);
	expect(existsSync(file)).toBe(false);
	expect(existsSync(join(env.XDG_STATE_HOME!, "quest", "cache-savings"))).toBe(false);
});

test("repository maintenance inherits PATH when omitted and respects an explicit PATH", async () => {
	const env = home();
	const root = checkout();
	const at = Date.parse("2026-11-06T12:00:00Z");
	expect(await maintain(env, [root], at)).toEqual([`ran git maintenance for ${root}`]);
	const [refused, ...rest] = await maintain({ ...env, PATH: tempDir() }, [root], at + 24 * 60 * 60_000);
	expect(refused).toStartWith("cannot find the shared Git repository");
	expect(rest).toEqual([]);
});

test.skipIf(process.platform === "win32")(
	"a repack under way holds up neither the pass lock nor a later pass, and the flush outlives it",
	async () => {
		const bin = tempDir();
		const [started, finish] = [join(bin, "started"), join(bin, "finish")];
		execFileSync("mkfifo", [started, finish]);
		// Stands in for Git, whose maintenance runs until the test says so.
		writeFileSync(
			join(bin, "git"),
			`#!/bin/sh\ncase " $* " in *" maintenance run "*) echo >'${started}'; read -r _ <'${finish}'; exit 1;; esac\nPATH='${process.env.PATH}' exec git "$@"\n`,
			{ mode: 0o755 },
		);
		const env = { ...home(), PATH: `${bin}:${process.env.PATH}` };
		const root = checkout();
		queue(stopped(root), env);
		const sent = sender(env, 200, [session("s1", "quest/m0/a")]);
		const { once, locks, log, passes } = flushing(sent);
		let ended = false;
		const first = once().finally(() => {
			ended = true;
		});
		await readFile(started);
		// The pass itself completes meanwhile, releasing its lock.
		while (locks.size > 0) await new Promise((resolve) => setImmediate(resolve));
		const later = sent.clock.now + RECORDS_INTERVAL;
		sent.clock.now = later;
		queue(stopped(root), env);
		expect(await once()).toBe(true);
		expect(passes).toEqual([later]);
		expect(ended).toBe(false);
		await writeFile(finish, "\n");
		// A failed maintenance is logged and fails no flush.
		expect(await first).toBe(true);
		expect(log.at(-1)).toStartWith(`git maintenance run --auto failed in ${root}`);
	},
);

test("a failing group never keeps the flush alive: the next trigger after its backoff retries it", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	// Kixel Quest keeps failing until the third upload.
	const sent = sender(env, () => (sent.uploads.length < 3 ? 500 : 200), [session("s1", "quest/m0/a")]);
	sent.deps.interval = 40 * 60_000;
	const { run, log, passes, waits, locks } = flushing(sent);
	const start = sent.clock.now;
	expect(await run()).toBe(false);
	expect(log[0]).toContain("tried again by the first flush after 40 minutes");
	expect(log[1]).toBe(`sent a heartbeat naming 1 ended sessions to ${URL_}/ingest/heartbeats`);
	// One pass, then the lock is let go with the group still backing off.
	expect(passes).toEqual([start]);
	expect(waits).toEqual([]);
	expect(locks.size).toBe(0);
	expect(pending(env)).toHaveLength(1);
	// A stop a minute later waits out the interval; its group still backs off and sits that pass out.
	sent.clock.now += 60_000;
	queue(stopped(root), env);
	expect(await run()).toBe(true);
	expect(passes).toEqual([start, start + RECORDS_INTERVAL]);
	expect(sent.uploads).toHaveLength(1);
	expect(pending(env)).toHaveLength(2);
	// A trigger after the backoff sends both stops, failing once more and then recovering on the next trigger.
	sent.clock.now = start + 40 * 60_000;
	expect(await run()).toBe(false);
	sent.clock.now = start + 200 * 60_000;
	expect(await run()).toBe(true);
	expect(sent.uploads).toHaveLength(3);
	expect(pending(env)).toEqual([]);
	expect(waits).toEqual([RECORDS_INTERVAL - 60_000]);
});

test("holds a pass set aside are all said by the next stop, even when its records send cleanly", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const sent = sender(env, 200, [session("s1", "quest/m0/a")]);
	const { once, deps } = flushing(sent);
	// Kept while the server is down, for the flush to post.
	for (const key of ["LE_1", "LE_2"])
		await recordHold(
			{ repository: "acme/proj", repositoryId: 1001, number: 7, key },
			{ ...deps, fetch: (async () => new Response("down", { status: 503 })) as unknown as typeof fetch },
			{ session: { harness: "claude", session: `holder-${key}`, pid: null } },
		);
	const refusing = (async (input: string | URL | Request, init?: RequestInit) =>
		String(input).endsWith("/ingest/holds")
			? new Response("ahead of the server", { status: 400 })
			: deps.fetch(input, init)) as typeof fetch;
	expect(await once({ ...deps, fetch: refusing })).toBe(false);
	expect(sent.uploads).toHaveLength(1);
	const said = queue(stopped(root), env).notices.join("\n");
	expect(said).toContain("session holder-LE_1's hold");
	expect(said).toContain("session holder-LE_2's hold");
});

test("a flush run by hand after a failed pass retries without waiting out the interval, until one leaves nothing unsent", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	const sent = sender(env, () => (sent.uploads.length < 3 ? 500 : 200), [session("s1", "quest/m0/a")]);
	const { once, passes, log } = flushing(sent);
	const start = sent.clock.now;
	expect(await once()).toBe(false);
	// Run again at once, the group still backs off, which is said, and masks nothing.
	sent.clock.now += 1000;
	expect(await once()).toBe(true);
	expect(log.at(-1)).toBe(
		`uploads that failed earlier wait for the first flush after ${new Date(start + 60_000).toISOString()}`,
	);
	expect(sent.uploads).toHaveLength(1);
	sent.clock.now = start + 60_000;
	expect(await once()).toBe(false);
	expect(sent.uploads).toHaveLength(2);
	sent.clock.now = start + 180_000;
	expect(await once()).toBe(true);
	expect(sent.uploads).toHaveLength(3);
	expect(pending(env)).toEqual([]);
	expect(passes).toEqual([start, start + 1000, start + 60_000, start + 180_000]);
	// Only then does the interval hold again.
	sent.clock.now += 1000;
	expect(await once()).toBe(true);
	expect(log.at(-1)).toContain("the next pass is due at");
	expect(passes).toHaveLength(4);
});

test("a failed step without a backoff is retried by a flush run by hand, while the scheduler waits", async () => {
	const env = home();
	const sent = sender(env, 200, []);
	sent.beat.status = 500;
	const { once, run, passes, waits } = flushing(sent);
	const start = sent.clock.now;
	expect(await once()).toBe(false);
	sent.clock.now += 1000;
	expect(await once()).toBe(false);
	expect(sent.beats).toHaveLength(2);
	expect(await run()).toBe(false);
	expect(waits).toEqual([RECORDS_INTERVAL]);
	expect(passes).toEqual([start, start + 1000, start + 1000 + RECORDS_INTERVAL]);
});

test("a timed-out token-max scan keeps pending records and still sends its heartbeat", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const sent = sender(env, 200, [session("s1", "quest/m0/a")]);
	sent.deps.sessions = async () => {
		throw new Error("token-max sessions timed out after 0.1s");
	};
	const { once } = flushing(sent);
	expect(await once()).toBe(false);
	expect(sent.uploads).toEqual([]);
	expect(sent.beats).toHaveLength(1);
	expect(sent.beats[0]!.body.ended).toEqual([{ repository: "acme/proj", harness: "claude", session: "s1" }]);
	expect(pending(env)).toHaveLength(1);
});

test("an interrupted token-max scan leaves the pass request untouched for replay", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const sent = sender(env, 200, [session("s1", "quest/m0/a")]);
	sent.deps.sessions = async () => {
		throw new Interrupted("SIGTERM");
	};
	const { once, locks } = flushing(sent);
	await expect(once()).rejects.toBeInstanceOf(Interrupted);
	expect(pending(env)).toHaveLength(1);
	expect(sent.uploads).toEqual([]);
	expect(sent.beats).toEqual([]);
	expect(locks).toEqual(new Set());
	expect(existsSync(join(env.XDG_STATE_HOME!, "quest", "records", "flush", "passing"))).toBe(true);
	expect(existsSync(join(env.XDG_STATE_HOME!, "quest", "records", "failure"))).toBe(false);
	expect(existsSync(join(env.XDG_STATE_HOME!, "quest", "records", "flush", "failed"))).toBe(false);
});

test("a flush that finds another running leaves it the request, which it takes up an interval later", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	let second: Promise<boolean> | undefined;
	const sent = sender(env, 200, [session("s1", "quest/m0/a")], () => {
		if (sent.uploads.length !== 1) return;
		// Queued while the first pass uploads, then requested by a flush that finds the lock held.
		queue(stopped(root), env);
		second = other.run();
	});
	const first = flushing(sent);
	const other = { run: () => first.run({ ...first.deps }) };
	const start = sent.clock.now;
	expect(await first.run()).toBe(true);
	expect(await second).toBe(true);
	expect(first.log).toContain("another flush is running, which takes up this request");
	expect(first.passes).toEqual([start, start + RECORDS_INTERVAL]);
	expect(pending(env)).toEqual([]);
	expect(first.locks.size).toBe(0);
});

test("a request made as the running flush releases its lock is taken up, not stranded", async () => {
	const env = home();
	const root = checkout();
	const sent = sender(env, 200, [session("s1", "quest/m0/a")]);
	let releases = 0;
	const first = flushing(sent, () => {
		if (++releases > 1) return;
		// Requested after the runner's last check, by a flush that still finds the lock held.
		queue(stopped(root), env);
		void schedule({ ...first.deps, lock: async () => null }, () => {});
	});
	expect(await first.run()).toBe(true);
	expect(releases).toBe(2);
	expect(sent.uploads).toHaveLength(1);
	expect(pending(env)).toEqual([]);
});

test("a flush started within the interval of the last pass waits for it, and a clock set back waits for nothing", async () => {
	const env = home();
	const sent = sender(env, 200, []);
	const start = sent.clock.now;
	const { run, passes, waits, log } = flushing(sent);
	await run();
	sent.clock.now += 5 * 60_000;
	await run();
	expect(passes).toEqual([start, start + RECORDS_INTERVAL]);
	expect(waits).toEqual([RECORDS_INTERVAL - 5 * 60_000]);
	expect(log).toContain(`waiting until ${new Date(start + RECORDS_INTERVAL).toISOString()} for the next pass`);
	sent.clock.now = start - 60_000;
	await run();
	expect(passes.at(-1)).toBe(start - 60_000);
	expect(waits).toHaveLength(1);
});

test("a flush run by hand or a timer makes one pass however many requests arrive, and never waits", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	// A busy host: a session stops during every upload.
	const sent = sender(env, 200, [session("s1", "quest/m0/a")], () => queue(stopped(root), env));
	const { once, passes, waits, log, locks } = flushing(sent);
	const start = sent.clock.now;
	expect(await once()).toBe(true);
	expect(sent.uploads).toHaveLength(1);
	expect(existsSync(flushRequest(env))).toBe(true);
	// Within the interval it only says when the next pass is due, leaving the request.
	sent.clock.now += RECORDS_INTERVAL - 1;
	expect(await once()).toBe(true);
	expect(log.at(-1)).toBe(
		`the next pass is due at ${new Date(start + RECORDS_INTERVAL).toISOString()}, so this request waits for a later flush`,
	);
	expect(passes).toEqual([start]);
	expect(existsSync(flushRequest(env))).toBe(true);
	sent.clock.now += 1;
	expect(await once()).toBe(true);
	expect(passes).toEqual([start, start + RECORDS_INTERVAL]);
	expect(waits).toEqual([]);
	expect(locks.size).toBe(0);
});

test("a stop during a timer's pass gets its own scheduler, so the request outlives the timer", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	let scheduler: Promise<boolean> | undefined;
	const sent = sender(env, 200, [session("s1", "quest/m0/a")], () => {
		if (sent.uploads.length !== 1) return;
		queue(stopped(root), env);
		// The timer's pass ends well within the interval the scheduler waits out.
		scheduler = first.run({
			...first.deps,
			sleep: async (ms) => {
				await timer;
				await first.deps.sleep(ms);
			},
		});
	});
	const first = flushing(sent);
	const start = sent.clock.now;
	const timer = first.once();
	expect(await timer).toBe(true);
	expect(await scheduler).toBe(true);
	expect(first.log).not.toContain("another flush is running, which takes up this request");
	expect(first.passes).toEqual([start, start + RECORDS_INTERVAL]);
	expect(pending(env)).toEqual([]);
	expect(first.locks.size).toBe(0);
});

test("a pass killed midway leaves its request due at once, and a completed one keeps only what arrived during it", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const sent = sender(env, 200, [session("s1", "quest/m0/a")]);
	const { deps, once, run, passes } = flushing(sent);
	const start = sent.clock.now;
	let reached = () => {};
	const uploading = new Promise<void>((resolve) => {
		reached = resolve;
	});
	// A killed process runs nothing more: its pass never settles, and the kernel frees its lock.
	void flush(
		{
			...deps,
			lock: async () => async () => {},
			fetch: (async () => {
				reached();
				return new Promise<Response>(() => {});
			}) as unknown as typeof fetch,
		},
		() => {},
	);
	await uploading;
	expect(existsSync(flushRequest(env))).toBe(false);
	// The next scheduler repeats it without waiting out the interval, as one with no new request of its own would.
	sent.clock.now += 1000;
	expect(await run()).toBe(true);
	expect(passes).toEqual([start + 1000]);
	expect(sent.uploads).toHaveLength(1);
	expect(pending(env)).toEqual([]);
	expect(readdirSync(join(flushRequest(env), "..")).sort()).toEqual(["maintenance.json", "passed"]);

	// A pass that throws outside its steps keeps the request too.
	sent.clock.now += RECORDS_INTERVAL;
	const release = spyOn(staleness, "staleRelease").mockRejectedValue(new Error("disk full"));
	try {
		await expect(once()).rejects.toThrow("disk full");
	} finally {
		release.mockRestore();
	}
	expect(passes).toEqual([start + 1000]);
	expect(await once()).toBe(true);
	expect(passes).toEqual([start + 1000, start + 1000 + RECORDS_INTERVAL]);
});

test("a flush run by hand or a timer never waits for a running pass", async () => {
	const env = home();
	const sent = sender(env, 200, []);
	const { once, waits, log, locks, passes } = flushing(sent);
	locks.add(join(flushRequest(env), "..", "lock"));
	expect(await once()).toBe(true);
	expect(log).toEqual([
		"another flush is sending, so this one leaves its request for a later flush",
		"sent a heartbeat naming 0 ended sessions to https://kixel.example/ingest/heartbeats",
	]);
	expect([waits, passes]).toEqual([[], []]);
	expect(existsSync(flushRequest(env))).toBe(true);
});

test.each([500, 401])("a held pass lock still attempts its due heartbeat, including HTTP %s", async (status) => {
	const env = home();
	const sent = sender(env, 200, []);
	const { once, locks, log } = flushing(sent);
	locks.add(join(flushRequest(env), "..", "lock"));
	sent.clock.now += HEARTBEAT_INTERVAL + 1;
	sent.beat.status = status;
	expect(await once()).toBe(false);
	expect(log.at(-1)).toContain(status === 401 ? "refused this host's token (401)" : "answered 500");
});

test("an interval-deferred flush sends a due heartbeat, and a held heartbeat lock skips it", async () => {
	const env = home();
	const root = checkout();
	const sent = sender(env, 200, []);
	const { once } = flushing(sent);
	expect(await once()).toBe(true);
	sent.clock.now += HEARTBEAT_INTERVAL + 1;
	writeFileSync(
		join(env.XDG_STATE_HOME!, "quest", "records", "flush", "passed"),
		String(sent.clock.now - RECORDS_INTERVAL + 1_000),
	);
	queue(stopped(root), env);
	expect(await once()).toBe(true);
	expect(sent.beats).toHaveLength(2);

	const held = sender(home(), 200, []);
	const locks = flushing(held);
	locks.locks.add(join(flushRequest(held.deps.env), "..", "heartbeat.lock"));
	expect(await locks.once()).toBe(true);
	expect(held.beats).toEqual([]);
});

// Intercepts one spawn, without starting a process to wait for. Bun applies a module mock to the modules that already
// imported `node:child_process`, which a spy on its exports does not reach.
const spawning: { instead?: (...args: unknown[]) => EventEmitter } = {};
const realChildProcess = { ...childProcess };
mock.module("node:child_process", () => ({
	...realChildProcess,
	default: realChildProcess,
	spawn: (...args: Parameters<typeof realChildProcess.spawn>) =>
		spawning.instead ? spawning.instead(...args) : realChildProcess.spawn(...args),
}));

test("the flush Quest starts in the background is the scheduler", () => {
	const spawned: unknown[][] = [];
	let detached = false;
	const child = Object.assign(new EventEmitter(), {
		unref: () => {
			detached = true;
		},
	});
	spawning.instead = (...args) => {
		spawned.push(args);
		return child;
	};
	const env = home();
	try {
		startFlush(env, ["/opt/quest.js", "/opt/bun"]);
	} finally {
		spawning.instead = undefined;
	}
	expect(spawned).toEqual([
		[
			"/opt/bun",
			["--no-env-file", "/opt/quest.js", "records", "flush", "--schedule"],
			{ cwd: homedir(), env, detached: true, stdio: "ignore", windowsHide: true },
		],
	]);
	expect(detached).toBe(true);
	// One that cannot start leaves its request for the next trigger rather than failing the hook.
	expect(() => child.emit("error", new Error("ENOENT"))).not.toThrow();
});

test("a flush that fails outside its steps leaves the failure for the next stop hook", async () => {
	const env = home();
	const { deps, run } = flushing(sender(env, 200, []));
	deps.lock = async () => {
		throw new Error("flock is not installed");
	};
	await expect(run()).rejects.toThrow("flock is not installed");
	expect(readFileSync(join(env.XDG_STATE_HOME!, "quest", "records", "failure"), "utf8")).toBe(
		"a records flush failed, so queued records wait: flock is not installed\n",
	);
});

test("a scheduler rechecks the request after losing the pass lock to a flush run by hand", async () => {
	const sent = sender(home(), 200, []);
	const { deps, run, log } = flushing(sent);
	let raced = false;
	await run({
		...deps,
		lock: async (path) => {
			if (!raced && path === join(flushRequest(deps.env), "..", "lock")) {
				raced = true;
				await flush(deps, () => {});
				// What only a second pass would send again.
				sent.beats.length = 0;
				sent.clock.now += HEARTBEAT_INTERVAL;
			}
			return deps.lock(path);
		},
	});
	expect(raced).toBe(true);
	expect(sent.beats).toEqual([]);
	expect(log).toEqual([]);
});

test("a slow fresh scan holds the pass lock and requests a later reprice on an idle host", async () => {
	const env = home();
	const root = checkout();
	const old = session("old", "main", { files: [transcript()] });
	queue({ ...stopped(root), session: "old" }, env);
	await sendPass(sender(env, 200, [unpriced(old)]).deps);
	queue(stopped(root), env);
	const sent = sender(env, 200, [old, session("s1", "main")]);
	sent.deps.pricingKey = async () => "upgraded";
	const { once, locks, log, passes, deps } = flushing(sent);
	const start = sent.clock.now;
	deps.sessions = async (prices, since, only, options) => {
		const rows = await sent.deps.sessions(prices, since, only);
		if (only?.roots.includes("s1")) {
			expect(options?.timeout).toBe(TOKEN_MAX_TIMEOUT);
			expect(await once()).toBe(true);
			expect(log).toContain("another flush is sending, so this one leaves its request for a later flush");
			expect(sent.selections).toEqual([["s1"]]);
			// Consume the competing request to prove the unfinished reprice requests a pass itself.
			rmSync(flushRequest(env));
			sent.clock.now += TOKEN_MAX_TIMEOUT;
		}
		return rows;
	};
	expect(await once()).toBe(true);
	expect(existsSync(flushRequest(env))).toBe(true);
	expect(locks.size).toBe(0);
	expect(remembered(env)).toEqual(["old"]);
	expect(sent.selections).toEqual([["s1"]]);
	expect(pending(env)).toEqual([]);
	sent.clock.now = start + RECORDS_INTERVAL;
	expect(await once()).toBe(true);
	expect(passes).toEqual([start, start + RECORDS_INTERVAL]);
	expect(sent.selections).toEqual([["s1"], ["old"]]);
	expect(remembered(env)).toEqual([]);
	expect(existsSync(flushRequest(env))).toBe(false);
	expect(locks.size).toBe(0);
});
