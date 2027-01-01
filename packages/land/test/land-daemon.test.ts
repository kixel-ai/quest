// The land daemon's durable state, and how it stops.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { contains } from "@kixel-ai/quest-cli/pr/land";
import { landingCheck, treeCheck } from "@kixel-ai/quest-cli/pr/landed";
import { unreachable } from "@kixel-ai/quest-cli/sys/git";
import { alive, spawnPiped } from "@kixel-ai/quest-cli/sys/program";
import { pipeReceipt, tempDir } from "@kixel-ai/quest-cli/test/fixture";
import { repository } from "@kixel-ai/quest-cli/test/quest-repository";
import { commit, git } from "@kixel-ai/quest-core/test/git-history";
import { stubEnv } from "@kixel-ai/quest-test-support/stubs";
import { Alerts } from "../src/land-alerts";
import { daemonLoop, recoverState, Shutdown, save, transient } from "../src/land-daemon";
import { regenerate } from "../src/land-generated";
import { authenticatedPush, authenticatedRead, Maintenance, pinBase, tryGit } from "../src/land-git";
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

	test.each(["ls-remote", "fetch", "push", "check ls-remote", "check fetch", "gc"])(
		"stops a blocked %s and reaps its process group",
		async (kind) => {
			const shutdown = new Shutdown();
			const maintenance = new Maintenance();
			const state = tempDir();
			const root = repository();
			const sha = commit(root, { a: "a" });
			const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
			const ready = join(state, "ready");
			const started = pipeReceipt(ready);
			const operation = kind.split(" ").at(-1);
			writeFileSync(
				join(state, "git"),
				`#!/bin/sh
case " $* " in
*" ${operation} "*)
	echo "$$ $*" > '${ready}'
	exec sleep 300;;
*" ls-remote "*) printf '%s\\trefs/heads/main\\n' '${sha}'; exit 0;;
esac
exec '${real}' "$@"
`,
				{ mode: 0o755 },
			);
			stubEnv("PATH", `${state}:${process.env.PATH}`);
			const token = async () => "read";
			const remote = "https://github.com/upstream/project.git";
			const signal = shutdown.stop;
			const warnings: string[] = [];
			const warn = (line: string) => warnings.push(line);
			const run = () => {
				if (kind === "gc") {
					pinBase(root, "main", sha);
					maintenance.start(root, signal, warn);
					const first = maintenance.running;
					maintenance.start(root, signal, warn);
					expect(maintenance.running).toBe(first);
					return first!;
				}
				if (kind.startsWith("check"))
					return landingCheck(root)({
						remote,
						base: "main",
						branch: "topic",
						sha,
						token: "t",
						repository: "upstream/project",
						closing: new Set(),
						signal,
					});
				if (kind === "push") return authenticatedPush(root, [remote], token, false, signal);
				return authenticatedRead(token, Date.now, signal)(root, [kind, remote]);
			};
			const result = Promise.resolve(run()).catch((error: unknown) => error);
			const receipt = await started;
			const pid = Number(receipt.split(" ")[0]);
			expect(alive(pid)).toBe(true);
			if (kind === "gc") expect(receipt).toContain("-c gc.autoDetach=false gc --auto --quiet");
			shutdown.halt();
			await drain({ state }, shutdown, maintenance, warn);
			if (kind !== "gc") expect(await result).toMatchObject({ name: "AbortError" });
			expect(alive(pid)).toBe(false);
			maintenance.start(root, signal, warn);
			expect(maintenance.running).toBeUndefined();
			expect(warnings).toEqual([]);
			shutdown.close();
		},
	);

	test("all alerts get only what remains of the same stop deadline", async () => {
		const state = tempDir();
		const shutdown = new Shutdown();
		const warnings: string[] = [];
		const warn = (line: string) => warnings.push(line);
		const signals: AbortSignal[] = [];
		const alerts = new Alerts({ url: "https://alerts.example", token: "t" }, state, {
			signal: shutdown.deadline,
			now: () => 0,
			warn,
			fetch: (async (_, init) => {
				const signal = init!.signal!;
				signals.push(signal);
				if (signals.length === 1) return Response.json({ action: "ok", threadId: "t1" });
				return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
			}) as typeof fetch,
		});
		for (const key of ["sent", "left", "also-left"]) {
			alerts.raise([key], {
				key,
				title: "t",
				repo: "o/r",
				body: "b",
				url: "u",
				ref: "main",
				event: "restore_refused",
				source: "queue",
			});
			if (key === "sent") await alerts.settled();
		}
		shutdown.halt(0);
		shutdown.halt();
		await drain({ state, alerts }, shutdown, new Maintenance(), warn);
		await alerts.settled();
		expect(signals.slice(1).map((signal) => signal.aborted)).toEqual([true, true]);
		expect(Object.values(read(join(state, "alerts.json")))).toEqual([
			{ at: 0 },
			expect.objectContaining({ pending: expect.objectContaining({ attempts: 0 }) }),
			expect.objectContaining({ pending: expect.objectContaining({ attempts: 0 }) }),
		]);
		expect(warnings).toEqual([expect.stringMatching(/incomplete drain.*alert left.*alert also-left/)]);
		shutdown.close();
	});

	test("an escaped process holding the generator's pipes cannot hold up shutdown", async () => {
		const root = repository();
		const merge = commit(root, { a: "a" });
		const state = tempDir();
		const ready = join(state, "ready");
		const started = pipeReceipt(ready);
		const sandbox = join(state, "sandbox");
		const script = `trap "" TERM; echo $$ > '${ready}'; exec sleep 300`;
		writeFileSync(
			sandbox,
			`#!${process.execPath}
const child = Bun.spawn(["sh", "-c", ${JSON.stringify(script)}], {detached:true, stdout:"inherit", stderr:"inherit"});
child.unref();
process.exit(0);
`,
			{ mode: 0o755 },
		);
		const shutdown = new Shutdown();
		const pass = {
			generated: { paths: ["a"], command: ["true"], onFailureUnits: [] },
			merge,
			parents: [merge],
			emptied: [],
			settledDeleted: [],
		};
		const result = regenerate(root, state, 1, pass, sandbox, false, shutdown.stop).catch((error: unknown) => error);
		const pid = Number(await started);
		try {
			shutdown.halt();
			const running = { number: 1, event: "R1", done: result.then(() => undefined) };
			const warnings: string[] = [];
			await drain({ state, running }, shutdown, new Maintenance(), (line) => warnings.push(line));
			expect(warnings).toEqual([]);
			expect(await result).toMatchObject({ name: "AbortError" });
		} finally {
			if (alive(pid)) process.kill(pid, "SIGKILL");
			shutdown.close();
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
			fetch: (async () => {
				await answered;
				return Response.json({ action: "started", threadId: "t1" });
			}) as unknown as typeof fetch,
		});
		alerts.raise(["stuck"], {
			source: "queue",
			key: "k",
			title: "t",
			repo: "o/r",
			body: "b",
			url: "u",
			ref: "main",
			event: "restore_refused",
		});

		stop.abort();
		const running = { number: 1, event: "R1", done: done.then(() => undefined) };
		const drained = drain({ running, alerts, state }, new Shutdown(), new Maintenance(), () => {});
		expect(await done).toContain("SIGTERM");
		acknowledge();
		await drained;
		// The kernel may take a moment to reap a killed orphan.
		while (started.some(alive)) await wait(5);
		expect(readFileSync(join(state, "alerts.json"), "utf8")).not.toContain("pending");
		expect(readdirSync(state).sort()).toEqual(["alerts.json", "pids"]);
	});

	test("leaves an alert whose delivery it cut short to the next start, at no cost to its attempts", async () => {
		const state = tempDir();
		const alerts = new Alerts({ url: "https://alerts.example", token: "t" }, state, {
			now: () => 0,
			warn: () => {},
			fetch: (() => wait(0, undefined, { signal: AbortSignal.abort() })) as unknown as typeof fetch,
		});
		const alert = { key: "k", title: "t", repo: "o/r", body: "b", url: "u", ref: "main", event: "restore_refused" };
		alerts.raise(["stuck"], { ...alert, source: "queue" });
		await alerts.settled();
		expect(Object.values(read(join(state, "alerts.json")))).toMatchObject([{ pending: { attempts: 0, next: 0 } }]);
	});

	test.each(["installation", "access_tokens", "rules"])(
		"SIGTERM interrupts a blocked %s request with exit zero",
		async (stage) => {
			const root = repository();
			git(root, "remote", "add", "origin", "https://github.com/upstream/project.git");
			const state = tempDir();
			const key = join(tempDir(), "key");
			const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
			writeFileSync(key, privateKey.export({ type: "pkcs8", format: "pem" }));
			// The only network implementation in this child is this stalled transport.
			const preload = join(tempDir(), "transport.js");
			writeFileSync(
				preload,
				`globalThis.fetch = async (url, init) => {
			const path = new URL(url).pathname;
			if (!path.includes("/${stage}")) {
				if (path.endsWith("/installation")) return Response.json({id: 1});
				if (path.endsWith("/access_tokens")) return Response.json({token: "read"});
				throw new Error(path);
			}
			return new Promise((_, reject) => {
				init.signal.addEventListener("abort", () => {
					console.error("cancelled");
					reject(init.signal.reason);
				});
				console.error("blocked");
			});
		};`,
			);
			const args = ["--app-id", "1", "--state", state, "--root", root];
			if (stage === "rules") args.push("--base", "main");
			const child = spawnPiped([process.execPath, `--config=${bunfig}`, "--preload", preload, bin, ...args], {
				env: { PATH: process.env.PATH, HOME: state, QUEST_LAND_KEY: key },
				stdin: "ignore",
				detached: false,
			});
			let said = "";
			try {
				const decoder = new TextDecoder();
				let sent = false;
				for await (const bytes of child.stderr) {
					said += decoder.decode(bytes, { stream: true });
					if (sent || !said.includes("blocked")) continue;
					sent = true;
					child.kill("SIGTERM");
				}
				expect(said.trim().split("\n")).toEqual(["blocked", "quest land: stopping on SIGTERM", "cancelled"]);
				expect(await child.exited).toBe(0);
			} finally {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			}
		},
	);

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
