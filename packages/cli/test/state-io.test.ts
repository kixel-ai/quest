import { expect, test, vi } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { readStarted, saveStarted } from "../src/review/routing";
import { acquire, lockedSync, saveText, unlock, waiting } from "../src/sys/state-io";
import * as supervision from "../src/sys/supervise";
import { onTestEnd, tempDir } from "./fixture";

/** A lock whose owner file holds `text`, written `age` milliseconds ago. */
function held(text: string, age = 0): string {
	const lock = join(tempDir(), "lock");
	mkdirSync(lock);
	const file = join(lock, "owner.json");
	writeFileSync(file, text);
	const at = new Date(Date.now() - age);
	utimesSync(file, at, at);
	return lock;
}

/** Makes each look at the clock find a second gone, so waits run out without waiting. */
function hurried() {
	let now = 0;
	const clock = vi.spyOn(performance, "now").mockImplementation(() => (now += 1_000));
	onTestEnd(async () => void clock.mockRestore());
}

test.each([
	"",
	"{",
	"null",
	"{}",
	`{"host":"${hostname()}"}`,
	`{"host":"${hostname()}","pid":0}`,
	`{"host":"${hostname()}","pid":-1}`,
	`{"host":"","pid":7}`,
])("a lock whose owner reads %p is reclaimed", (text) => {
	const lock = held(text, 60_000);
	const token = acquire(lock, "the state");
	expect(readdirSync(lock)).toEqual([`${token}.json`]);
	unlock(lock, token);
	expect(existsSync(lock)).toBe(false);
});

test("a corrupt owner keeps the lock only while its writer could still be finishing", () => {
	// Dated ahead, so it stays recent however slowly the test runs.
	const lock = held("", -1_000);
	expect(() => acquire(lock, "the state")).toThrow("the state is locked by an unreadable owner");
	const old = new Date(Date.now() - 60_000);
	utimesSync(join(lock, "owner.json"), old, old);
	unlock(lock, acquire(lock, "the state"));
});

test.if(process.platform === "linux")("a sandbox that hides process creation still permits safe locking", () => {
	const lock = join(tempDir(), "lock");
	const owner = vi.spyOn(supervision, "currentOwner").mockReturnValue({ host: hostname(), pid: process.pid });
	const creation = vi.spyOn(supervision, "processCreation").mockReturnValue(undefined);
	try {
		const token = acquire(lock, "test");
		const old = new Date(0);
		utimesSync(join(lock, `${token}.json`), old, old);
		expect(() => acquire(lock, "test")).toThrow("locked by process");
		unlock(lock, token);
	} finally {
		owner.mockRestore();
		creation.mockRestore();
	}
});

test("a stale heartbeat after sleep never revokes a live process's lock", () => {
	const created = supervision.processCreation(process.pid);
	expect(created).toBeTruthy();
	const lock = held(JSON.stringify({ host: hostname(), pid: process.pid, created }), 120_000);
	expect(() => acquire(lock, "test")).toThrow("locked by process");
	expect(readdirSync(lock)).toEqual(["owner.json"]);
});

test("a reused PID cannot hold an unrefreshed lock or release its replacement", () => {
	const lock = held(JSON.stringify({ host: hostname(), pid: process.pid, created: "previous" }), 120_000);
	const token = acquire(lock, "test");
	unlock(lock, "owner");
	expect(readdirSync(lock)).toEqual([`${token}.json`]);
	unlock(lock, token);
	expect(() => unlock(lock, token)).not.toThrow();
});

test("another host's lock still fails at once", () => {
	const lock = held(JSON.stringify({ host: "elsewhere.invalid", pid: 7 }), 60_000);
	expect(() => acquire(lock, "the state")).toThrow("process 7 on another host (elsewhere.invalid)");
});

test("waiting on a stuck holder says so once, then fails naming its process and lock", async () => {
	const lock = join(tempDir(), "lock");
	const token = acquire(lock, "the state");
	hurried();
	const notice = vi.fn();
	const holder = `the state is locked by process ${process.pid}: ${lock}`;
	const options = { timeoutMs: 5_000, notice };
	await expect(waiting(() => acquire(lock, "the state"), options)).rejects.toThrow(`${holder}; gave up after 5s`);
	expect(notice.mock.calls).toEqual([[`waiting: ${holder}`]]);
	expect(() => lockedSync(lock, "the state", () => {}, options)).toThrow(`${holder}; gave up after 5s`);
	expect(notice).toHaveBeenCalledTimes(2);
	unlock(lock, token);
	expect(lockedSync(lock, "the state", () => 3, options)).toBe(3);
	expect(existsSync(lock)).toBe(false);
});

test("a cancelled wait names the lock it waited on", async () => {
	const lock = join(tempDir(), "lock");
	const token = acquire(lock, "the state");
	const cancel = new AbortController();
	const wait = waiting(() => acquire(lock, "the state"), { signal: cancel.signal });
	cancel.abort("SIGTERM");
	await expect(wait).rejects.toMatchObject({ message: expect.stringContaining(lock), cause: "SIGTERM" });
	unlock(lock, token);
});

test("a failed write leaves no temporary file, and the old text", () => {
	const dir = tempDir();
	// A non-empty directory cannot be replaced by a file.
	mkdirSync(join(dir, "state", "inside"), { recursive: true });
	expect(() => saveText(join(dir, "state"), "new")).toThrow();
	expect(readdirSync(dir)).toEqual(["state"]);
	saveText(join(dir, "file"), "old");
	saveText(join(dir, "file"), "new");
	expect(readFileSync(join(dir, "file"), "utf8")).toBe("new");
	expect(readdirSync(dir).sort()).toEqual(["file", "state"]);
});

test("concurrent processes each keep the branches they reached", async () => {
	const env = { XDG_STATE_HOME: tempDir() };
	const start = { origin: "acme/proj", repositories: ["acme/proj"], branch: "main" };
	saveStarted(env, "codex", "x1", { ...start, transcript: "x" });
	const module = fileURLToPath(new URL("../src/review/routing.ts", import.meta.url));
	const script = `
		const { reachBranch } = await import(${JSON.stringify(module)});
		process.stdout.write("ready");
		for await (const _ of process.stdin) break;
		for (let i = 0; i < 10; i++) reachBranch(process.env, "codex", "x1", process.env.WRITER + "-" + i);
		process.exit(0);`;
	const writers = ["a", "b", "c", "d"].map((WRITER) =>
		spawn(process.execPath, ["-e", script], {
			env: { ...process.env, ...env, WRITER },
			stdio: ["pipe", "pipe", "inherit"],
		}),
	);
	await Promise.all(writers.map((writer) => once(writer.stdout, "data")));
	const exits = writers.map((writer) => once(writer, "exit"));
	for (const writer of writers) writer.stdin.write("go\n");
	expect((await Promise.all(exits)).map(([code]) => code)).toEqual([0, 0, 0, 0]);
	const names = readStarted(env, "codex", "x1")!.branches!.map(({ name }) => name);
	expect(names.sort()).toEqual(["a", "b", "c", "d"].flatMap((w) => Array.from({ length: 10 }, (_, i) => `${w}-${i}`)));
	expect(readdirSync(join(env.XDG_STATE_HOME, "quest", "started")).filter((name) => /new|tmp|lock/.test(name))).toEqual(
		[],
	);
}, 60_000);
