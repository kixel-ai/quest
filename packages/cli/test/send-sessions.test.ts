// The records the sender uploads for queued sessions, their sub-agents, and reviews.

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseUpload, type Routing } from "@kixel-ai/quest-core/record";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { agyHook } from "../src/quest/hooks/agy";
import { hook } from "../src/quest/hooks/dispatch";
import { reachBranch, readRole, saveRouting, saveStarted } from "../src/review/routing";
import { digest } from "../src/sys/user-config";
import { queue } from "../src/telemetry/queue";
import { HEARTBEAT_INTERVAL, heartbeat, sendPass } from "../src/telemetry/send";
import { claudeResumeLineage } from "../src/telemetry/session-logs";
import { type Session, TOKEN_MAX_TIMEOUT } from "../src/telemetry/sessions";
import { run, tempDir } from "./fixture";
import {
	checkout,
	ENDPOINT,
	forkOfAcme,
	home,
	pending,
	reached,
	sender,
	session,
	stopped,
	transcript,
	URL_,
} from "./send-fixture";

test.each([
	{ skippedLines: 1, deferredBytes: 0, tail: "{broken\n", problem: "a skipped line" },
	{ skippedLines: 0, deferredBytes: 19, tail: '{"type":"assistant"', problem: "an unfinished last line" },
	// The writer finished the line between token-max's snapshot and quest's look, so the file ends whole.
	{ skippedLines: 0, deferredBytes: 19, tail: '{"type":"assistant"}\n', problem: "a line finished after the scan" },
])("a child with $problem keeps its parent's stop queued", async ({ skippedLines, deferredBytes, tail }) => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const parent = session("s1", "quest/m0/a");
	const file = transcript();
	const prefix = readFileSync(file, "utf8");
	appendFileSync(file, tail);
	const child = session("child", "quest/m0/a", {
		parent: "s1",
		cwd: root,
		files: [file],
		complete: false,
		skippedLines,
		deferredBytes,
	});
	const first = sender(env, 200, [parent, child]);
	const before = pending(env);
	await sendPass(first.deps);
	expect(parseUpload(first.uploads[0]!.body).records.find((row) => row.session === "child")?.models[0]?.input).toBe(1);
	expect(pending(env)).toEqual(before);

	writeFileSync(file, `${prefix}{"type":"assistant"}\n`);
	const full = {
		...child,
		complete: true,
		skippedLines: 0,
		deferredBytes: 0,
		models: [{ ...child.models[0]!, input: 8 }],
	};
	const next = sender(env, 200, [parent, full]);
	await sendPass(next.deps);
	expect(parseUpload(next.uploads[0]!.body).records.find((row) => row.session === "child")?.models[0]?.input).toBe(8);
	expect(pending(env)).toEqual([]);
});

test("the sender settles a fully read session with unknown pricing", async () => {
	const env = home();
	const root = checkout();
	const stop = stopped(root);
	queue(stop, env);
	const read = session("s1", "quest/m0/a", { cost: 0, complete: false, files: [stop.transcript] });
	read.models = [{ ...read.models[0]!, model: "unknown-model", cost: 0, complete: false }];
	const { deps, uploads, clock } = sender(env, 200, [read]);
	// A complete line may have arrived while the scan ran. Its mtime cannot tell us whether
	// token-max reported a partial read or simply could not price the model.
	deps.sessions = async () => {
		appendFileSync(stop.transcript, '{"type":"summary"}\n');
		const changed = new Date(clock.now + 1);
		utimesSync(stop.transcript, changed, changed);
		return [read];
	};
	await sendPass(deps);
	expect(
		parseUpload(uploads[0]!.body).records.map(({ session, complete, models }) => ({
			session,
			complete,
			input: models[0]?.input,
		})),
	).toEqual([{ session: "s1", complete: false, input: 1 }]);
	expect(pending(env)).toEqual([]);
});

test("a permanently skipped line gets one retry without holding back other stops", async () => {
	const env = home();
	const root = checkout();
	const stop = stopped(root);
	queue(stop, env);
	const [broken] = pending(env);
	queue({ ...stop, session: "good" }, env);
	appendFileSync(stop.transcript, "{broken\n");
	const sessions = [
		session("s1", "quest/m0/a"),
		session("child", "quest/m0/a", {
			parent: "s1",
			cwd: root,
			complete: false,
			skippedLines: 1,
			files: [stop.transcript],
		}),
		session("good", "quest/m0/a"),
	];
	const first = sender(env, 200, sessions);
	await sendPass(first.deps);
	expect(pending(env)).toEqual([broken!]);
	const next = sender(env, 200, sessions);
	await sendPass(next.deps);
	expect(parseUpload(next.uploads[0]!.body).records.map((row) => row.session)).toEqual(["s1", "child"]);
	expect(pending(env)).toEqual([]);
	expect(readFileSync(join(env.XDG_STATE_HOME!, "quest", "records", "failure"), "utf8")).toContain(
		"claude session child was sent with unreadable transcript data after a retry",
	);
});

test("the sender posts each queued session with its sub-agents, from its transcript's start", async () => {
	const env = home();
	const root = checkout();
	expect(queue(stopped(root), env)).toEqual({ notices: [], queued: true });
	const sessions = [
		session("s1", "quest/m0/a"),
		session("sub", "quest/m0/a", { parent: "s1" }),
		session("other", "quest/m0/a"),
	];
	const { deps, uploads, windows, selections } = sender(env, 200, sessions);
	expect(await sendPass(deps)).toEqual([{ endpoint: ENDPOINT, repository: "acme/proj", records: 2, refused: false }]);
	expect(windows).toEqual([new Date("2026-11-06T10:00:00Z")]);
	expect(selections).toEqual([["s1"]]);
	expect(uploads).toHaveLength(1);
	expect(uploads[0]!.token).toBe("Bearer secret");
	const { records } = parseUpload(uploads[0]!.body);
	expect(records.map((r) => [r.session, r.pulls, reached(r), r.role, r.quest])).toEqual([
		["s1", [], ["acme/proj:quest/m0/a"], "implementing", "quest/m0/a.md"],
		["sub", [], ["acme/proj:quest/m0/a"], "implementing", "quest/m0/a.md"],
	]);
	expect(pending(env)).toEqual([]);
});

// Sanitized Claude Code prefixes. --resume --fork-session rewrites sessionId but keeps message UUIDs.
const originalUuid = "dd7688e0-439c-4b5f-9cbc-c199a23f6023";

test("the sender distinguishes same-start Claude sessions and preserves lineage across copied transcripts", async () => {
	const env = home();
	const root = checkout();
	const timestamp = "2026-11-06T10:00:00.000Z";
	const parallelUuid = "a9b20a84-baaf-4ccf-97a6-be3d85440756";
	const forkUuid = "bf11bd98-302f-48ea-ad3b-4d06c1cea8cf";
	const log = (sessionId: string, uuid: string, extra = {}) => {
		const path = join(root, `${sessionId}.jsonl`);
		const lines = [
			{ type: "queue-operation", sessionId, timestamp },
			{ type: "attachment", sessionId, uuid: "ce5e3f71-5c9f-4132-988d-9d9b34e157fb" },
			{ type: "user", sessionId, timestamp, uuid, ...extra },
			{ type: "assistant", sessionId, uuid: "b6bf39f6-2b23-4ce0-bf31-350c7cea5021" },
		];
		writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
		return path;
	};
	const original = log("original", originalUuid);
	const parallel = log("parallel", parallelUuid);
	const later = Date.parse(timestamp) + 1000;
	const forkedFrom = { sessionId: "original", messageUuid: originalUuid };
	const sessions = [
		session("original", "main", { files: [parallel, original] }),
		session("resumed", "main", { files: [log("resumed", originalUuid)] }),
		session("parallel", "main", { files: [parallel] }),
		session("fork", "main", { files: [log("fork", originalUuid)], start: later }),
		// Marked forks can assign new UUIDs and retain the source UUID only under forkedFrom.
		session("marked", "main", { files: [log("marked", forkUuid, { forkedFrom })], start: later }),
		session("sub", "main", { parent: "original", files: [original] }),
		session("thread", "main", { harness: "codex", files: [original] }),
	];
	for (const s of sessions)
		if (s.parent === null) queue({ cwd: root, harness: s.harness, session: s.id!, transcript: s.files.at(-1)! }, env);
	const { deps, uploads } = sender(env, 200, sessions);
	await sendPass(deps);
	const records = parseUpload(uploads[0]!.body).records;
	const byId = Object.fromEntries(records.map((row) => [row.session, row]));
	expect(byId.original).toMatchObject({ start: timestamp, resumeLineage: originalUuid, parent: null });
	expect(byId.resumed).toMatchObject({ start: timestamp, resumeLineage: originalUuid });
	expect(byId.parallel).toMatchObject({ start: timestamp, resumeLineage: parallelUuid });
	expect(byId.fork).toMatchObject({ start: new Date(later).toISOString(), resumeLineage: originalUuid });
	expect(byId.marked).toMatchObject({ start: new Date(later).toISOString(), resumeLineage: forkUuid });
	expect(byId.sub).toMatchObject({ parent: "original" });
	expect(byId.sub).not.toHaveProperty("resumeLineage");
	expect(byId.thread).toMatchObject({ harness: "codex" });
	expect(byId.thread).not.toHaveProperty("resumeLineage");
});

test("an unreadable Claude prefix never borrows a later turn's UUID or a remote host's path", () => {
	const path = join(tempDir(), "s.jsonl");
	const s = session("s", "main", { files: [path] });
	expect(claudeResumeLineage(s)).toBeUndefined();
	const reply = JSON.stringify({ type: "assistant", uuid: originalUuid });
	for (const prefix of ["{broken", "null", '{"type":"user"}', '{"type":"user","uuid":"not a UUID"}']) {
		writeFileSync(path, `${prefix}\n${reply}\n`);
		expect(claudeResumeLineage(s)).toBeUndefined();
	}
	for (const tail of [reply.slice(0, -1), reply]) {
		writeFileSync(path, tail);
		expect(claudeResumeLineage(s)).toBeUndefined();
	}
	// The metadata can span multiple reads. Damage after the message no longer matters.
	const metadata = JSON.stringify({ type: "attachment", content: "x".repeat(100_000) });
	writeFileSync(path, `${metadata}\n${reply}\n{broken`);
	expect(claudeResumeLineage(s)).toBe(originalUuid);
	expect(claudeResumeLineage({ ...s, host: "other" })).toBeUndefined();
});

test.each(["known", "deleted", "private"])("child-only exports match the window for a %s checkout", async (kind) => {
	const root = checkout();
	const cwd = join(tempDir(), "gone");
	const parent = session("parent", "quest/m0/a", {
		cwd,
		recorded: true,
		repositories: kind === "private" ? ["acme/proj", "me/proj"] : ["acme/proj"],
	});
	const tree = [
		session("s1", "main", { parent: "parent" }),
		session("sub", "main", { parent: "s1", cwd, repositories: kind === "known" ? ["acme/proj"] : null }),
	];
	const send = async (targeted: boolean) => {
		const env = home();
		queue(stopped(root), env);
		const pass = sender(env, 200, [parent, ...tree]);
		forkOfAcme(pass.deps, { fork: true, parent: false });
		const window = pass.deps.sessions;
		pass.deps.sessions = async (prices, since, selection) => {
			const all = await window(prices, since, selection);
			return targeted && selection?.roots.includes("s1") ? tree : all;
		};
		await sendPass(pass.deps);
		if (targeted) {
			expect(pass.selections).toEqual([["s1"], ["parent"]]);
			expect(pass.windows).toHaveLength(kind === "known" ? 2 : 3);
		}
		return parseUpload(pass.uploads[0]!.body).records;
	};
	const expected = await send(false);
	expect(expected.map((r) => r.session)).toEqual(kind === "private" ? ["s1"] : ["s1", "sub"]);
	for (const record of expected)
		expect(record).toMatchObject({
			repository: "acme/proj",
			role: "implementing",
			rulesVersion: "dev",
		});
	expect(await send(true)).toEqual(expected);
});

test("targeted ancestors supply the grandparent's role even across overlapping descendant results", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	const child = session("s1", "main", { parent: "parent" });
	const parent = session("parent", "main", { parent: "grandparent" });
	const grandparent = session("grandparent", "main", { review: true });
	const pass = sender(env, 200, [child, parent, grandparent]);
	const read = pass.deps.sessions;
	pass.deps.sessions = async (prices, since, selection) => {
		const all = await read(prices, since, selection);
		if (selection?.roots.includes("s1")) return [child];
		if (selection?.roots.includes("parent")) return [parent, child];
		return all;
	};
	await sendPass(pass.deps);
	expect(pass.selections).toEqual([["s1"], ["parent"], ["grandparent"]]);
	expect(pass.windows).toEqual(Array(3).fill(new Date(child.start)));
	expect(parseUpload(pass.uploads[0]!.body).records).toMatchObject([{ session: "s1", role: "reviewing" }]);
});

test("a cycle and an absent parent each stop at one targeted lookup", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	queue({ ...stopped(root), session: "s2" }, env);
	const roots = [session("s1", "main", { parent: "cycle" }), session("s2", "main", { parent: "absent" })];
	const pass = sender(env, 200, roots);
	const read = pass.deps.sessions;
	pass.deps.sessions = async (prices, since, selection) => {
		const initial = await read(prices, since, selection);
		return selection?.roots.includes("s1") ? initial : [session("cycle", "main", { parent: "s1" })];
	};
	await sendPass(pass.deps);
	expect(pass.selections.map((ids) => [...ids].sort())).toEqual([
		["s1", "s2"],
		["absent", "cycle"],
	]);
	expect(pass.windows).toHaveLength(2);
	expect(pending(env)).toEqual([]);
});

test("a lineage that keeps naming new parents stops after four targeted rounds", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	const pass = sender(env, 200, []);
	const read = pass.deps.sessions;
	pass.deps.sessions = async (prices, since, selection) => {
		await read(prices, since, selection);
		const id = selection?.roots[0];
		if (!id || pass.windows.length > 5) throw new Error("unbounded lookup");
		return [session(id, "main", { parent: `s${pass.windows.length + 1}` })];
	};
	await sendPass(pass.deps);
	expect(pass.selections).toEqual([["s1"], ["s2"], ["s3"], ["s4"], ["s5"]]);
	expect(pending(env)).toEqual([]);
});

test("a gate run owned by another harness stays off the queued session", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	const outer = session("s1", "main");
	const inner = session("thread", "main", { harness: "codex", start: outer.start + 1000 });
	const pass = sender(env, 200, [outer, inner]);
	const read = pass.deps.sessions;
	pass.deps.sessions = async (prices, since, selection) => {
		await read(prices, since, selection);
		return selection?.roots.includes("s1") ? [outer] : [inner];
	};
	pass.deps.waits = () => [
		{
			kind: "gate",
			command: "just check",
			directory: "/w",
			admitted: null,
			cpu: null,
			start: "2026-11-06T10:02:00.000Z",
			end: "2026-11-06T10:03:00.000Z",
			sessions: [
				{ harness: "claude", session: "s1" },
				{ harness: "codex", session: "thread" },
			],
		},
	];
	await sendPass(pass.deps);
	expect(pass.selections).toEqual([["s1"], ["thread"]]);
	expect(pass.windows).toHaveLength(2);
	expect(parseUpload(pass.uploads[0]!.body).records.map((r) => r.gated)).toEqual([[]]);
});

test("a child in a deleted checkout borrows its repository from outside the targeted tree", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const cwd = join(tempDir(), "gone");
	const tree = [session("s1", "quest/m0/a"), session("child", "quest/m0/a", { parent: "s1", cwd, repositories: null })];
	const pass = sender(env, 200, [...tree, session("other", "main", { cwd, recorded: true })]);
	const window = pass.deps.sessions;
	pass.deps.sessions = async (prices, since, only) => {
		const all = await window(prices, since, only);
		return only ? tree : all;
	};
	await sendPass(pass.deps);
	expect(pass.selections).toEqual([["s1"]]);
	expect(pass.windows).toHaveLength(2);
	expect(parseUpload(pass.uploads[0]!.body).records.map((r) => r.session)).toEqual(["s1", "child"]);
});

test("a deleted queued child falls back when its context parent cannot identify the checkout", async () => {
	const env = home();
	const root = checkout();
	const cwd = join(tempDir(), "deleted");
	queue({ ...stopped(root), session: "child" }, env);
	const child = session("child", "quest/m0/a", { parent: "parent", cwd, repositories: null });
	const parent = session("parent", "main", { cwd, repositories: null });
	const mate = session("mate", "quest/m0/a", { cwd, recorded: true, repositories: ["acme/proj"] });
	const pass = sender(env, 200, [child, parent, mate]);
	const read = pass.deps.sessions;
	pass.deps.sessions = async (prices, since, only) => {
		const all = await read(prices, since, only);
		if (only?.roots.includes("child")) return [child];
		if (only?.roots.includes("parent")) return [parent];
		return all;
	};
	await sendPass(pass.deps);
	expect(pass.selections).toEqual([["child"], ["parent"]]);
	expect(pass.windows).toHaveLength(3);
	expect(parseUpload(pass.uploads[0]!.body).records.map((r) => r.session)).toEqual(["child"]);
});

test("a session `quest review` queued is sent on the PR it recorded on, as the role it played", async () => {
	const env = home();
	const root = checkout();
	const start = Date.parse("2026-11-06T10:00:00Z");
	const reviewed = (session: string, pull: string | null, branch: string, role: "advising" | "reviewing") =>
		queue({ harness: "claude", session, cwd: root, start, pull, branch, role }, env);
	// Resumed after its PR opened, so only its later queue names the PR, whichever pending file is read last.
	reviewed("cls", null, "fix/y", "advising");
	reviewed("cls", "https://github.com/acme/proj/pull/8", "fix/y", "advising");
	reviewed("cls", null, "fix/y", "advising");
	// Reviewed before its PR opens, so its round pins its branch alone.
	reviewed("early", null, "feature/z", "reviewing");
	// Its round recorded on another repository's PR.
	reviewed("elsewhere", "https://github.com/other/proj/pull/7", "quest/m0/a", "reviewing");
	const sessions = [
		// The runner's review checkout names its own branch, and a detached one names none.
		session("cls", "x", { branches: [], cwd: root }),
		session("aside", "quest/m0/a", { parent: "cls", cwd: root }),
		session("early", "kix-review/2"),
		session("elsewhere", "kix-review/4"),
	];
	const { deps, uploads } = sender(env, 200, sessions);
	await sendPass(deps);
	expect(
		parseUpload(uploads[0]!.body).records.map((r) => [
			r.session,
			r.pulls,
			r.role,
			r.roleExplicit,
			r.branch,
			reached(r),
		]),
	).toEqual([
		["cls", [8], "advising", true, "fix/y", []],
		// Kixel Quest gives it the review's PR, whatever its checkout heads.
		["aside", [], "advising", false, "quest/m0/a", ["acme/proj:quest/m0/a"]],
		["early", [], "reviewing", true, "feature/z", ["acme/proj:feature/z", "acme/proj:kix-review/2"]],
		["elsewhere", [], "reviewing", true, "quest/m0/a", ["acme/proj:kix-review/4"]],
	]);
});

test("a review on no PR is sent on its branch in the fork its checkout pushes to", async () => {
	const env = home();
	const root = checkout();
	execFileSync("git", ["-C", root, "remote", "set-url", "--push", "origin", "https://github.com/me/proj.git"]);
	const start = Date.parse("2026-11-06T10:00:00Z");
	queue({ harness: "claude", session: "rev", cwd: root, start, pull: null, branch: "fix/y", role: "reviewing" }, env);
	const { deps, uploads } = sender(env, 200, [session("rev", "fix/y")]);
	forkOfAcme(deps);
	await sendPass(deps);
	expect(parseUpload(uploads[0]!.body).records.map(reached)).toEqual([["me/proj:fix/y"]]);
});

test("a session whose checkout is deleted names the repository and branch it started on", async () => {
	// Whether the fork a sub-agent's origin pushed to is private, of this public repository.
	for (const fork of [false, true]) {
		const env = home();
		const root = checkout();
		execFileSync("git", ["-C", root, "symbolic-ref", "HEAD", "refs/heads/fix/y"]);
		// s2's start names the repository's former name, which GitHub now serves as acme/proj.
		saveStarted(env, "claude", "s2", {
			origin: "old/proj",
			repositories: ["old/proj"],
			branch: "fix/y",
			transcript: transcript(),
		});
		for (const id of ["s1"])
			hook(
				{
					hook_event_name: "SessionStart",
					cwd: root,
					session_id: id,
					source: "startup",
					transcript_path: transcript(),
				},
				{ env },
			);
		for (const id of ["s1", "s2", "s3"]) queue({ ...stopped(root), session: id }, env);
		rmSync(root, { recursive: true });
		// token-max resolves no repository for a deleted checkout.
		const gone = { cwd: root, repositories: null, files: [transcript()] };
		const sessions = [
			// Its transcript names the branch it moved to; its start names the repository.
			session("s1", "fix/x", gone),
			// Its transcript names no branch, so it is sent on the one it started on.
			session("s2", "fix/y", { ...gone, branches: [] }),
			// It started before Quest's hooks kept starts, in a folder no other session's start names.
			session("s3", "fix/x", { ...gone, cwd: join(root, "elsewhere") }),
			// Its parent's sub-agent in the same deleted folder, which no stop names, goes with it.
			session("sub", "HEAD", { ...gone, parent: "s1" }),
			// A sub-agent in a deleted checkout of its own, whose origin pushes to a fork, goes by the origin it fetched from.
			session("pushedToFork", "fix/x", { ...gone, parent: "s1", cwd: join(root, "isolated") }),
			// One there with no start of its own borrows only the origin that one fetched from, not the fork it pushed to.
			session("borrower", "fix/x", { ...gone, parent: "s1", cwd: join(root, "isolated") }),
			// One whose origin fetched from a mirror off GitHub has no origin to route by, as its live checkout had none.
			session("mirrored", "fix/x", { ...gone, parent: "s1", cwd: join(root, "mirrored") }),
		];
		saveStarted(env, "claude", "pushedToFork", {
			origin: "acme/proj",
			repositories: ["acme/proj", "me/proj"],
			branch: "fix/x",
			transcript: transcript(),
		});
		saveStarted(env, "claude", "mirrored", {
			origin: null,
			repositories: ["acme/proj"],
			branch: "fix/x",
			transcript: transcript(),
		});
		const { deps, uploads } = sender(env, 200, sessions);
		forkOfAcme(deps, { fork, parent: false });
		await sendPass(deps);
		expect(parseUpload(uploads[0]!.body).records.map((r) => [r.session, r.branch, reached(r)])).toEqual([
			["s1", "fix/x", ["acme/proj:fix/x", "acme/proj:fix/y"]],
			["s2", "fix/y", ["acme/proj:fix/y"]],
			["s3", "fix/x", []],
			["sub", "HEAD", ["acme/proj:HEAD"]],
			// A private fork of this public repository keeps its sub-agent's session to itself.
			...(fork
				? []
				: [
						["pushedToFork", "fix/x", ["acme/proj:fix/x", "me/proj:fix/x"]],
						["borrower", "fix/x", ["acme/proj:fix/x"]],
					]),
		]);
	}
});

test("a session that took a PR names it on its branch", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	saveStarted(env, "claude", "s1", {
		origin: "acme/proj",
		repositories: ["acme/proj"],
		branch: "main",
		transcript: transcript(),
	});
	const at = Date.parse("2026-11-06T10:10:00Z");
	reachBranch(env, "claude", "s1", "patch-1", at, "https://github.com/Acme/proj/pull/40");
	const { deps, uploads } = sender(env, 200, [session("s1", "main", { files: [transcript()] })]);
	await sendPass(deps);
	expect(parseUpload(uploads[0]!.body).records.map((r) => [r.session, reached(r)])).toEqual([
		["s1", ["acme/proj:main", "acme/proj:patch-1#40"]],
	]);
});

test("a sub-agent is sent only where its own checkout routes it", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const other = checkout();
	execFileSync("git", ["-C", other, "remote", "set-url", "origin", "https://github.com/acme/fork.git"]);
	const borrowed = checkout();
	// A checkout of this origin that pushes to a private fork of it, as a security advisory's does.
	const advisory = checkout();
	execFileSync("git", ["-C", advisory, "remote", "set-url", "--push", "origin", "https://github.com/me/proj.git"]);
	for (const target of ["me/proj", "unreadable/proj"])
		saveStarted(env, "claude", target.split("/")[0]!, {
			origin: "acme/proj",
			repositories: ["acme/proj", target],
			branch: "fix/x",
			transcript: transcript(),
		});
	const sessions = [
		session("s1", "quest/m0/a"),
		session("me", "fix/x", {
			parent: "s1",
			cwd: join(root, "deleted", "nested"),
		}),
		session("unreadable", "fix/x", {
			parent: "s1",
			cwd: join(root, "deleted", "unreadable"),
		}),
		session("recorded", "fix/x", {
			parent: "s1",
			cwd: root,
			recorded: true,
			repositories: ["acme/proj", "me/proj"],
		}),
		session("advisory", "quest/m0/a", { parent: "s1", cwd: advisory }),
		// Live checkouts: this one, another of the same origin, and another origin's.
		session("here", "quest/m0/a", { parent: "s1", cwd: root }),
		session("twin", "quest/m0/a", { parent: "s1", cwd: checkout() }),
		// A live checkout that token-max resolved nothing for, whose folder another repository's session used.
		session("borrowed", "quest/m0/a", { parent: "s1", cwd: borrowed, repositories: null }),
		session("stranger", "main", { cwd: borrowed, repositories: ["acme/other"] }),
		// A deleted folder routes by the checkout still holding its nearest existing parent.
		session("hereGone", "quest/m0/a", { parent: "s1", cwd: join(root, "deleted", "sub") }),
		// A deleted nested clone of another repository, inside this checkout.
		session("nestedGone", "main", {
			parent: "s1",
			cwd: join(root, "vendor", "other"),
			repositories: ["acme/other"],
		}),
		session("fork", "quest/m0/a", { parent: "s1", cwd: other, repositories: ["acme/fork", "acme/proj"] }),
		// Deleted checkouts: every repository known for the folder must be this one's, and one must be known.
		session("gone", "quest/m0/a", { parent: "s1" }),
		session("goneFork", "quest/m0/a", { parent: "s1", cwd: "/fork", repositories: ["acme/fork", "acme/proj"] }),
		session("unknown", "quest/m0/a", { parent: "s1", cwd: "/unknown", repositories: null }),
	];
	const { deps, uploads } = sender(env, 200, sessions);
	forkOfAcme(deps, { fork: true, parent: false });
	await sendPass(deps);
	expect(parseUpload(uploads[0]!.body).records.map((r) => r.session)).toEqual([
		"s1",
		"here",
		"twin",
		"borrowed",
		"hereGone",
		"gone",
	]);
});

test("an Antigravity conversation its hooks kept is sent on its branch from token-max's record", async () => {
	const env = home();
	const root = checkout();
	execFileSync("git", [
		"-C",
		root,
		"-c",
		"user.name=t",
		"-c",
		"user.email=t@t",
		"commit",
		"-q",
		"--allow-empty",
		"-m",
		"base",
	]);
	execFileSync("git", ["-C", root, "checkout", "-q", "-b", "t3code/start"]);
	const logs = join(tempDir(), "brain", "c1", ".system_generated", "logs");
	mkdirSync(logs, { recursive: true });
	const path = join(logs, "transcript.jsonl");
	writeFileSync(
		path,
		`${JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-11-06T10:00:00Z" })}\n`,
	);
	// The fields agy 1.5.27 documents for every hook event.
	const event = (hookEventName: string, conversationId = "c1") =>
		agyHook(
			JSON.stringify({ conversationId, workspacePaths: [root], transcriptPath: path, hookEventName, cwd: root }),
			env,
		);
	expect(JSON.parse(event("SessionStart")).injectSteps).toHaveLength(1);
	execFileSync("git", ["-C", root, "checkout", "-q", "-b", "quest/m0/a"]);
	expect(event("Stop")).toBe("");
	// A native subagent is a conversation of its own, with hooks of its own.
	expect(JSON.parse(event("SessionStart", "child")).injectSteps).toHaveLength(1);
	expect(event("Stop", "child")).toBe("");
	const routing: Routing = {
		size: "L",
		picked: { harness: "agy", model: "gemini-4-neon", effort: "high" },
		arm: "B",
		cohort: "l-backup-writer",
		passed: [],
	};
	saveRouting(env, "agy", "c1", routing);
	// token-max 0.1.1 names no branch or repository for an Antigravity conversation, so its kept start places it.
	const agy = (id: string, extra: Partial<Session> = {}) =>
		session(id, "unused", { harness: "agy", repositories: null, branches: [], cwd: root, files: [path], ...extra });
	const unpriced = {
		model: "gemini-9",
		effort: "high",
		input: 1,
		cacheWrite: 0,
		cacheRead: 0,
		output: 1,
		cost: 0,
		complete: false,
	};
	const { deps, uploads } = sender(env, 200, [
		agy("c1", { cost: 7 }),
		agy("child", { parent: "c1", models: [unpriced], cost: 0, complete: false }),
	]);
	await sendPass(deps);
	const records = parseUpload(uploads[0]!.body).records;
	expect(records.map((r) => [r.harness, r.session, reached(r), r.branch, r.cost, r.complete, r.routing])).toEqual([
		["agy", "c1", ["acme/proj:quest/m0/a", "acme/proj:t3code/start"], "quest/m0/a", 7, true, routing],
		// A model token-max cannot price leaves the child's cost a lower bound.
		["agy", "child", ["acme/proj:quest/m0/a"], "quest/m0/a", 0, false, null],
	]);
});

test.each([
	{
		flags: ["--passed", "codex/gpt-6.2-sol/xhigh=logged-out", "--passed", "agy/gemini-4-neon/high=missing"],
		arm: null,
		cohort: null,
		passed: [
			{ harness: "codex", model: "gpt-6.2-sol", effort: "xhigh", reason: "logged-out" },
			{ harness: "agy", model: "gemini-4-neon", effort: "high", reason: "missing" },
		],
	},
	{
		flags: ["--arm", "B", "--cohort", "m-writer-effort"],
		arm: "B",
		cohort: "m-writer-effort",
		experiments: { "m-writer-effort": "B" },
		passed: [],
	},
] satisfies ({ flags: string[] } & Pick<Routing, "arm" | "cohort" | "passed" | "experiments">)[])(
	"a delegated child records its brief's routing and the sender attaches it to that child's record",
	async ({ flags, ...assignment }) => {
		const env = home();
		const cwd = checkout();
		const routing: Routing = {
			size: "M",
			picked: { harness: "claude", model: "claude-opus-5-5", effort: "medium" },
			...assignment,
		};
		const brief = [
			"--root",
			cwd,
			"records",
			"route",
			"--size",
			"M",
			"--harness",
			"claude",
			"--model",
			"claude-opus-5-5",
			"--effort",
			"medium",
		];
		stubEnv("XDG_STATE_HOME", env.XDG_STATE_HOME);
		stubEnv("CODEX_THREAD_ID", "coordinator");
		stubEnv("CLAUDE_CODE_SESSION_ID", undefined);
		try {
			expect((await run(...brief, ...flags)).stderr).toContain("this session runs in codex, not claude");
			stubEnv("CLAUDE_CODE_SESSION_ID", "s1");
			const unbound = await run(...brief, ...flags);
			expect(unbound.code).toBe(2);
			expect(unbound.stderr).toContain("with the Quest hook installed");
			expect(await run(...brief, ...flags, "--claude-session", "sub")).toEqual({ code: 0, stdout: "", stderr: "" });
			const invalid = await run(...brief, "--arm", "A", "--claude-session", "sub");
			expect(invalid.code).toBe(2);
			expect(invalid.stderr).toContain("holds an arm or a cohort alone");
		} finally {
			unstubAllEnvs();
		}
		queue(stopped(cwd), env);
		const { deps, uploads } = sender(env, 200, [
			session("s1", "quest/m0/a"),
			session("sub", "quest/m0/a", { parent: "s1" }),
		]);
		await sendPass(deps);
		const records = parseUpload(uploads[0]!.body).records;

		expect(Object.fromEntries(records.map((r) => [r.session, r.routing]))).toEqual({ s1: null, sub: routing });
		const ingest = {
			...home(),
			QUEST_INGEST_URL: URL_,
			QUEST_INGEST_TOKEN: "static",
			XDG_STATE_HOME: env.XDG_STATE_HOME,
		};
		queue(stopped(cwd), ingest);
		const pass = sender(ingest, 200, [session("s1", "quest/m0/a"), session("sub", "quest/m0/a", { parent: "s1" })]);
		await sendPass(pass.deps);
		const [sent] = pass.uploads;
		expect(parseUpload(sent!.body).records.find((r) => r.session === "sub")?.routing).toEqual(routing);
	},
);

test("a session's recorded role, with or without a routing, is the one its record carries", async () => {
	const env = home();
	const cwd = checkout();
	const route = (...flags: string[]) => run("--root", cwd, "records", "route", ...flags);
	const routing = ["--size", "M", "--harness", "claude", "--model", "claude-opus-5-5", "--effort", "medium"];
	stubEnv("XDG_STATE_HOME", env.XDG_STATE_HOME);
	stubEnv("ANTIGRAVITY_CONVERSATION_ID", undefined);
	stubEnv("CLAUDE_CODE_SESSION_ID", undefined);
	stubEnv("CODEX_THREAD_ID", undefined);
	try {
		expect((await route("--role", "planning")).stderr).toContain("the environment names no agent session");
		stubEnv("CLAUDE_CODE_SESSION_ID", "s1");
		expect((await route("--role", "planning")).stderr).toContain("with the Quest hook installed");
		// Its hook names a Claude Code session even where a Codex one started it.
		stubEnv("CODEX_THREAD_ID", "outer");
		expect((await route("--role", "planning")).stderr).toContain("sessions of claude and codex");
		for (const flags of [
			["--role", "coordinating", "--claude-session", "s1"],
			[...routing, "--role", "iterating", "--claude-session", "sub"],
			[...routing, "--claude-session", "plain"],
		])
			expect(await route(...flags)).toEqual({ code: 0, stdout: "", stderr: "" });
		for (const flags of [[], ["--size", "M"], ["--role", "planning", "--size", "M"], ["--role", "breaking"]])
			expect((await route(...flags, "--claude-session", "s1")).code).toBe(2);
		stubEnv("CLAUDE_CODE_SESSION_ID", undefined);
		stubEnv("CODEX_THREAD_ID", undefined);
		stubEnv("ANTIGRAVITY_CONVERSATION_ID", "c1");
		expect((await route("--role", "reviewing")).code).toBe(0);
		expect(readRole(env, "agy", "c1")).toBe("reviewing");
	} finally {
		unstubAllEnvs();
	}
	queue(stopped(cwd), env);
	const tree = ["sub", "plain"].map((id) => session(id, "quest/m0/a", { parent: "s1" }));
	const { deps, uploads } = sender(env, 200, [session("s1", "main"), ...tree]);
	await sendPass(deps);
	const records = parseUpload(uploads[0]!.body).records;
	expect(Object.fromEntries(records.map((r) => [r.session, [r.role, r.routing?.size ?? null]]))).toEqual({
		s1: ["coordinating", null],
		sub: ["iterating", "M"],
		plain: ["implementing", "M"],
	});
});

test("the sender's hourly heartbeat names each session it saw end, once, and beats with none", async () => {
	const env = home();
	const root = checkout();
	const { deps, beats, beat, clock } = sender(env, 200, [session("s1", "quest/m0/a"), session("s2", "quest/m0/a")]);
	// Nothing ended yet still beats, so a quiet host shows it runs.
	expect(await heartbeat(deps)).toEqual([{ endpoint: `${URL_}/ingest/heartbeats`, ended: 0 }]);
	queue(stopped(root), env);
	await sendPass(deps);
	// Within the hour, the sessions wait for the next beat.
	expect(await heartbeat(deps)).toEqual([]);
	clock.now += HEARTBEAT_INTERVAL;
	expect(await heartbeat(deps)).toEqual([{ endpoint: `${URL_}/ingest/heartbeats`, ended: 1 }]);
	expect(beats.map((b) => b.body.ended)).toEqual([[], [{ repository: "acme/proj", harness: "claude", session: "s1" }]]);
	expect(beats[1]!.token).toBe("Bearer secret");

	// A session is named even when its record fails to upload, so records a host stops delivering show as lost. A
	// failed beat keeps its sessions for the next, which a session stopping twice joins once.
	queue({ ...stopped(root), session: "s2" }, env);
	queue({ ...stopped(root), session: "s2" }, env);
	const failing = sender(env, 500, [session("s2", "quest/m0/a")]);
	await expect(sendPass(failing.deps)).rejects.toThrow("answered 500");
	// A session stopping while its group backs off is named too, under the repository last found served.
	queue({ ...stopped(root), session: "s3" }, env);
	expect(await sendPass(failing.deps)).toEqual([]);
	clock.now += HEARTBEAT_INTERVAL;
	beat.status = 500;
	await expect(heartbeat(deps)).rejects.toThrow(`${URL_}/ingest/heartbeats answered 500`);
	beat.status = 200;
	expect(await heartbeat(deps)).toEqual([{ endpoint: `${URL_}/ingest/heartbeats`, ended: 2 }]);
	expect(beats.at(-1)!.body.ended).toEqual([
		{ repository: "acme/proj", harness: "claude", session: "s2" },
		{ repository: "acme/proj", harness: "claude", session: "s3" },
	]);
	queue({ ...stopped(root), session: "s4" }, env);
	await sendPass(deps);
	clock.now += HEARTBEAT_INTERVAL;
	beat.status = 413;
	await expect(heartbeat(deps)).rejects.toThrow(`${URL_}/ingest/heartbeats refused the heartbeat (413)`);
	beat.status = 200;
	expect(await heartbeat(deps)).toEqual([]);

	// A refused token is said, as a refused upload is, and sends no more heartbeats, or records.
	clock.now += HEARTBEAT_INTERVAL;
	beat.status = 401;
	await expect(heartbeat(deps)).rejects.toThrow(`${URL_}/ingest refused this host's token (401)`);
	clock.now += HEARTBEAT_INTERVAL;
	const sent = beats.length;
	expect(await heartbeat(deps)).toEqual([]);
	expect(beats).toHaveLength(sent);
});

test("a session ending during a heartbeat remains for the next beat", async () => {
	const env = home();
	const root = checkout();
	const first = session("s1", "quest/m0/a");
	const second = session("s2", "quest/m0/a");
	const sent = sender(env, 200, [first, second]);
	queue({ ...stopped(root), session: "s1" }, env);
	await sendPass(sent.deps);
	sent.clock.now += HEARTBEAT_INTERVAL;
	let entered!: () => void;
	const started = new Promise<void>((resolve) => (entered = resolve));
	let unblock!: () => void;
	const blocked = new Promise<void>((resolve) => (unblock = resolve));
	const fetch = sent.deps.fetch;
	sent.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		if (String(input) === `${URL_}/ingest/heartbeats`) {
			entered();
			await blocked;
		}
		return fetch(input, init);
	}) as typeof fetch;
	const inFlight = heartbeat(sent.deps);
	await started;
	queue({ ...stopped(root), session: "s2" }, env);
	await sendPass(sent.deps);
	unblock();
	await inFlight;
	sent.clock.now += HEARTBEAT_INTERVAL;
	await heartbeat(sent.deps);
	expect(sent.beats.at(-1)!.body.ended).toEqual([{ repository: "acme/proj", harness: "claude", session: "s2" }]);
});

test("records carry the quest version their stop queued, sub-agents their nearest ancestor's", async () => {
	const env = home();
	env.QUEST_INGEST_URL = URL_;
	env.QUEST_INGEST_TOKEN = "static";
	const root = checkout();
	queue(stopped(root), env);
	// A stop an older quest queued, which recorded no version, from a sub-agent whose parent's stop names one.
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "pending");
	const before = new Set(pending(env));
	queue({ ...stopped(root), session: "old" }, env);
	const file = join(dir, pending(env).find((name) => !before.has(name))!);
	const { rules: _rules, ...older } = JSON.parse(readFileSync(file, "utf8"));
	writeFileSync(file, JSON.stringify(older));
	const sessions = [
		session("s1", "quest/m0/a"),
		session("child", "quest/m0/a", { parent: "s1", cwd: root }),
		session("grandchild", "quest/m0/a", { parent: "child", cwd: root }),
		session("old", "quest/m0/a", { parent: "s1", cwd: root }),
	];
	const versions = (body: unknown) =>
		Object.fromEntries(parseUpload(body).records.map((r) => [r.session, r.rulesVersion]));

	const { deps } = sender(env, 200, sessions);
	const worker = deps.fetch;
	const posted: unknown[] = [];
	deps.fetch = (async (input, init) => {
		if (!String(input).endsWith("/ingest/records")) return worker(input, init);
		posted.push(JSON.parse(String(init?.body)));
		return Response.json({ rows: {} });
	}) as typeof fetch;
	await sendPass(deps);
	expect(posted.map(versions)).toEqual([{ s1: "dev", child: "dev", grandchild: "dev", old: "unknown" }]);
});

test.each([
	["distinct ingest origins", "https://staging.example", "https://ingest.example"],
	["missing ingest settings", URL_, undefined],
])("records wait across %s, and the flush says so once", async (_mode, from, to) => {
	const env = home(null);
	const root = checkout();
	const hooks = { ...env, QUEST_INGEST_URL: from, QUEST_INGEST_TOKEN: from ? "hook-token" : undefined };
	if (to) {
		env.QUEST_INGEST_URL = to;
		env.QUEST_INGEST_TOKEN = "sender-token";
	}
	expect(queue(stopped(root), hooks).queued).toBe(true);
	const before = pending(env);
	const { deps, windows } = sender(env, 200, [session("s1", "quest/m0/a")]);
	const requests: string[] = [];
	deps.fetch = (async (input) => {
		requests.push(String(input));
		return Response.json({});
	}) as typeof fetch;
	const said = () => queue(stopped(root), hooks).notices;
	expect(await sendPass(deps)).toEqual([]);
	expect(pending(env)).toEqual(before);
	expect(said()).toEqual([
		expect.stringContaining(
			`session records queued for ${from ? `${from}/ingest` : URL_} wait, since this flush posts to ${to ? `${to}/ingest` : "no ingest server"}`,
		),
	]);
	// A later pass keeps the notice while they wait, which the stop hook does not repeat.
	const waiting = pending(env);
	expect(await sendPass(deps)).toEqual([]);
	expect(pending(env)).toEqual(waiting);
	expect(said()).toEqual([]);
	expect(requests).toEqual([]);
	expect(windows).toEqual([]);
});

test("malformed heartbeat files are moved aside and said, and the rest still beats", async () => {
	const env = home();
	const root = checkout();
	const sent = sender(env, 200, [session("s1", "quest/m0/a")]);
	await heartbeat(sent.deps);
	queue(stopped(root), env);
	await sendPass(sent.deps);
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "heartbeat", digest(`${URL_}/ingest`));
	const [good] = readdirSync(join(dir, "ended"));
	const broken = {
		"cut.json": '{"repos',
		"empty.json": "",
		"shape.json": '{"harness":"claude"}',
		// A session under another's name would be sent twice and never removed.
		"copy.json": readFileSync(join(dir, "ended", good!), "utf8"),
	};
	for (const [name, text] of Object.entries(broken)) writeFileSync(join(dir, "ended", name), text);
	writeFileSync(join(dir, "last.json"), '{"last":');
	// Without a readable last beat the next is due at once.
	expect(await heartbeat(sent.deps)).toEqual([{ endpoint: `${URL_}/ingest/heartbeats`, ended: 1 }]);
	expect(sent.beats.at(-1)!.body.ended.map((e) => e.session)).toEqual(["s1"]);
	for (const [name, text] of Object.entries(broken))
		expect(readFileSync(join(dir, "ended", "corrupt", name), "utf8")).toBe(text);
	expect(readFileSync(join(dir, "corrupt", "last.json"), "utf8")).toBe('{"last":');
	const [notice] = queue(stopped(root), env).notices;
	for (const name of ["last.json", ...Object.keys(broken)]) expect(notice).toContain(name);
	expect(await heartbeat(sent.deps)).toEqual([]);
	sent.clock.now += HEARTBEAT_INTERVAL;
	expect(await heartbeat(sent.deps)).toEqual([{ endpoint: `${URL_}/ingest/heartbeats`, ended: 0 }]);
});

test("narrow windows run first and the last healthy group can spend the rest of the scan budget", async () => {
	const env = home();
	const root = checkout();
	const other = checkout();
	execFileSync("git", ["-C", other, "remote", "set-url", "origin", "https://github.com/acme/other.git"]);
	queue(stopped(root), env);
	const recent = Date.parse("2026-11-06T11:00:00Z");
	queue({ harness: "claude", session: "recent", cwd: other, start: recent, branch: "main", pull: null }, env);
	const slow = session("s1", "main");
	const fast = session("recent", "main", { repositories: ["acme/other"], start: recent });
	const pass = sender(env, 200, [], undefined, ["acme/proj", "acme/other"]);
	const scans: unknown[] = [];
	const waits: number[] = [];
	pass.deps.waits = (since) => {
		waits.push(since);
		return [];
	};
	pass.deps.sessions = async (_, since, only, options) => {
		const timeout = options!.timeout!;
		scans.push([only?.roots, since.getTime(), timeout]);
		const quick = only?.roots[0] === "recent";
		const elapsed = quick ? 1000 : 7 * 60_000;
		if (elapsed > timeout) throw new Error("healthy scan timed out");
		pass.clock.now += elapsed;
		return [quick ? fast : slow];
	};
	await sendPass(pass.deps);
	expect(scans).toEqual([
		[["recent"], recent, TOKEN_MAX_TIMEOUT / 2],
		[["s1"], slow.start, TOKEN_MAX_TIMEOUT - 1000],
	]);
	expect(waits).toEqual([recent, slow.start]);
	expect(pass.uploads.map((u) => parseUpload(u.body).repositoryId)).toEqual([1002, 1001]);
	expect(pending(env)).toEqual([]);
});
