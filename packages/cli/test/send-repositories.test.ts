// Where the sender finds a session's repository, and which it leaves out.

import { beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseUpload, type RecordUpload } from "@kixel-ai/quest-core/record";
import { saveStarted } from "../src/review/routing";
import { diskResponseCache } from "../src/sys/response-cache";
import { closeSqliteCaches } from "../src/sys/sqlite-caches";
import { flushRequest, queue } from "../src/telemetry/queue";
import { HEARTBEAT_INTERVAL, heartbeat, sendPass } from "../src/telemetry/send";
import { onTestEnd, tempDir } from "./fixture";
import { checkout, forkOfAcme, home, pending, sender, session, stopped, transcript, URL_ } from "./send-fixture";

beforeEach(() => onTestEnd(async () => closeSqliteCaches()));

test.each([true, false])("flush reuses resolved destinations with disk cache %p", async (disk) => {
	const env = home();
	const root = checkout();
	const served = ["acme/proj"];
	const { deps, uploads } = sender(env, 200, [session("s1", "quest/m0/a")], undefined, [], served);
	const github = deps.github();
	const cache = diskResponseCache(join(tempDir(), "github.sqlite"));
	let clock = 0;
	let reads = 0;
	deps.github = () => ({
		...github,
		...(disk ? { cache } : {}),
		now: () => clock,
		fetch: (async (input, init) => {
			const response = await github.fetch(input, init);
			if (new URL(String(input)).pathname === "/repos/acme/proj") response.headers.set("etag", `"${++reads}"`);
			return response;
		}) as typeof fetch,
	});
	for (clock of [0, 23 * 60 * 60_000]) {
		queue(stopped(root), env);
		await sendPass(deps);
	}
	expect(uploads).toHaveLength(2);
	// Without disk caching the destination is resolved once per pass, never again for session naming.
	expect(reads).toBe(disk ? 1 : 2);
	// Check fresh before dropping a stop, even inside the rename window.
	served.length = 0;
	queue(stopped(root), env);
	expect(await sendPass(deps)).toEqual([]);
	expect(reads).toBe(disk ? 2 : 3);
	expect(pending(env)).toEqual([]);
});

test("a session that recorded a transferred repository's former name is sent on the PR its branch heads now", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const { deps, uploads } = sender(env, 200, [session("s1", "quest/m0/a", { repositories: ["old/proj"] })]);
	await sendPass(deps);
	const { records } = parseUpload(uploads[0]!.body);
	expect(records.map((r) => [r.session, r.pulls])).toEqual([["s1", [7]]]);
});

test("a repository Kixel Quest does not serve is dropped, unsent and without token-max, and is said once", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const refusing = sender(env, 200, [session("s1", "quest/m0/a")], undefined, [], ["acme/other"]);
	expect(await sendPass(refusing.deps)).toEqual([]);
	expect(refusing.asked).toEqual(["Bearer secret"]);
	expect(refusing.uploads).toEqual([]);
	expect(refusing.windows).toEqual([]);
	expect(pending(env)).toEqual([]);
	expect(queue(stopped(root), env).notices).toEqual([
		expect.stringContaining(`${URL_}/ingest does not serve acme/proj, so its sessions' records are dropped`),
	]);
	// Said once, and a later stop is dropped without a notice.
	queue(stopped(root), env);
	await sendPass(refusing.deps);
	expect(pending(env)).toEqual([]);
	expect(queue(stopped(root), env).notices).toEqual([]);
});

test("a repository Kixel Quest serves is matched by the base its PRs open on, not a fork's origin", async () => {
	const env = home();
	const root = checkout();
	execFileSync("git", ["-C", root, "remote", "set-url", "origin", "https://github.com/me/proj.git"]);
	queue(stopped(root), env);
	const pass = sender(env, 200, [session("s1", "quest/m0/a", { repositories: ["me/proj"] })]);
	forkOfAcme(pass.deps);
	const [sent] = await sendPass(pass.deps);
	expect(sent).toMatchObject({ repository: "acme/proj", records: 1 });
});

test("a saved private fork follows its rename to the same served destination", async () => {
	const env = home();
	const root = checkout();
	saveStarted(env, "claude", "s1", {
		origin: "former/proj",
		repositories: ["former/proj"],
		branch: "fix/x",
		transcript: transcript(),
	});
	execFileSync("git", ["-C", root, "remote", "set-url", "origin", "https://github.com/me/proj.git"]);
	queue(stopped(root), env);
	const pass = sender(env, 200, [session("s1", "fix/x", { repositories: ["me/proj"] })], undefined, [], ["me/proj"]);
	forkOfAcme(pass.deps, { fork: true, parent: false });
	const github = pass.deps.github;
	pass.deps.github = () => ({
		...github(),
		fetch: (async (input, init) =>
			new URL(String(input)).pathname === "/repos/me/proj/pulls"
				? Response.json([])
				: github().fetch(input, init)) as typeof fetch,
	});
	expect(await sendPass(pass.deps)).toMatchObject([{ repository: "me/proj", records: 1 }]);
	await heartbeat(pass.deps);
	expect(pass.beats[0]!.body.ended).toEqual([{ repository: "me/proj", harness: "claude", session: "s1" }]);
});

test("a private fork of a public repository sends nothing under its parent, while one of a private repository does", async () => {
	for (const [parent, split] of [
		[false, false],
		[true, false],
		// Fetching the parent and pushing to the fork, as a security advisory's checkout of its public repository does.
		[false, true],
		[true, true],
	]) {
		const env = home();
		const root = checkout();
		if (split) {
			execFileSync("git", ["-C", root, "remote", "set-url", "origin", "https://github.com/acme/proj.git"]);
			execFileSync("git", ["-C", root, "remote", "set-url", "--push", "origin", "https://github.com/me/proj.git"]);
		} else execFileSync("git", ["-C", root, "remote", "set-url", "origin", "https://github.com/me/proj.git"]);
		queue(stopped(root), env);
		const pass = sender(env, 200, [session("s1", "quest/m0/a", { repositories: ["me/proj"] })]);
		const asked = forkOfAcme(pass.deps, { fork: true, parent });
		const sent = await sendPass(pass.deps);
		await heartbeat(pass.deps);
		if (parent) {
			expect(sent).toMatchObject([{ repository: "acme/proj", records: 1 }]);
			continue;
		}
		// Resolved to the fork itself, which Kixel Quest does not serve: dropped, never probed or named upstream.
		expect(sent).toEqual([]);
		expect(asked).not.toContain("/repos/acme/proj/contents/quest/README.md");
		expect(pass.beats.flatMap((beat) => beat.body.ended)).toEqual([]);
		expect(pass.uploads).toEqual([]);
	}
});

test.each([false, true])(
	"queued Codex children wait for transcript and folder evidence (backoff %p)",
	async (backoff) => {
		const env = home();
		const root = checkout();
		const cwd = join(root, "gone");
		const child = { harness: "codex", cwd, parent: "parent" };
		let status = backoff ? 500 : 200;
		const pass = sender(env, () => status, [
			session("s1", "fix/x"),
			session("private", "fix/x", {
				...child,
				recorded: true,
				repositories: ["acme/proj", "me/proj"],
			}),
			session("borrower", "fix/x", { ...child, repositories: null }),
			session("public", "fix/x", { ...child, recorded: true }),
		]);
		forkOfAcme(pass.deps, { fork: true, parent: false });
		queue(stopped(root), env);
		if (backoff) await expect(sendPass(pass.deps)).rejects.toThrow("answered 500");
		for (const id of ["private", "borrower", "public"]) queue({ ...stopped(root), harness: "codex", session: id }, env);
		if (backoff) {
			await sendPass(pass.deps);
			await heartbeat(pass.deps);
			expect(pass.beats[0]!.body.ended.map((e) => e.session)).toEqual(["s1"]);
			pass.clock.now += HEARTBEAT_INTERVAL;
			status = 200;
		}
		await sendPass(pass.deps);
		await heartbeat(pass.deps);
		expect(
			pass.beats
				.at(-1)!
				.body.ended.filter((e) => e.harness === "codex")
				.map((e) => e.session),
		).toEqual(["public"]);
		expect(parseUpload(pass.uploads.at(-1)!.body).records.map((r) => r.session)).toEqual(["s1", "public"]);
		expect(pending(env)).toEqual([]);
	},
);

test("a saved destination excludes queued stops before reporting, including during backoff", async () => {
	for (const backoff of [false, true]) {
		const env = home();
		const root = checkout();
		const pass = sender(env, backoff ? 500 : 200, [session("s1", "fix/x"), session("secret", "fix/x")]);
		forkOfAcme(pass.deps, { fork: true, parent: false });
		queue(stopped(root), env);
		if (backoff) await expect(sendPass(pass.deps)).rejects.toThrow("answered 500");
		saveStarted(env, "claude", "secret", {
			origin: "acme/proj",
			repositories: ["acme/proj", "me/proj"],
			branch: "fix/x",
			transcript: transcript(),
		});
		queue({ ...stopped(root), session: "secret" }, env);
		await sendPass(pass.deps);
		await heartbeat(pass.deps);
		expect(pass.beats.flatMap((b) => b.body.ended.map((e) => e.session))).toEqual(["s1"]);
		expect(pass.uploads.flatMap((u) => parseUpload(u.body).records.map((r) => r.session))).toEqual(["s1"]);
	}
});

test("a fork's stops are named once its next attempt finds where they go, not while it backs off", async () => {
	const env = home();
	const root = checkout();
	execFileSync("git", ["-C", root, "remote", "set-url", "origin", "https://github.com/me/proj.git"]);
	queue(stopped(root), env);
	let status = 500;
	const pass = sender(env, () => status, [session("s1", "quest/m0/a", { repositories: ["me/proj"] })]);
	forkOfAcme(pass.deps);
	await expect(sendPass(pass.deps)).rejects.toThrow("answered 500");
	// S2 stops while the fork backs off, when where its records go may still move between the fork and its upstream.
	queue({ ...stopped(root), session: "s2" }, env);
	expect(await sendPass(pass.deps)).toEqual([]);
	expect(await heartbeat(pass.deps)).toEqual([{ endpoint: `${URL_}/ingest/heartbeats`, ended: 1 }]);
	expect(pass.beats.at(-1)!.body.ended.map((e) => e.session)).toEqual(["s1"]);
	// Its next attempt finds the repository and names S2, with S1 again, which Kixel Quest keeps once.
	status = 200;
	pass.clock.now += HEARTBEAT_INTERVAL;
	await sendPass(pass.deps);
	await heartbeat(pass.deps);
	expect(
		pass.beats
			.at(-1)!
			.body.ended.map((e) => `${e.repository} ${e.session}`)
			.sort(),
	).toEqual(["acme/proj s1", "acme/proj s2"]);
});

/** A fork PR #3 on branch `fix/y` as GitHub lists it under `name`. */
const forkPull = (name: string, number = 3) => ({
	number,
	html_url: `https://github.com/${name}/pull/${number}`,
	title: "Y",
	head: { ref: "fix/y", repo: { full_name: name } },
	state: "open",
	draft: false,
	merged_at: null,
	created_at: "2026-11-06T10:10:00Z",
	updated_at: "2026-11-06T11:00:00Z",
	closed_at: null,
	body: "",
});

test.each([
	{ now: "ann/proj", reuser: false },
	// Renamed while the stop waited: its PR is read, and its record sent, under the name its ID goes by now.
	{ now: "ann/renamed", reuser: false },
	// Renamed, and another repository took its old name with a PR on the same branch: never credited.
	{ now: "ann/renamed", reuser: true },
])("a review recorded on a fork's own PR is sent on that fork by its queued ID: %p", async ({ now, reuser }) => {
	const env = home();
	const root = checkout();
	queue(
		{
			harness: "claude",
			session: "rev",
			cwd: root,
			start: Date.parse("2026-11-06T10:00:00Z"),
			pull: "https://github.com/ann/proj/pull/3",
			branch: "fix/y",
			role: "reviewing",
			base: { repository: "ann/proj", id: 9 },
			routing: {
				size: "M",
				picked: { harness: "claude", model: "claude-opus-5-5", effort: "high" },
				arm: null,
				cohort: null,
				passed: [],
				experiments: { "review-shift": "nominal", "claude-ask": "B" },
			},
		},
		env,
	);
	const pass = sender(env, 200, [session("rev", "kix-review/1")], undefined, [], [now]);
	const github = pass.deps.github;
	const read: string[] = [];
	pass.deps.github = () => ({
		...github(),
		fetch: (async (input: string | URL | Request, init?: RequestInit) => {
			const path = new URL(String(input)).pathname;
			read.push(path);
			if (path === "/repositories/9") return Response.json({ id: 9, full_name: now });
			if (path === `/repos/${now}/pulls`) return Response.json([forkPull(now)]);
			if (reuser && path === "/repos/ann/proj/pulls") return Response.json([forkPull("ann/proj", 4)]);
			return (github().fetch as typeof fetch)(input, init);
		}) as typeof fetch,
	});
	const [sent] = await sendPass(pass.deps);
	expect(sent).toMatchObject({ repository: now, records: 1 });
	// Only the name its ID goes by is read, never whatever holds its old one.
	if (now !== "ann/proj") expect(read).not.toContain("/repos/ann/proj/pulls");
	const upload = parseUpload(pass.uploads[0]!.body);
	expect(upload.repositoryId).toBe(9);
	expect(upload.records[0]?.routing?.experiments).toEqual({ "review-shift": "nominal", "claude-ask": "B" });
	expect(upload.records.map((r) => [r.repository, r.session, r.pulls])).toEqual([[now, "rev", [3]]]);
});

test("a repository renamed behind a cached name keeps its records, sent under the new name on the next pass", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const { deps } = sender(env, 200, [session("s1", "quest/m0/a")], undefined, [], ["acme/proj", "acme/moved"]);
	let name = "proj";
	const github = deps.github;
	deps.github = () => {
		const inner = github();
		return {
			...inner,
			fetch: (async (input, init) => {
				const url = new URL(String(input));
				if (url.pathname === "/repos/acme/moved/pulls") return Response.json([]);
				const response = await inner.fetch(input, init);
				if (url.pathname !== "/repos/acme/proj") return response;
				return Response.json({ ...((await response.json()) as object), name });
			}) as typeof fetch,
		};
	};
	const worker = deps.fetch;
	const sent: string[] = [];
	deps.fetch = (async (input, init) => {
		if (!String(input).endsWith("/ingest/records")) return worker(input, init);
		const { records } = JSON.parse(String(init?.body)) as RecordUpload;
		sent.push(records[0]!.repository);
		if (records[0]!.repository === "acme/moved") return Response.json({ rows: {} });
		// GitHub renamed it after this pass read its name, as a cached read would have.
		name = "moved";
		return Response.json({ error: "not admitted here" }, { status: 422 });
	}) as typeof fetch;
	rmSync(flushRequest(env));
	await sendPass(deps);
	expect(pending(env)).toHaveLength(1);
	expect(existsSync(flushRequest(env))).toBe(true);
	await sendPass(deps);
	expect(sent).toEqual(["acme/proj", "acme/moved"]);
	expect(pending(env)).toHaveLength(0);
});
