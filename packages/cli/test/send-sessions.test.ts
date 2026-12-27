// The records the sender uploads for queued sessions, their sub-agents, and reviews.

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseUpload, type Routing } from "@kixel-ai/quest-core/record";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { agyHook } from "../src/quest/hooks/agy";
import { readRole, saveRouting, saveStarted } from "../src/review/routing";
import { type Pending, queue } from "../src/telemetry/queue";
import { HEARTBEAT_INTERVAL, heartbeat, sendPass } from "../src/telemetry/send";
import { claudeResumeLineage } from "../src/telemetry/session-logs";
import type { Session } from "../src/telemetry/sessions";
import { run, tempDir } from "./fixture";
import {
	checkout,
	ENDPOINT,
	forkOfAcme,
	home,
	opened,
	pending,
	remembered,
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
	deps.sessions = () => {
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
	expect(records.map((r) => [r.session, r.pulls, r.role, r.quest])).toEqual([
		["s1", [7], "implementing", "quest/m0/a.md"],
		["sub", [7], "implementing", "quest/m0/a.md"],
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
		pass.deps.sessions = (since, selection) => (targeted && selection ? tree : window(since));
		await sendPass(pass.deps);
		return parseUpload(pass.uploads[0]!.body).records;
	};
	const expected = await send(false);
	expect(expected.map((r) => r.session)).toEqual(kind === "private" ? ["s1"] : ["s1", "sub"]);
	for (const record of expected)
		expect(record).toMatchObject({
			repository: "acme/proj",
			pulls: [7],
			role: "implementing",
			rulesVersion: "dev",
		});
	expect(await send(true)).toEqual(expected);
});

test("a gate run owned by another harness stays off the queued session", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	const outer = session("s1", "main");
	const inner = session("thread", "main", { harness: "codex", start: outer.start + 1000 });
	const pass = sender(env, 200, [outer, inner]);
	pass.deps.sessions = (_, selection) => (selection && !selection.roots.includes("thread") ? [outer] : [outer, inner]);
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
	pass.deps.sessions = (since, only) => (only ? tree : window(since));
	await sendPass(pass.deps);
	expect(parseUpload(pass.uploads[0]!.body).records.map((r) => r.session)).toEqual(["s1", "child"]);
});

test("a session `quest review` queued is sent on the PR it recorded on, as the role it played", async () => {
	const env = home();
	const root = checkout();
	const start = Date.parse("2026-11-06T10:00:00Z");
	const reviewed = (session: string, pull: string | null, branch: string, role: "advising" | "reviewing") =>
		queue({ harness: "claude", session, cwd: root, start, pull, branch, role }, env);
	// A round that recorded on no PR, as one whose PR had not opened, pins its branch alone.
	reviewed("rev", null, "quest/m0/a", "reviewing");
	queue({ ...stopped(root), session: "impl" }, env);
	// A fork's PR heads a repository other than the checkout's origin.
	// Resumed after its PR opened, so only its later queue names the PR, whichever pending file is read last.
	reviewed("cls", null, "fix/y", "advising");
	reviewed("cls", "https://github.com/acme/proj/pull/8", "fix/y", "advising");
	reviewed("cls", null, "fix/y", "advising");
	// Reviewed before its PR opens.
	reviewed("early", null, "feature/z", "reviewing");
	// Its round skipped the only PR on its branch, a stranger fork's whose head the checkout lacks.
	reviewed("skipped", null, "patch-1", "reviewing");
	// Its round recorded on another repository's PR of the same number as this one's.
	reviewed("elsewhere", "https://github.com/other/proj/pull/7", "quest/m0/a", "reviewing");
	// The runner's review checkout names its own branch, and a detached one names none. A sub-agent anywhere in the
	// same checkout follows its parent onto the fork's PR.
	const sessions = [
		session("rev", "kix-review/1"),
		session("cls", "x", { branches: [], cwd: root }),
		session("sub", "x", { branches: [], parent: "cls", cwd: root }),
		session("deep", "x", { branches: [], parent: "cls", cwd: `${root}/src` }),
		session("deeper", "x", { branches: [], parent: "sub", cwd: `${root}/src` }),
		// One whose checkout's own branch heads another PR, as under `quest review --branch`, still follows the review.
		session("aside", "quest/m0/a", { parent: "cls", cwd: root }),
		// One in another checkout on a branch no PR heads yet keeps its parent, and the PR its parent recorded on, waiting.
		session("later", "wip/q", { parent: "cls", repositories: ["acme/proj"], cwd: "/other" }),
		session("early", "kix-review/2"),
		session("skipped", "kix-review/3"),
		session("elsewhere", "kix-review/4"),
		// An implementer's sub-agent in another checkout keeps out of the fork's PR.
		session("impl", "fix/y", { repositories: ["ann/proj"], cwd: "/fork" }),
		session("away", "x", { branches: [], parent: "impl", cwd: "/up" }),
	];
	const fork = {
		...opened(8, "fix/y", "2026-11-06T11:30:00Z"),
		head: { ref: "fix/y", repo: { full_name: "ann/proj" } },
	};
	const stranger = {
		...opened(9, "patch-1", "2026-11-06T11:30:00Z"),
		head: { ref: "patch-1", repo: { full_name: "eve/proj" } },
	};
	const { deps, uploads } = sender(env, 200, sessions, () => {}, [fork, stranger]);
	await sendPass(deps);
	expect(parseUpload(uploads[0]!.body).records.map((r) => [r.session, r.pulls, r.role, r.branch])).toEqual([
		["rev", [7], "reviewing", "quest/m0/a"],
		["cls", [8], "advising", "fix/y"],
		["sub", [8], "advising", "fix/y"],
		["deep", [8], "advising", "fix/y"],
		["deeper", [8], "advising", "fix/y"],
		["aside", [8], "advising", "fix/y"],
		["later", [], "advising", "wip/q"],
		["early", [], "reviewing", "feature/z"],
		["skipped", [], "reviewing", "patch-1"],
		["elsewhere", [], "reviewing", "quest/m0/a"],
		["impl", [8], "implementing", "fix/y"],
		["away", [], "implementing", null],
	]);
	// Each waits for a PR on the branch it reviewed, not its checkout's.
	expect(remembered(env)).toEqual(["cls", "early", "skipped"]);
	// The advisor is remembered with the copy naming its PR, so a resend still credits it.
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "remembered");
	const pins = readdirSync(dir).flatMap((group) =>
		readdirSync(join(dir, group)).map(
			(name) => (JSON.parse(readFileSync(join(dir, group, name), "utf8")) as { pending: Pending }).pending,
		),
	);
	expect(pins.find((p) => p.session === "cls")?.reviewed?.pull).toBe("https://github.com/acme/proj/pull/8");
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

test("an Antigravity conversation its hooks kept is sent on its PR from token-max's record", async () => {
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
	expect(event("SessionStart")).toBe("");
	execFileSync("git", ["-C", root, "checkout", "-q", "-b", "quest/m0/a"]);
	expect(event("Stop")).toBe("");
	// A native subagent is a conversation of its own, with hooks of its own.
	expect(event("SessionStart", "child")).toBe("");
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
	const { deps, uploads } = sender(
		env,
		200,
		[agy("c1", { cost: 7 }), agy("child", { parent: "c1", models: [unpriced], cost: 0, complete: false })],
		() => {},
		[opened(7, "quest/m0/a", "2026-11-06T10:30:00Z")],
	);
	await sendPass(deps);
	const records = parseUpload(uploads[0]!.body).records;
	expect(records.map((r) => [r.harness, r.session, r.pulls, r.branch, r.cost, r.complete, r.routing])).toEqual([
		["agy", "c1", [7], "quest/m0/a", 7, true, routing],
		// A model token-max cannot price leaves the child's cost a lower bound.
		["agy", "child", [7], "quest/m0/a", 0, false, null],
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

	// A refused token is said, as a refused upload is, and sends no more heartbeats, or records.
	clock.now += HEARTBEAT_INTERVAL;
	beat.status = 401;
	await expect(heartbeat(deps)).rejects.toThrow(`${URL_}/ingest refused this host's token (401)`);
	clock.now += HEARTBEAT_INTERVAL;
	const sent = beats.length;
	expect(await heartbeat(deps)).toEqual([]);
	expect(beats).toHaveLength(sent);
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
