// Which session holds a PR, as this host records it. The posts and lookups run against the real server in
// packages/server/test/e2e.test.ts.

import { afterEach, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
	callingSession,
	flushHolds,
	forgetHold,
	gone,
	holdEnds,
	type Kept,
	recordHold,
	resumeHolds,
	sessionProcess,
} from "../src/pr/hold-owners";
import { tempDir } from "./fixture";

const children: ChildProcess[] = [];
afterEach(() => {
	for (const child of children.splice(0)) child.kill();
});
const running = () => {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], { stdio: "ignore" });
	children.push(child);
	return child;
};

// Windows reads no process start, so nothing there is ever proven gone.
test.skipIf(process.platform === "win32")("only a process proven gone here is gone", async () => {
	const child = running();
	const live = sessionProcess(child.pid!)!;
	expect(gone(live)).toBe(false);
	expect(gone({ ...live, start: live.start.replace(/\S+$/, "1") })).toBe(true);
	expect(gone({ ...live, host: "another", pid: 2 ** 30 })).toBe(false);
	if (process.platform === "linux") {
		// Another boot's process is gone whatever has its ID now; another namespace's cannot be seen.
		expect(gone({ ...live, start: live.start.replace(/^\S+/, "earlier-boot") })).toBe(true);
		expect(gone({ ...live, pid: 2 ** 30, namespace: "pid:[1]" })).toBe(false);
	}
	const exited = once(child, "exit");
	child.kill();
	await exited;
	expect(gone(live)).toBe(true);
	expect(sessionProcess(child.pid!)).toBeNull();
});

test("the nearest agent process names the calling session, unless it serves several", () => {
	const shell = { pid: 90, command: ["/bin/bash", "-c", "quest iterate 1"] };
	const claude = { pid: 50, command: ["/home/me/.local/share/claude/versions/2.1.0"] };
	const codex = { pid: 60, command: ["/opt/codex/bin/codex", "exec", "go"] };
	const inClaude = { CLAUDE_CODE_SESSION_ID: "c", CLAUDE_PID: "50" };
	const inBoth = { ...inClaude, CODEX_THREAD_ID: "x" };
	expect(callingSession(inClaude, [shell, claude])).toEqual({ harness: "claude", session: "c", pid: 50 });
	expect(callingSession(inBoth, [shell, codex, claude])).toEqual({ harness: "codex", session: "x", pid: 60 });
	expect(callingSession(inBoth, [shell, claude, codex])).toEqual({ harness: "claude", session: "c", pid: 50 });
	// A command that outlived its session's process, or runs where it cannot see it.
	expect(callingSession(inClaude, [shell])).toEqual({ harness: "claude", session: "c", pid: null });
	for (const command of [
		["codex", "app-server"],
		["codex", "exec-server"],
		["codex", "sandbox", "linux"],
	])
		expect(callingSession({ CODEX_THREAD_ID: "x" }, [shell, { pid: 60, command }])).toEqual({
			harness: "codex",
			session: "x",
			pid: null,
		});
	expect(callingSession({ ANTIGRAVITY_CONVERSATION_ID: "a" }, [shell])).toEqual({
		harness: "agy",
		session: "a",
		pid: null,
	});
	expect(callingSession({}, [shell])).toEqual({ harness: "none", session: "none", pid: null });
});

/** A host whose server answers a hold post with what `answer` returns. */
function host(answer: () => Response, repositories = ["acme/proj"]) {
	const env = {
		XDG_STATE_HOME: tempDir(),
		QUEST_INGEST_URL: "https://kixel.example",
		QUEST_INGEST_TOKEN: "secret",
	};
	const posts: { repositoryId: number; holds: { key: string; goneAt: string | null }[] }[] = [];
	const deps = {
		env,
		now: Date.now,
		fetch: (async (url: string, init: RequestInit) => {
			if (url.endsWith("/ingest/repositories")) return Response.json({ repositories });
			expect(url).toBe("https://kixel.example/ingest/holds");
			posts.push(JSON.parse(String(init.body)));
			return answer();
		}) as typeof fetch,
	};
	const dir = join(env.XDG_STATE_HOME, "quest", "records", "holds");
	const kept = () =>
		existsSync(dir) ? readdirSync(dir).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as Kept) : [];
	const session = { harness: "claude", session: "s", pid: running().pid! };
	const hold = (key: string) =>
		recordHold({ repository: "acme/proj", repositoryId: 1, number: 7, key }, deps, { session });
	return { deps, posts, kept, hold };
}

test("a server without the endpoint blocks nothing, and gets the owner once it has it", async () => {
	let status = 404;
	const { deps, posts, kept, hold } = host(() => new Response("not found", { status }));
	await hold("LE_1");
	expect(kept()).toHaveLength(1);
	expect(await flushHolds(deps)).toEqual([expect.stringContaining("not served yet")]);
	status = 200;
	await flushHolds(deps);
	expect(posts).toHaveLength(3);
	// Kept only to watch its process.
	expect(kept()).toMatchObject(process.platform === "win32" ? [] : [{ posted: true }]);
	await flushHolds(deps);
	expect(posts).toHaveLength(3);
	forgetHold(deps.env, "LE_1");
	expect(kept()).toEqual([]);
});

test("an unreachable server never fails taking the hold", async () => {
	const { deps, kept, hold } = host(() => {
		throw new Error("offline");
	});
	await hold("LE_1");
	expect(kept()).toMatchObject([{ posted: false }]);
	await expect(flushHolds(deps)).rejects.toThrow("offline");
});

test("an unserved repository's PRs are never named to the server", async () => {
	const { posts, kept, hold } = host(() => new Response("{}"), ["acme/other"]);
	await hold("LE_1");
	expect({ posts, kept: kept() }).toEqual({ posts: [], kept: [] });
});

test("a lookup that cannot be made is an unknown, not an error", async () => {
	const held = [{ repositoryId: 1, number: 7, key: "LE_1", login: "me" }];
	const env: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: tempDir() };
	const ends = (answer: () => Response) =>
		holdEnds({ env, fetch: (async () => answer()) as unknown as typeof fetch }, async () => "me");
	expect(await ends(() => new Response())(held)).toEqual([{ unknown: expect.stringContaining("no ingest token") }]);
	Object.assign(env, { QUEST_INGEST_URL: "https://kixel.example", QUEST_INGEST_TOKEN: "ingest" });
	const refused = ends(() => new Response("malformed PR state request: key", { status: 400 }));
	expect(await refused(held)).toEqual([{ unknown: expect.stringContaining("malformed PR state request") }]);
});

test("holds are looked up 100 at a time, and a refused repository leaves the others answered", async () => {
	const env = { QUEST_INGEST_URL: "https://kixel.example", QUEST_INGEST_TOKEN: "ingest" };
	const owner = { harness: "claude", session: "s", person: "Me", host: "desk" };
	const sizes: number[] = [];
	const fetch = (async (_: string, init: RequestInit) => {
		const { holds } = JSON.parse(String(init.body)) as { holds: { repositoryId: number; key: string }[] };
		sizes.push(holds.length);
		if (holds.some(({ repositoryId }) => repositoryId === 2))
			return new Response("writer access required", { status: 403 });
		const states = holds.map(({ key }) => ({
			state: "ended",
			owner: { ...owner, session: key },
			goneAt: "2030-01-01T00:00:00Z",
		}));
		return Response.json({ holds: states, writers: [], progress: [] });
	}) as unknown as typeof globalThis.fetch;
	const hold = (repositoryId: number, key: string) => ({ repositoryId, number: 7, key, login: "me" });
	const held = [hold(2, "foreign"), ...Array.from({ length: 101 }, (_, i) => hold(1, `LE_${i}`))];
	const [foreign, ...rest] = await holdEnds({ env, fetch }, async () => "me")(held);
	expect(foreign).toEqual({ unknown: expect.stringContaining("HTTP 403") });
	expect(rest.map((end) => "ended" in end && end.ended.session)).toEqual(held.slice(1).map(({ key }) => key));
	expect(sizes.sort((a, b) => a - b)).toEqual([1, 1, 100]);
});

test.skipIf(process.platform === "win32")(
	"only a new process of the same session takes its holds up again",
	async () => {
		const { deps, posts, kept } = host(() => Response.json({}));
		const hold = { repository: "acme/proj", repositoryId: 1, number: 7, key: "LE_1" };
		const child = running();
		const first = { harness: "claude", session: "s", pid: child.pid! };
		await recordHold(hold, deps, { session: first });
		// The same process starting over, as on /clear, and another session say nothing new.
		await resumeHolds(first, deps);
		await resumeHolds({ ...first, session: "other", pid: running().pid! }, deps);
		expect(posts).toHaveLength(1);
		const exited = once(child, "exit");
		child.kill();
		await exited;
		await flushHolds(deps);
		await flushHolds(deps);
		const goneAt = posts[1]!.holds[0]!.goneAt!;
		expect(posts).toHaveLength(2);
		const resumed = { ...first, pid: running().pid! };
		// Even once the clock stepped back, it is after the end it undoes.
		await resumeHolds(resumed, { ...deps, now: () => 0 });
		expect(posts).toHaveLength(3);
		expect(kept()).toMatchObject([{ owner: { goneAt: null }, process: { pid: resumed.pid }, posted: true }]);
		expect(Date.parse(kept()[0]!.owner.at)).toBeGreaterThan(Date.parse(goneAt));
	},
);

test("a hold handed to another session stays that one's when the first resumes", async () => {
	const { deps, posts } = host(() => new Response("not found", { status: 404 }));
	const session = { harness: "claude", session: "s", pid: running().pid! };
	await recordHold({ repository: "acme/proj", repositoryId: 1, number: 7, key: "LE_1" }, deps, {
		handOff: true,
		session,
	});
	await resumeHolds({ ...session, pid: running().pid! }, deps);
	expect(posts).toHaveLength(1);
});
