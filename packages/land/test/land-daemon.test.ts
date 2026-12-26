// The land daemon's durable state, and how it stops.
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { contains } from "@kixel-ai/quest-cli/pr/land";
import { treeCheck } from "@kixel-ai/quest-cli/pr/landed";
import { unreachable } from "@kixel-ai/quest-cli/sys/git";
import { alive, spawnPiped } from "@kixel-ai/quest-cli/sys/program";
import { tempDir } from "@kixel-ai/quest-cli/test/fixture";
import { repository } from "@kixel-ai/quest-cli/test/quest-repository";
import { commit, git } from "@kixel-ai/quest-core/test/git-history";
import { stubEnv } from "@kixel-ai/quest-test-support/stubs";
import { Alerts, QUEUE_GRACE } from "../src/land-alerts";
import { daemonLoop, recoverState, save, transient } from "../src/land-daemon";
import { regenerate } from "../src/land-generated";
import { tryGit } from "../src/land-git";
import { pushForbidden } from "../src/land-head";
import { regeneratedFrom } from "../src/land-regenerate";
import { drain } from "../src/land-watch";

const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
const bunfig = fileURLToPath(new URL("../../../bunfig.toml", import.meta.url));

const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

describe("saved state", () => {
	test("keeps the value it replaces as a backup and leaves no draft, even when a save fails", () => {
		const state = tempDir();
		const path = join(state, "queue.json");
		save(path, { at: 1 }, true);
		expect(readdirSync(state)).toEqual(["queue.json"]);
		save(path, { at: 2 }, true);
		save(path, { at: 3 }, true);
		expect([read(path), read(`${path}.prev`)]).toEqual([{ at: 3 }, { at: 2 }]);
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(() => save(path, cyclic, true)).toThrow();
		expect([read(path), readdirSync(state).sort()]).toEqual([{ at: 3 }, ["queue.json", "queue.json.prev"]]);
	});

	test("restores unreadable durable state and starts unreadable caches afresh", () => {
		const state = tempDir();
		const path = (name: string) => join(state, name);
		save(path("queue.json"), { suspects: [1] }, true);
		save(path("queue.json"), { suspects: [2] }, true);
		save(path("dependabot.json"), { 7: ["a"] }, true);
		save(path("dependabot.json"), { 7: ["b"] }, true);
		// What a power loss leaves of an unflushed file: nothing, zeros, or its start.
		writeFileSync(path("queue.json"), "");
		writeFileSync(path("watch.json"), "\0\0\0");
		writeFileSync(path("red.json"), '{"handled":');
		writeFileSync(path("queue-checks.json"), "null");
		writeFileSync(path("dependabot.json"), "{");
		save(path("runner-health.json"), { seen: {} });
		const warnings: string[] = [];
		recoverState(state, (line) => warnings.push(line));
		expect(read(path("queue.json"))).toEqual({ suspects: [1] });
		expect(read(path("dependabot.json"))).toEqual({ 7: ["a"] });
		expect(read(path("runner-health.json"))).toEqual({ seen: {} });
		for (const name of ["watch.json", "red.json", "queue-checks.json"]) {
			expect(existsSync(path(name))).toBe(false);
			expect(existsSync(path(`${name}.corrupt`))).toBe(true);
		}
		expect(warnings).toHaveLength(5);
		recoverState(state, (line) => warnings.push(line));
		expect(warnings).toHaveLength(5);
	});

	test("refuses to start on a queue whose backup is unreadable too", () => {
		const state = tempDir();
		for (const name of ["queue.json", "queue.json.prev"]) writeFileSync(join(state, name), "{");
		expect(() => recoverState(state, () => {})).toThrow("both unreadable");
		expect(readdirSync(state).sort()).toEqual(["queue.json", "queue.json.prev"]);
	});
});

test("tells a push GitHub forbids from one that may pass later", () => {
	const kinds = (stderr: string) => {
		const result = { status: 1, stdout: "", stderr };
		return [pushForbidden(result), unreachable(result)];
	};
	const rejected = (why: string) => ` ! [remote rejected] abc -> topic (${why})`;
	for (const stderr of [
		rejected("push declined due to repository rule violations"),
		rejected("protected branch hook declined"),
		rejected("refusing to allow a GitHub App to create or update workflow `.github/workflows/a.yml`"),
		"remote: Permission to o/r.git denied to app[bot].\nfatal: unable to access: The requested URL returned error: 403",
	])
		expect(kinds(stderr)).toEqual([true, false]);
	for (const stderr of [
		rejected("Internal Server Error"),
		"fatal: unable to access: The requested URL returned error: 502",
	])
		expect(kinds(stderr)).toEqual([false, true]);
	for (const stderr of [rejected("cannot lock ref"), " ! [rejected] abc -> topic (stale info)"])
		expect(kinds(stderr)).toEqual([false, false]);
});

describe("a stop", () => {
	test("that kills git with the daemon's group is never read as git's answer", () => {
		const root = repository();
		const head = commit(root, { "a.txt": "a\n" });
		const tools = tempDir();
		writeFileSync(join(tools, "git"), "#!/bin/sh\nkill -TERM $$\n", { mode: 0o755 });
		stubEnv("PATH", tools);
		for (const ask of [
			() => contains(root, head, head),
			() => tryGit(root, ["status"]),
			() => regeneratedFrom(root, tempDir(), head),
			() => treeCheck(root, head, undefined, "follow"),
		]) {
			let failure: unknown;
			try {
				ask();
			} catch (error) {
				failure = error;
			}
			expect(transient(failure)).toBe(true);
		}
	});

	test("wakes an idle daemon at once, and is no failed pass", async () => {
		const stop = new AbortController();
		const warnings: string[] = [];
		let passes = 0;
		await daemonLoop(
			async () => {
				passes++;
				queueMicrotask(() => stop.abort());
				return "idle";
			},
			{
				sleep: (delay) => wait(delay, undefined, { signal: stop.signal }),
				warn: (line) => warnings.push(line),
			},
			() => stop.signal.aborted,
		);
		expect([passes, warnings]).toEqual([1, []]);
	});

	test("ends the generator's process group, sends the alerts under way, and clears their files", async () => {
		const root = repository();
		const merge = commit(root, { "a.txt": "a\n" });
		const state = tempDir();
		const pids = join(state, "pids");
		const sandbox = join(tempDir(), "sandbox");
		// Its child ignores the signal the sandbox obeys, holding no output open, and publishes both PIDs once it does.
		writeFileSync(
			sandbox,
			`#!/bin/sh\nsh -c 'trap "" TERM; echo "$PPID $$" > "$0.new" && mv "$0.new" "$0"; exec sleep 300' '${pids}' >/dev/null 2>&1 &\nwait\n`,
			{ mode: 0o755 },
		);
		const stop = new AbortController();
		const generated = { paths: ["a.txt"], command: ["true"], onFailureUnits: [] };
		const pass = { generated, merge, parents: [merge], emptied: [], settledDeleted: [] };
		const done = regenerate(root, state, 1, pass, sandbox, false, stop.signal).then(
			() => "finished",
			(error: unknown) => String(error),
		);
		while (!existsSync(pids)) await wait(5);
		const started = readFileSync(pids, "utf8").trim().split(" ").map(Number);
		expect(started.map(alive)).toEqual([true, true]);
		expect(readdirSync(state).some((name) => name.startsWith("generate-"))).toBe(true);

		let acknowledge!: () => void;
		const answered = new Promise<void>((resolve) => (acknowledge = resolve));
		const alerts = new Alerts({ url: "https://alerts.example", token: "t" }, state, {
			now: () => 0,
			warn: () => {},
			stillDue: async () => true,
			fetch: (async () => {
				await answered;
				return Response.json({ action: "started", threadId: "t1" });
			}) as unknown as typeof fetch,
		});
		alerts.raise(["red"], {
			source: "red_suite",
			key: "k",
			title: "t",
			repo: "o/r",
			body: "b",
			url: "u",
			ref: "main",
			event: "schedule",
		});

		stop.abort();
		const running = { number: 1, event: "R1", done: done.then(() => undefined) };
		const drained = drain({ running, alerts, state });
		expect(await done).toContain("SIGTERM");
		acknowledge();
		await drained;
		// The kernel may take a moment to reap a killed orphan.
		while (started.some(alive)) await wait(5);
		expect(readFileSync(join(state, "alerts.json"), "utf8")).not.toContain("pending");
		expect(readdirSync(state).sort()).toEqual(["alerts.json", "pids"]);
	});

	test("leaves an alert whose check it cut short to the next start, at no cost to its attempts", async () => {
		const state = tempDir();
		let now = 0;
		const alerts = new Alerts({ url: "https://alerts.example", token: "t" }, state, {
			now: () => now,
			warn: () => {},
			stillDue: () => wait(0, true, { signal: AbortSignal.abort() }),
			fetch: (async () => Response.json({})) as unknown as typeof fetch,
		});
		const pull = { repository: "o/r", base: "main", number: 1, url: "u", id: "PR", head: "h", since: "s" };
		alerts.drop(pull, "failed_checks", "Dropped.");
		now = QUEUE_GRACE;
		alerts.flush();
		await alerts.settled();
		expect(Object.values(read(join(state, "alerts.json")))).toMatchObject([
			{ pending: { attempts: 0, next: QUEUE_GRACE } },
		]);
	});

	test.each(["SIGTERM", "SIGINT"] as const)("by %s ends the running daemon cleanly between retries", async (signal) => {
		const root = repository();
		git(root, "remote", "add", "origin", "https://github.com/upstream/project.git");
		const state = tempDir();
		mkdirSync(join(state, "generate-crashed"));
		const key = join(tempDir(), "key");
		const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
		writeFileSync(key, privateKey.export({ type: "pkcs8", format: "pem" }));
		const args = ["--app-id", "1", "--base", "main", "--state", state, "--root", root];
		const child = spawnPiped([process.execPath, `--config=${bunfig}`, bin, ...args], {
			// No request leaves the host: the proxy refuses every connection, as GitHub does while it is down.
			env: { PATH: process.env.PATH, HOME: state, QUEST_LAND_KEY: key, HTTPS_PROXY: "http://127.0.0.1:1" },
			stdin: "ignore",
			detached: false,
		});
		let said = "";
		const decoder = new TextDecoder();
		const reader = child.stderr.getReader();
		for (let sent = false; ; ) {
			const { done, value } = await reader.read();
			if (done) break;
			said += decoder.decode(value, { stream: true });
			if (sent || !said.includes("retrying in")) continue;
			child.kill(signal);
			sent = true;
		}
		expect([await child.exited, child.signalCode, said.trimEnd().split("\n").at(-1)]).toEqual([
			0,
			null,
			`quest land: stopping on ${signal}`,
		]);
		expect(existsSync(join(state, "generate-crashed"))).toBe(false);
	});
});
