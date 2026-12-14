import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import { expect, test } from "bun:test";

import {
	type Heartbeat,
	INGEST,
	type RecordUpload,
	REFERENCE_LINE,
	type Routing,
	type SessionRecord,
	parseDecisions,
	parseHeartbeat,
	parseUpload,
	parseWorkerUpload,
} from "../packages/core/src/core";
import { diskResponseCache } from "../packages/cli/src/response-cache";
import { agyHook, hook } from "../packages/cli/src/hooks";
import { type FlushDependencies, RECORDS_INTERVAL, flush } from "../packages/cli/src/flush";
import {
	HEARTBEAT_INTERVAL,
	type Pending,
	type SendDependencies,
	heartbeat,
	flushRequest,
	parseInstant,
	postIngest,
	queue,
	reportIncident,
	sendPass,
	writeFailure,
} from "../packages/cli/src/send";
import { repriceIncomplete } from "../packages/cli/src/reprice";
import { ROUTING_AGE, protectCaller, saveRouting, saveStarted } from "../packages/cli/src/routing";
import { ingestPath, tokensPath, updateLogin } from "../packages/cli/src/tokens";
import type { Session } from "../packages/cli/src/sessions";
import { run, tempDir } from "./fixture";
import { writeTokens } from "./kixel-fakes";
import { setupTelemetry } from "../packages/cli/src/telemetry-config";
import { stubEnv, unstubAllEnvs } from "./stubs";

/** The Kixel Quest the tests' users hold a token for, as `QUEST_KIXEL_URL` names it, and where it takes records. */
const URL_ = "https://kixel.example";
const ENDPOINT = `${URL_}/records`;

/** A checkout that uses Quest, with a GitHub origin. */
function checkout(): string {
	const dir = tempDir();
	execFileSync("git", ["init", "-q", dir]);
	execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/acme/proj.git"]);
	writeFileSync(join(dir, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	return dir;
}

/** A user's state and config, with a token for `URL_` unless told otherwise. */
function home(token: string | null = "secret"): NodeJS.ProcessEnv {
	const env = { XDG_STATE_HOME: tempDir(), XDG_CONFIG_HOME: tempDir(), QUEST_KIXEL_URL: URL_ };
	mkdirSync(join(env.XDG_STATE_HOME, "quest", "records"), { recursive: true });
	if (token !== null) writeTokens(env, { [URL_]: token });
	return env;
}

function transcript(): string {
	const path = join(tempDir(), "s.jsonl");
	writeFileSync(path, `{"type":"summary"}\n{"type":"user","timestamp":"2026-11-06T10:00:00Z"}\n`);
	return path;
}

const stopped = (cwd: string) => ({ harness: "claude", session: "s1", transcript: transcript(), cwd });

test("a user without a token queues nothing and is told once", () => {
	const env = home(null);
	const root = checkout();
	expect(queue(stopped(root), env).notices).toEqual([
		expect.stringContaining(`is not signed in to ${URL_}; run \`quest login\``),
	]);
	expect(queue(stopped(root), env)).toEqual({ notices: [], queued: false });
	// Outside a checkout that uses Quest, nothing is said.
	expect(queue(stopped(tempDir()), env)).toEqual({ notices: [], queued: false });
});

test("an ingest host without a Kixel Quest sign-in queues nothing, since /forge decides which repositories it covers", () => {
	const env = { ...home(null), QUEST_INGEST_URL: URL_, QUEST_INGEST_TOKEN: "static" };
	const root = checkout();
	expect(queue(stopped(root), env).notices).toEqual([
		expect.stringContaining(`is not signed in to ${URL_}; run \`quest login\``),
	]);
	expect(queue(stopped(root), env)).toEqual({ notices: [], queued: false });
});

test("the Kixel Quest URL defaults to kixel.quest, and must be HTTPS, or HTTP to this host", () => {
	const root = checkout();
	const env = home(null);
	delete env.QUEST_KIXEL_URL;
	expect(queue(stopped(root), env).notices).toEqual([
		expect.stringContaining("is not signed in to https://kixel.quest;"),
	]);
	expect(() => queue(stopped(root), { ...env, QUEST_KIXEL_URL: "http://kixel.example" })).toThrow("not an HTTPS URL");
	expect(() => queue(stopped(root), { ...env, QUEST_KIXEL_URL: "kixel" })).toThrow("not a URL");
	// A trailing slash names the same Kixel Quest, so the token pairs with it.
	expect(queue(stopped(root), { ...env, QUEST_KIXEL_URL: "http://127.0.0.1:8080/" }).notices).toEqual([
		expect.stringContaining("is not signed in to http://127.0.0.1:8080;"),
	]);
});

/** A token-max session in acme/proj on `branch`. */
const session = (id: string, branch: string, extra: Partial<Session> = {}): Session => ({
	host: null,
	harness: "claude",
	id,
	parent: null,
	review: false,
	cwd: "/w",
	repositories: ["acme/proj"],
	branches: [{ name: branch, first: Date.parse("2026-11-06T10:00:00Z"), last: Date.parse("2026-11-06T10:30:00Z") }],
	start: Date.parse("2026-11-06T10:00:00Z"),
	end: Date.parse("2026-11-06T11:00:00Z"),
	models: [{ model: "m", effort: "high", input: 1, cacheWrite: 0, cacheRead: 0, output: 1, cost: 2, complete: true }],
	cost: 2,
	complete: true,
	skippedLines: 0,
	deferredBytes: 0,
	files: [],
	...extra,
});

/** One user's clock, shared by every sender built for it, so a test moves time across passes. */
const clocks = new WeakMap<NodeJS.ProcessEnv, { now: number }>();
function clockOf(env: NodeJS.ProcessEnv): { now: number } {
	if (!clocks.has(env)) clocks.set(env, { now: Date.parse("2026-11-06T12:00:00Z") });
	return clocks.get(env)!;
}

/** Sender dependencies whose endpoint answers `status`, recording each upload and token-max's window. */
function sender(
	env: NodeJS.ProcessEnv,
	status: number | (() => number),
	sessions: Session[] | null,
	during: () => void = () => {},
	pulls: object[] = [],
	served: string[] = ["acme/proj"],
	transcriptStatus = 200,
	refusedRecords: string[] = [],
) {
	const uploads: { token: string; body: unknown }[] = [];
	const transcripts: { path: string; token: string; text: string }[] = [];
	const asked: string[] = [];
	const windows: Date[] = [];
	const beats: { token: string; body: Heartbeat }[] = [];
	const beat = { status: 200 };
	const clock = clockOf(env);
	const json = (value: unknown) =>
		new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
	const github = async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		// A transferred repository: GitHub redirects its former name to the current one.
		const named = /^\/repos\/(?:acme|old)\/(proj|other)$/.exec(url.pathname)?.[1];
		if (named)
			return json({
				id: named === "proj" ? 1001 : 1002,
				owner: { login: "acme" },
				name: named,
				default_branch: "main",
				clone_url: `https://github.com/acme/${named}.git`,
				ssh_url: `git@github.com:acme/${named}.git`,
				fork: false,
				private: false,
			});
		// No PR body was ever edited, so each reads as it stands.
		if (url.pathname === "/graphql") {
			const { query } = JSON.parse(String(init?.body)) as { query: string };
			const unedited = (number: number) => ({
				body: (pulls as { number: number; body?: string }[]).find((pull) => pull.number === number)?.body ?? "",
				lastEditedAt: null,
				userContentEdits: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
			});
			const nodes = [...query.matchAll(/p(\d+): pullRequest/g)].map((m) => [`p${m[1]}`, unedited(Number(m[1]))]);
			return json({ data: { repository: Object.fromEntries(nodes) } });
		}
		if (url.pathname === "/repos/acme/other/pulls") return json([]);
		if (url.pathname === "/repos/acme/proj/pulls/3") return json(CULPRIT);
		if (url.pathname === "/repos/acme/proj/pulls")
			return json([
				...pulls,
				{
					number: 7,
					html_url: "https://github.com/acme/proj/pull/7",
					title: "A",
					head: { ref: "quest/m0/a", repo: { full_name: "acme/proj" } },
					state: "open",
					draft: true,
					merged_at: null,
					created_at: "2026-11-06T10:10:00Z",
					updated_at: "2026-11-06T11:00:00Z",
					closed_at: null,
					body: "",
				},
			]);
		return new Response("not found", { status: 404 });
	};
	const deps: SendDependencies = {
		env,
		github: () => ({
			fetch: github as typeof fetch,
			now: Date.now,
			sleep: async () => {},
			token: "t",
			quota: "wait",
			warn: () => {},
		}),
		sessions: (since) => {
			windows.push(since);
			return sessions;
		},
		tokenMaxVersion: () => (sessions === null ? null : "0.1.0"),
		waits: () => [],
		now: () => clock.now,
		interval: 60_000,
		fetch: (async (input: string | URL | Request, init?: RequestInit) => {
			// Kixel Quest says which repositories it serves, at GET /forge, before anything is posted.
			if (String(input) === `${URL_}/forge`) {
				expect(init?.method).toBe("GET");
				asked.push(String((init?.headers as Record<string, string>).Authorization));
				return json({ login: "me", repositories: served });
			}
			if (String(input).startsWith(`${URL_}/transcripts/`)) {
				expect(init?.method).toBe("PUT");
				const headers = init?.headers as Record<string, string>;
				const body = init?.body as Uint8Array;
				expect(headers["content-length"]).toBe(String(body.length));
				transcripts.push({
					path: String(input).slice(URL_.length),
					token: headers.authorization!,
					text: gunzipSync(body).toString("utf8"),
				});
				return new Response("", { status: transcriptStatus });
			}
			if (String(input) === `${URL_}/heartbeats`) {
				expect([init?.method, init?.redirect]).toEqual(["POST", "error"]);
				beats.push({
					token: String((init?.headers as Record<string, string>).authorization),
					body: parseHeartbeat(JSON.parse(String(init?.body))),
				});
				return beat.status === 200
					? json({ ended: beats.at(-1)!.body.ended.length, refused: [] })
					: new Response("", { status: beat.status });
			}
			expect(String(input)).toBe(ENDPOINT);
			// A redirect fails the upload, never followed into a GET or off Kixel Quest with the token.
			expect(init?.redirect).toBe("error");
			uploads.push({
				token: String((init?.headers as Record<string, string>).authorization),
				body: JSON.parse(String(init?.body)),
			});
			during();
			const answered = typeof status === "number" ? status : status();
			const body = parseWorkerUpload(JSON.parse(String(init?.body)));
			return answered === 200
				? json({ records: body.records.length, breakages: body.breakages.length, refused: refusedRecords })
				: new Response("", { status: answered });
		}) as typeof fetch,
	};
	return { deps, uploads, transcripts, asked, windows, clock, beats, beat };
}

/** A merged PR older than any window, which later PRs name as a culprit. */
const CULPRIT = {
	number: 3,
	html_url: "https://github.com/acme/proj/pull/3",
	title: "C",
	head: { ref: "quest/m0/c", repo: { full_name: "acme/proj" } },
	state: "closed",
	draft: false,
	merged_at: "2026-10-01T00:00:00Z",
	created_at: "2026-09-30T00:00:00Z",
	updated_at: "2026-10-01T00:00:00Z",
	closed_at: "2026-10-01T00:00:00Z",
	body: "## Models\n\n- Size: M\n- Implementer: Claude Code, claude-opus-5-5, medium effort\n",
};

const pending = (env: NodeJS.ProcessEnv) => readdirSync(join(env.XDG_STATE_HOME!, "quest", "records", "pending"));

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
	expect(
		parseWorkerUpload(first.uploads[0]!.body).records.find((row) => row.session === "child")?.models[0]?.input,
	).toBe(1);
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
	expect(
		parseWorkerUpload(next.uploads[0]!.body).records.find((row) => row.session === "child")?.models[0]?.input,
	).toBe(8);
	expect(pending(env)).toEqual([]);
});

test("the sender settles a fully read session and a transcript-free advisor with unknown pricing", async () => {
	const env = home();
	const root = checkout();
	const stop = stopped(root);
	queue(stop, env);
	const read = session("s1", "quest/m0/a", { cost: 0, complete: false, files: [stop.transcript] });
	read.models = [{ ...read.models[0]!, model: "unknown-model", cost: 0, complete: false }];
	const { start, end } = read;
	queue(
		{
			harness: "agy",
			session: "advisor",
			cwd: root,
			start,
			pull: "https://github.com/acme/proj/pull/7",
			branch: "quest/m0/a",
			role: "advising",
			untracked: { model: "unknown-model", effort: "high", end, input: 9, output: 2, cached: 0 },
		},
		env,
	);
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
		parseWorkerUpload(uploads[0]!.body).records.map(({ session, complete, models }) => ({
			session,
			complete,
			input: models[0]?.input,
		})),
	).toEqual([
		{ session: "s1", complete: false, input: 1 },
		{ session: "advisor", complete: false, input: 9 },
	]);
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
	expect(parseWorkerUpload(next.uploads[0]!.body).records.map((row) => row.session)).toEqual(["s1", "child"]);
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
	const { deps, uploads, windows } = sender(env, 200, sessions);
	expect(await sendPass(deps)).toEqual([
		{ endpoint: ENDPOINT, repository: "acme/proj", records: 2, decisions: 0, refused: false },
	]);
	expect(windows).toEqual([new Date("2026-11-06T10:00:00Z")]);
	expect(uploads).toHaveLength(1);
	expect(uploads[0]!.token).toBe("Bearer secret");
	const { records } = parseWorkerUpload(uploads[0]!.body);
	expect(records.map((r) => [r.session, r.pulls, r.role, r.quest])).toEqual([
		["s1", [7], "implementing", "quest/m0/a.md"],
		["sub", [7], "implementing", "quest/m0/a.md"],
	]);
	expect(pending(env)).toEqual([]);
});

/** A session's transcript file holding `text`. */
function transcriptFile(text: string): string {
	const path = join(tempDir(), "t.jsonl");
	writeFileSync(path, text);
	return path;
}

test("breaker outcomes survive a Worker flush without sharing evidence, even with transcript consent", async () => {
	const env = home();
	await updateLogin(URL_, env, () => ({ token: "secret", transcripts: true }));
	const root = checkout();
	const stopped = {
		harness: "claude",
		cwd: root,
		start: Date.parse("2026-11-06T10:00:00Z"),
		pull: "https://github.com/acme/proj/pull/3",
		branch: "quest/m0/a",
		privateEvidence: true as const,
	};
	queue({ ...stopped, session: "breaker", role: "breaking", breakerVerdict: "reproduced" }, env);
	queue({ ...stopped, session: "ruling", role: "advising" }, env);
	const { deps, transcripts, uploads } = sender(
		env,
		200,
		["breaker", "ruling"].map((id) => session(id, "quest/m0/a", { files: [transcriptFile("local evidence\n")] })),
	);
	await sendPass(deps);
	const records = parseWorkerUpload(uploads[0]!.body).records;
	expect(records.find((r) => r.session === "breaker")).toMatchObject({
		role: "breaking",
		breakerVerdict: "reproduced",
		pulls: [3],
	});
	expect(records.find((r) => r.session === "ruling")).not.toHaveProperty("breakerVerdict");
	expect(transcripts).toEqual([]);
});

test("an opted-in session's transcript is uploaded, sub-agents' too, once until it changes", async () => {
	const env = home();
	await updateLogin(URL_, env, () => ({ token: "secret", transcripts: true }));
	const root = checkout();
	const parent = transcriptFile("parent\n");
	const sub = transcriptFile("sub\n");
	const sessions = [
		session("s1", "quest/m0/a", { files: [parent] }),
		session("sub/1", "quest/m0/a", { parent: "s1", files: [sub] }),
		// Not queued nor a sub-agent of one queued, so neither its record nor its transcript is sent.
		session("other", "quest/m0/a", { files: [transcriptFile("other\n")] }),
	];
	const { deps, transcripts } = sender(env, 200, sessions);
	queue(stopped(root), env);
	await sendPass(deps);
	expect(transcripts).toEqual([
		{ path: "/transcripts/claude/s1", token: "Bearer secret", text: "parent\n" },
		{ path: "/transcripts/claude/sub%2F1", token: "Bearer secret", text: "sub\n" },
	]);
	// The session stops again unchanged: its record is resent, its transcript is not.
	queue(stopped(root), env);
	await sendPass(deps);
	expect(transcripts).toHaveLength(2);
	// Once it grows, it is sent again whole.
	writeFileSync(parent, "parent\nmore\n");
	queue(stopped(root), env);
	await sendPass(deps);
	expect(transcripts.slice(2)).toEqual([
		{ path: "/transcripts/claude/s1", token: "Bearer secret", text: "parent\nmore\n" },
	]);
});

test("an opted-out session's transcript is not uploaded", async () => {
	const env = home();
	const root = checkout();
	const { deps, uploads, transcripts } = sender(env, 200, [
		session("s1", "quest/m0/a", { files: [transcriptFile("parent\n")] }),
	]);
	queue(stopped(root), env);
	await sendPass(deps);
	expect(uploads).toHaveLength(1);
	expect(transcripts).toEqual([]);
});

test("setup can stop the remaining transcript uploads during a sender pass", async () => {
	const env = home();
	await updateLogin(URL_, env, () => ({ token: "secret", transcripts: true }));
	const sessions = [
		session("s1", "quest/m0/a", { files: [transcriptFile("parent\n")] }),
		session("sub", "quest/m0/a", { parent: "s1", files: [transcriptFile("sub\n")] }),
	];
	const { deps, uploads, transcripts } = sender(env, 200, sessions);
	const fetch = deps.fetch;
	deps.fetch = (async (...args: Parameters<typeof fetch>) => {
		const result = await fetch(...args);
		if (args[1]?.method === "PUT") await setupTelemetry({ transcripts: false }, { env, say: () => {} });
		return result;
	}) as typeof fetch;
	queue(stopped(checkout()), env);
	await sendPass(deps);
	expect(uploads).toHaveLength(1);
	expect(transcripts).toHaveLength(1);
});

test("a transcript Kixel Quest refuses with 403 stops uploads until a new sign-in, records still sent", async () => {
	const env = home();
	await updateLogin(URL_, env, () => ({ token: "secret", transcripts: true }));
	const root = checkout();
	const sessions = [session("s1", "quest/m0/a", { files: [transcriptFile("parent\n")] })];
	const refused = sender(env, 200, sessions, () => {}, [], ["acme/proj"], 403);
	queue(stopped(root), env);
	expect(await sendPass(refused.deps)).toEqual([
		{ endpoint: ENDPOINT, repository: "acme/proj", records: 1, decisions: 0, refused: false },
	]);
	expect(refused.transcripts).toHaveLength(1);
	expect(pending(env)).toEqual([]);
	const notices: string[] = [];
	await setupTelemetry({ transcripts: true }, { env, say: (line) => notices.push(line) });
	expect(notices).toContain(`To enable transcript uploads for ${URL_}, run \`quest login --transcripts\`.`);
	expect(queue(stopped(root), env).notices).toEqual([expect.stringContaining("uploads none until `quest login`")]);
	await sendPass(refused.deps);
	expect(refused.uploads).toHaveLength(2);
	expect(refused.transcripts).toHaveLength(1);
	// Signing in again, agreeing, issues a new token, which uploads again.
	await updateLogin(URL_, env, () => ({ token: "renewed", transcripts: true }));
	const renewed = sender(env, 200, sessions);
	queue(stopped(root), env);
	await sendPass(renewed.deps);
	expect(renewed.transcripts.map((t) => t.token)).toEqual(["Bearer renewed"]);
});

test("a transcript Kixel Quest refuses for good is said and not sent again until it changes", async () => {
	const env = home();
	await updateLogin(URL_, env, () => ({ token: "secret", transcripts: true }));
	const root = checkout();
	const { deps, transcripts } = sender(
		env,
		200,
		[session("s1", "quest/m0/a", { files: [transcriptFile("parent\n")] })],
		() => {},
		[],
		["acme/proj"],
		413,
	);
	queue(stopped(root), env);
	await sendPass(deps);
	expect(pending(env)).toEqual([]);
	expect(queue(stopped(root), env).notices).toEqual([expect.stringContaining("/transcripts/claude/s1 answered 413")]);
	await sendPass(deps);
	expect(transcripts).toHaveLength(1);
});

// A 404 says the record Kixel Quest just took is not derived yet.
test.each([500, 404])("a transcript upload answered %i keeps the session queued, records and all", async (status) => {
	const env = home();
	await updateLogin(URL_, env, () => ({ token: "secret", transcripts: true }));
	const root = checkout();
	const { deps } = sender(
		env,
		200,
		[session("s1", "quest/m0/a", { files: [transcriptFile("parent\n")] })],
		() => {},
		[],
		["acme/proj"],
		status,
	);
	queue(stopped(root), env);
	await expect(sendPass(deps)).rejects.toThrow(`/transcripts/claude/s1 answered ${status}`);
	expect(pending(env)).toHaveLength(1);
});

test("a session whose record Kixel Quest left out has no transcript uploaded", async () => {
	const env = home();
	await updateLogin(URL_, env, () => ({ token: "secret", transcripts: true }));
	const root = checkout();
	const { deps, transcripts } = sender(
		env,
		200,
		[
			session("s1", "quest/m0/a", { files: [transcriptFile("parent\n")] }),
			session("sub", "quest/m0/a", { parent: "s1", files: [transcriptFile("sub\n")] }),
		],
		() => {},
		[],
		["acme/proj"],
		200,
		["session claude s1: only people who can push to acme/proj post its sessions, for now"],
	);
	queue(stopped(root), env);
	await sendPass(deps);
	expect(transcripts.map((t) => t.path)).toEqual(["/transcripts/claude/sub"]);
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
	expect(parseWorkerUpload(uploads[0]!.body).records.map((r) => [r.session, r.pulls, r.role, r.branch])).toEqual([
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

test.each([true, false])("flush reuses resolved destinations with disk cache %p", async (disk) => {
	const env = home();
	const root = checkout();
	const served = ["acme/proj"];
	const { deps, uploads } = sender(env, 200, [session("s1", "quest/m0/a")], undefined, [], served);
	const github = deps.github();
	const cache = diskResponseCache(tempDir());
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
	const { records } = parseWorkerUpload(uploads[0]!.body);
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
		expect.stringContaining(`${URL_} does not serve acme/proj, so its sessions' records are dropped`),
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

/** Make `me/proj` a fork of `acme/proj`, which keeps the quest tree, for `deps`' GitHub; returns the paths GitHub was asked. */
function forkOfAcme(deps: SendDependencies, visibility = { fork: false, parent: false }): string[] {
	const asked: string[] = [];
	const github = deps.github;
	deps.github = () => ({
		...github(),
		fetch: (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			asked.push(url.pathname);
			if (url.pathname === "/repos/me/proj" || url.pathname === "/repos/former/proj")
				return new Response(
					JSON.stringify({
						id: 2001,
						owner: { login: "me" },
						name: "proj",
						default_branch: "main",
						clone_url: "https://github.com/me/proj.git",
						ssh_url: "git@github.com:me/proj.git",
						private: visibility.fork,
						fork: true,
						parent: { owner: { login: "acme" }, name: "proj", private: visibility.parent },
					}),
				);
			if (url.pathname === "/repos/acme/proj/contents/quest/README.md") return new Response("{}");
			return (github().fetch as typeof fetch)(input, init);
		}) as typeof fetch,
	});
	return asked;
}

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
			execFileSync("git", [
				"-C",
				root,
				"remote",
				"set-url",
				"--push",
				"origin",
				"https://github.com/me/proj.git",
			]);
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
		expect(pass.transcripts).toEqual([]);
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
		for (const id of ["private", "borrower", "public"])
			queue({ ...stopped(root), harness: "codex", session: id }, env);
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
		expect(parseWorkerUpload(pass.uploads.at(-1)!.body).records.map((r) => r.session)).toEqual(["s1", "public"]);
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
		expect(pass.uploads.flatMap((u) => parseWorkerUpload(u.body).records.map((r) => r.session))).toEqual(["s1"]);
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
	expect(await heartbeat(pass.deps)).toEqual([{ endpoint: `${URL_}/heartbeats`, ended: 1 }]);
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
	{ ingest: false, now: "ann/proj", reuser: false },
	{ ingest: true, now: "ann/proj", reuser: false },
	// Renamed while the stop waited: its PR is read, and its record sent, under the name its ID goes by now.
	{ ingest: true, now: "ann/renamed", reuser: false },
	// Renamed, and another repository took its old name with a PR on the same branch: never credited.
	{ ingest: true, now: "ann/renamed", reuser: true },
])(
	"a review recorded on a fork's own PR is sent on that fork by its queued ID: %p",
	async ({ ingest, now, reuser }) => {
		const env = home();
		if (ingest) {
			env.QUEST_INGEST_URL = URL_;
			env.QUEST_INGEST_TOKEN = "static";
		}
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
		const bodies: unknown[] = [];
		if (ingest) {
			const worker = pass.deps.fetch;
			pass.deps.fetch = (async (input, init) => {
				if (String(input) === URL_ + "/forge") return worker(input, init);
				if (String(input) === URL_ + "/ingest/records") bodies.push(JSON.parse(String(init?.body)));
				return Response.json({ rows: {} });
			}) as typeof fetch;
		}
		const [sent] = await sendPass(pass.deps);
		expect(sent).toMatchObject({ repository: now, records: 1 });
		// Only the name its ID goes by is read, never whatever holds its old one.
		if (now !== "ann/proj") expect(read).not.toContain("/repos/ann/proj/pulls");
		if (ingest) {
			const upload = parseUpload(bodies[0]);
			expect(upload.repositoryId).toBe(9);
			expect(upload.records.map((r) => [r.repository, r.session, r.pulls])).toEqual([[now, "rev", [3]]]);
		} else {
			expect(parseWorkerUpload(pass.uploads[0]!.body).records.map((r) => [r.session, r.pulls])).toEqual([
				["rev", [3]],
			]);
			// The legacy Worker predates repository IDs, so it is sent none.
			expect(pass.uploads[0]!.body).not.toHaveProperty("repositoryId");
		}
	},
);

test("a token Kixel Quest refuses at GET /forge drops the queue and stops sending until it changes", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const refusing = sender(env, 200, [session("s1", "quest/m0/a")]);
	const fetch = refusing.deps.fetch;
	refusing.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
		String(input) === `${URL_}/forge`
			? new Response("", { status: 401 })
			: fetch(input, init)) as typeof globalThis.fetch;
	expect(await sendPass(refusing.deps)).toEqual([
		{ endpoint: ENDPOINT, repository: "acme/proj", records: 0, decisions: 0, refused: true },
	]);
	expect(pending(env)).toEqual([]);
	expect(queue(stopped(root), env)).toEqual({
		notices: [expect.stringContaining("refused this host's token (401)")],
		queued: false,
	});
});

test("a refusal at upload stops the pass's other repositories and drops what is queued", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	const other = checkout();
	execFileSync("git", ["-C", other, "remote", "set-url", "origin", "https://github.com/acme/other.git"]);
	queue({ ...stopped(other), session: "s2" }, env);
	const refusing = sender(
		env,
		403,
		[session("s1", "quest/m0/a"), session("s2", "main", { repositories: ["acme/other"] })],
		undefined,
		[],
		["acme/proj", "acme/other"],
	);
	expect(await sendPass(refusing.deps)).toHaveLength(1);
	expect(refusing.uploads).toHaveLength(1);
	expect(pending(env)).toEqual([]);
});

test("a Kixel Quest that cannot say what it serves fails the pass, keeping the queue", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	const down = sender(env, 200, [session("s1", "quest/m0/a")]);
	const fetch = down.deps.fetch;
	down.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
		String(input) === `${URL_}/forge`
			? new Response("", { status: 503 })
			: fetch(input, init)) as typeof globalThis.fetch;
	await expect(sendPass(down.deps)).rejects.toThrow("failed GET /forge: HTTP 503; its records stay queued");
	expect(pending(env)).toHaveLength(1);
});

test("a failed upload stays queued and is said once; a refused token stops sending", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const failing = sender(env, 500, [session("s1", "quest/m0/a")]);
	await expect(sendPass(failing.deps)).rejects.toThrow("answered 500");
	failing.clock.now += 60_000;
	expect(pending(env)).toHaveLength(1);
	const again = queue(stopped(root), env);
	expect(again.notices).toEqual([expect.stringContaining("answered 500")]);
	expect(queue(stopped(root), env).notices).toEqual([]);

	const refusing = sender(env, 403, [session("s1", "quest/m0/a")]);
	expect(await sendPass(refusing.deps)).toEqual([
		{ endpoint: ENDPOINT, repository: "acme/proj", records: 1, decisions: 0, refused: true },
	]);
	expect(pending(env)).toEqual([]);
	expect(queue(stopped(root), env)).toEqual({
		notices: [expect.stringContaining("refused this host's token (403)")],
		queued: false,
	});
	// A new token is tried again.
	writeTokens(env, { [URL_]: "fresh" });
	expect(queue(stopped(root), env).queued).toBe(true);
});

test("a token a new sign-in replaced during the pass keeps the queue for the new one", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	const sessions = [session("s1", "quest/m0/a")];
	// Signing in again revokes the token the pass read before its upload answers.
	const revoked = sender(env, 401, sessions, () => writeTokens(env, { [URL_]: "fresh" }));
	expect(await sendPass(revoked.deps)).toEqual([]);
	expect(pending(env)).toHaveLength(1);
	const { deps, uploads } = sender(env, 200, sessions);
	await sendPass(deps);
	expect(uploads.map((upload) => upload.token)).toEqual(["Bearer fresh"]);
	expect(pending(env)).toEqual([]);
});

test("the sender fails loud without token-max, keeping the queue", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	await expect(sendPass(sender(env, 200, null).deps)).rejects.toThrow("token-max is not installed");
	expect(pending(env)).toHaveLength(1);
});

test("a failing group backs off, doubling, without widening the others' window", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const failing = sender(env, 500, [session("s1", "quest/m0/a")]);
	await expect(sendPass(failing.deps)).rejects.toThrow("tried again by the first flush after 1 minute");
	// Within its wait, the group sits the pass out: no token-max run, no upload.
	failing.clock.now += 30_000;
	expect(await sendPass(failing.deps)).toEqual([]);
	expect(failing.windows).toHaveLength(1);
	failing.clock.now += 30_000;
	await expect(sendPass(failing.deps)).rejects.toThrow("tried again by the first flush after 2 minutes");
	failing.clock.now += 60_000;
	expect(await sendPass(failing.deps)).toEqual([]);
	// Another repository's stop, queued later, is sent from its own start meanwhile.
	const other = checkout();
	execFileSync("git", ["-C", other, "remote", "set-url", "origin", "https://github.com/acme/other.git"]);
	writeFileSync(join(other, "later.jsonl"), `{"type":"user","timestamp":"2026-11-06T11:00:00Z"}\n`);
	queue({ ...stopped(other), session: "s2", transcript: join(other, "later.jsonl") }, env);
	const others = sender(
		env,
		200,
		[session("s2", "main", { repositories: ["acme/other"] })],
		undefined,
		[],
		["acme/proj", "acme/other"],
	);
	expect(await sendPass(others.deps)).toHaveLength(1);
	expect(others.windows).toEqual([new Date("2026-11-06T11:00:00Z")]);
	// Once its wait ends, the first group is tried again and sent.
	failing.clock.now += 60_000;
	const fixed = sender(env, 200, [session("s1", "quest/m0/a")]);
	expect(await sendPass(fixed.deps)).toHaveLength(1);
	expect(fixed.uploads).toHaveLength(1);
	expect(pending(env)).toEqual([]);
});

test("an upload this version's own parseUpload refuses fails on the host, never posted", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	const { deps, uploads } = sender(env, 200, [session("s1", "quest/m0/a", { cost: -1 })]);
	await expect(sendPass(deps)).rejects.toThrow("its own parseUpload refuses");
	expect(uploads).toEqual([]);
	expect(pending(env)).toHaveLength(1);
});

test("a session token-max no longer lists is dropped and said, without holding back the rest", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	queue({ ...stopped(root), session: "gone" }, env);
	const { deps, uploads } = sender(env, 200, [session("s1", "quest/m0/a")]);
	expect(await sendPass(deps)).toEqual([
		{ endpoint: ENDPOINT, repository: "acme/proj", records: 1, decisions: 0, refused: false },
	]);
	expect(parseWorkerUpload(uploads[0]!.body).records.map((r) => r.session)).toEqual(["s1"]);
	expect(pending(env)).toEqual([]);
	expect(queue(stopped(root), env).notices).toEqual([
		expect.stringContaining("lists no claude session gone on this host, so its record was dropped"),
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
	expect(parseWorkerUpload(uploads[0]!.body).records.map((r) => r.session)).toEqual([
		"s1",
		"here",
		"twin",
		"borrowed",
		"hereGone",
		"gone",
	]);
});

test("an origin that a URL rewrite points at GitHub is read as configured", () => {
	const env = home();
	const root = checkout();
	execFileSync("git", ["-C", root, "remote", "set-url", "origin", "gh:acme/proj"]);
	execFileSync("git", ["-C", root, "config", "url.https://github.com/.insteadOf", "gh:"]);
	expect(queue(stopped(root), env).queued).toBe(true);
	execFileSync("git", ["-C", root, "config", "--unset", "url.https://github.com/.insteadOf"]);
	execFileSync("git", ["-C", root, "remote", "set-url", "origin", "https://github.com/acme/proj.git"]);
	execFileSync("git", ["-C", root, "config", "url.git@github-work:.insteadOf", "https://github.com/"]);
	expect(queue(stopped(root), env).queued).toBe(true);
});

test("Claude Code and Codex queue the session when a turn, subagent, or session ends", () => {
	const env = home();
	const cwd = checkout();
	const deps = { env };
	const base = { hook_event_name: "Stop", cwd, session_id: "c1", transcript_path: transcript() };
	expect(hook({ ...base, background_tasks: [] }, deps)).toBe("");
	expect(hook({ ...base, session_id: "x1", turn_id: "t1" }, deps)).toBe("");
	expect(pending(env)).toHaveLength(2);
	// Claude sweeps the parent. Codex's child belongs with its own transcript.
	const subagent = {
		...base,
		hook_event_name: "SubagentStop",
		agent_id: "child",
		agent_transcript_path: transcript(),
	};
	expect(hook({ ...subagent, background_tasks: [] }, deps)).toBe("");
	expect(hook({ ...subagent, session_id: "child", turn_id: "t1", transcript_path: null }, { env, codex: true })).toBe(
		"",
	);
	const end = { ...base, hook_event_name: "SessionEnd", reason: "other" };
	expect(hook(end, deps)).toBe("");
	expect(hook({ ...end, session_id: "x1" }, { env, codex: true })).toBe("");
	const queued = pending(env).map((name) => {
		const { harness, session } = JSON.parse(
			readFileSync(join(env.XDG_STATE_HOME!, "quest", "records", "pending", name), "utf8"),
		) as Pending;
		return `${harness}:${session}`;
	});
	expect(queued.sort()).toEqual(["claude:c1", "claude:c1", "claude:c1", "codex:child", "codex:x1", "codex:x1"]);
	// What it cannot queue, it says instead of failing the hook.
	writeFileSync(tokensPath(env), "{");
	expect(JSON.parse(hook({ ...base, background_tasks: [] }, deps)).systemMessage).toContain(
		"cannot queue this session's record",
	);
	expect(() => hook({ hook_event_name: "Stop", cwd, turn_id: "t1" }, deps)).toThrow("session_id");
	// An ephemeral Codex session keeps no transcript, so its stop queues nothing.
	expect(hook({ ...base, session_id: "e1", transcript_path: null, turn_id: "t1" }, deps)).toBe("");
	expect(hook({ ...subagent, agent_transcript_path: "" }, { env, codex: true })).toBe("");
	expect(pending(env)).toHaveLength(6);
});

test.each([false, true])("SessionEnd leaves flush notices for the next visible stop (Codex: %s)", (codex) => {
	const env = home();
	const cwd = checkout();
	const deps = { env, codex };
	const base = { cwd, session_id: "s1", transcript_path: transcript() };
	writeFailure(env, "flush failed");
	expect(hook({ ...base, hook_event_name: "SessionEnd" }, deps)).toBe("");
	expect(pending(env)).toHaveLength(1);
	const stop = { ...base, hook_event_name: "Stop", background_tasks: [] };
	expect(JSON.parse(hook(stop, deps)).systemMessage).toBe("quest: flush failed");
	// The notice has now been seen.
	expect(hook(stop, deps)).toBe("");
});

test.each([false, true])("every stop that queues starts a flush (Codex: %s)", (codex) => {
	const env = home();
	const cwd = checkout();
	let started = 0;
	const deps = { env, codex, flush: () => started++ };
	const base = { cwd, session_id: "s1", transcript_path: transcript() };
	hook({ ...base, hook_event_name: "Stop", background_tasks: [], ...(codex && { turn_id: "t1" }) }, deps);
	hook({ ...base, hook_event_name: "SessionEnd" }, deps);
	expect(started).toBe(2);
	// Nothing queued, as for a user signed in nowhere, starts nothing.
	const signedOut = { ...deps, env: home(null) };
	hook({ ...base, hook_event_name: "SessionEnd" }, signedOut);
	expect(started).toBe(2);
	const agyTranscript = join(tempDir(), "transcript.jsonl");
	writeFileSync(agyTranscript, `{"step_index":0,"created_at":"2026-11-06T10:00:00Z"}\n`);
	const agy = JSON.stringify({ hookEventName: "Stop", cwd, conversationId: "c1", transcriptPath: agyTranscript });
	agyHook(agy, env, deps.flush);
	expect(started).toBe(3);
});

/**
 * Flush dependencies over `sender`'s, with a lock held by at most one flush at a time and a sleep that moves the
 * sender's clock, noting each wait and, from the flush's own stamp, each pass's start.
 */
function flushing(sent: ReturnType<typeof sender>, onRelease: () => void = () => {}, onSleep: () => void = () => {}) {
	const locks = new Set<string>();
	const passes: number[] = [];
	const waits: number[] = [];
	const stamp = join(sent.deps.env.XDG_STATE_HOME!, "quest", "records", "flush", "passed");
	const note = () => {
		const at = existsSync(stamp) ? Number(readFileSync(stamp, "utf8")) : null;
		if (at !== null && at !== passes.at(-1)) passes.push(at);
	};
	const deps: FlushDependencies = {
		...sent.deps,
		host: "laptop",
		lock: async (path) => {
			if (locks.has(path)) return null;
			locks.add(path);
			return async () => {
				if (path === join(stamp, "..", "scheduler.lock")) onRelease();
				locks.delete(path);
			};
		},
		sleep: async (ms) => {
			note();
			waits.push(ms);
			sent.clock.now += ms;
			onSleep();
		},
	};
	const log: string[] = [];
	const run = async (with_: FlushDependencies = deps) => {
		try {
			return await flush(with_, (line) => log.push(line));
		} finally {
			note();
		}
	};
	return { deps, locks, log, passes, waits, run };
}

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
	expect(log[1]).toBe(`sent a heartbeat naming 1 ended sessions to ${URL_}/heartbeats`);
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
		void flush({ ...first.deps, lock: async () => null }, () => {});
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

test("a stop queued while its earlier record uploads stays queued", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const first = sender(env, 200, [session("s1", "quest/m0/a")], () => {
		if (first.uploads.length === 1) queue(stopped(root), env);
	});
	await sendPass(first.deps);
	expect(pending(env)).toHaveLength(1);
	const next = sender(env, 200, [session("s1", "quest/m0/a")]);
	await sendPass(next.deps);
	expect(next.uploads).toHaveLength(1);
	expect(pending(env)).toEqual([]);
});

test("a queued session for an endpoint that refused its token is dropped unsent", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const refusing = sender(env, 403, [session("s1", "quest/m0/a")]);
	// Queued before the refusal, so queue() could not drop it.
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "pending");
	const [name] = readdirSync(dir);
	const copy = readFileSync(join(dir, name!), "utf8");
	await sendPass(refusing.deps);
	writeFileSync(join(dir, name!), copy);
	const later = sender(env, 200, [session("s1", "quest/m0/a")]);
	await sendPass(later.deps);
	expect(later.uploads).toEqual([]);
	expect(pending(env)).toEqual([]);
	// The refusal is said at a stop even after another failure replaced the sender's notice of it, once.
	writeFailure(env, "elsewhere answered 500");
	expect(queue(stopped(root), env).notices).toEqual([
		"quest: elsewhere answered 500",
		expect.stringContaining(`${URL_} refused this host's token, so it sends no session records`),
	]);
	expect(queue(stopped(root), env)).toEqual({ notices: [], queued: false });
});

test("an incident is posted at once, open until reported again with its culprit, and fails loud", async () => {
	const env = home();
	const root = checkout();
	const { deps, uploads } = sender(env, 200, []);
	const report = (pull: number | null) =>
		reportIncident(
			{
				cwd: root,
				id: "https://alerts.example/1",
				found: "canary",
				pull,
				at: Date.parse("2026-11-06T12:00:00Z"),
			},
			deps,
		);
	expect((await report(null)).culprit).toBeNull();
	expect((await report(3)).culprit).toMatchObject({ number: 3, size: "M" });
	expect(uploads.map((u) => parseWorkerUpload(u.body))).toEqual([
		{
			records: [],
			breakages: [
				expect.objectContaining({
					incident: "https://alerts.example/1",
					culprit: null,
					fix: null,
					found: "canary",
					at: "2026-11-06T12:00:00.000Z",
				}),
			],
		},
		{ records: [], breakages: [expect.objectContaining({ culprit: expect.objectContaining({ number: 3 }) })] },
	]);
	await expect(report(4)).rejects.toThrow("acme/proj has no PR #4");
	await expect(
		reportIncident({ cwd: root, id: "x", found: "person", pull: null, at: 0 }, sender(env, 403, []).deps),
	).rejects.toThrow("answered 403");
	await expect(
		reportIncident({ cwd: root, id: "x", found: "person", pull: null, at: 0 }, sender(home(null), 200, []).deps),
	).rejects.toThrow("run `quest login`");
});

test("an incident reported from a subdirectory as `.`, as with no --root, finds its checkout", async () => {
	const env = home();
	const root = checkout();
	mkdirSync(join(root, "sub"));
	const { deps } = sender(env, 200, []);
	const before = process.cwd();
	process.chdir(join(root, "sub"));
	try {
		const reported = await reportIncident({ cwd: ".", id: "x", found: "person", pull: null, at: 0 }, deps);
		expect(reported.repository).toBe("acme/proj");
	} finally {
		process.chdir(before);
	}
});

test("an incident's --at must be a date and time with a Z or offset, on a real calendar day", () => {
	expect(parseInstant("2026-11-06T10:00:00Z")).toBe(Date.parse("2026-11-06T10:00:00Z"));
	expect(parseInstant("2026-11-06T10:00+02:00")).toBe(Date.parse("2026-11-06T08:00:00Z"));
	expect(parseInstant("2024-02-29T10:00:00.5Z")).toBe(Date.parse("2024-02-29T10:00:00.500Z"));
	for (const text of [
		"2026-11-06",
		"2026-11-06T10:00:00",
		"2026-02-30T10:00:00Z",
		"2026-11-06T24:00:00Z",
		"2026-11-06T10:00:00+25:00",
		"Nov 6 2026 10:00 UTC",
	])
		expect(parseInstant(text), text).toBeNull();
});

/** A PR of acme/proj from `branch`, opened and last updated at `at`. */
const opened = (number: number, branch: string, at: string) => ({
	number,
	html_url: `https://github.com/acme/proj/pull/${number}`,
	title: "B",
	head: { ref: branch, repo: { full_name: "acme/proj" } },
	state: "open",
	draft: true,
	merged_at: null,
	created_at: at,
	updated_at: at,
	closed_at: null,
	body: "",
});

const remembered = (env: NodeJS.ProcessEnv) => {
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "remembered");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.flatMap((group) => readdirSync(join(dir, group)).map((name) => join(dir, group, name)))
		.map((path) => (JSON.parse(readFileSync(path, "utf8")) as { pending: { session: string } }).pending.session)
		.sort();
};

/** A later session on main in `root`, queued, which only brings its group's next pass. */
function later(env: NodeJS.ProcessEnv, root: string, id: string): Session {
	writeFileSync(join(root, `${id}.jsonl`), `{"type":"user","timestamp":"2026-11-06T13:00:00Z"}\n`);
	queue({ ...stopped(root), session: id, transcript: join(root, `${id}.jsonl`) }, env);
	const at = Date.parse("2026-11-06T13:00:00Z");
	return session(id, "main", {
		start: at,
		end: at + 60_000,
		branches: [{ name: "main", first: at, last: at + 60_000 }],
		files: [join(root, `${id}.jsonl`)],
	});
}

test("a session sent before its branch's PR opened is resent with the PR on its group's next pass", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const first = session("s1", "fix/x", { files: [transcript()] });
	const before = sender(env, 200, [first]);
	await sendPass(before.deps);
	expect(parseWorkerUpload(before.uploads[0]!.body).records.map((r) => [r.session, r.pulls])).toEqual([["s1", []]]);
	expect(remembered(env)).toEqual(["s1"]);
	// The PR opens; nothing reads it until the repository's next session is sent, which queues s1 again.
	const s2 = later(env, root, "s2");
	const pr = opened(9, "fix/x", "2026-11-06T13:30:00Z");
	const next = sender(env, 200, [first, s2], () => {}, [pr]);
	next.clock.now = Date.parse("2026-11-06T14:00:00Z");
	await sendPass(next.deps);
	expect(parseWorkerUpload(next.uploads[0]!.body).records.map((r) => r.session)).toEqual(["s2"]);
	expect(pending(env)).toHaveLength(1);
	// Its resend widens token-max's window back to its start, once, and names the PR; nothing waits after it.
	const resend = sender(env, 200, [first, s2], () => {}, [pr]);
	await sendPass(resend.deps);
	expect(resend.windows).toEqual([new Date("2026-11-06T10:00:00Z")]);
	expect(parseWorkerUpload(resend.uploads[0]!.body).records.map((r) => [r.session, r.pulls, r.role])).toEqual([
		["s1", [9], "implementing"],
	]);
	expect(pending(env)).toEqual([]);
	// s2 stays remembered, as main heads no PR either.
	expect(remembered(env)).toEqual(["s2"]);
});

test("a flush sends the resend its own pass queues, an interval later, with no other trigger", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const first = session("s1", "fix/x", { files: [transcript()] });
	await sendPass(sender(env, 200, [first]).deps);
	const s2 = later(env, root, "s2");
	const next = sender(env, 200, [first, s2], () => {}, [opened(9, "fix/x", "2026-11-06T13:30:00Z")]);
	next.clock.now = Date.parse("2026-11-06T14:00:00Z");
	const { run, passes } = flushing(next);
	await run();
	expect(
		next.uploads.map((upload) => parseWorkerUpload(upload.body).records.map((r) => [r.session, r.pulls])),
	).toEqual([[["s2", []]], [["s1", [9]]]]);
	expect(passes).toEqual([Date.parse("2026-11-06T14:00:00Z"), Date.parse("2026-11-06T14:00:00Z") + RECORDS_INTERVAL]);
	expect(pending(env)).toEqual([]);
});

test("a manual pass hands its resend to a detached scheduler without waiting an interval", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const first = session("s1", "fix/x", { files: [transcript()] });
	await sendPass(sender(env, 200, [first]).deps);
	const s2 = later(env, root, "s2");
	const next = sender(env, 200, [first, s2], () => {}, [opened(9, "fix/x", "2026-11-06T13:30:00Z")]);
	next.clock.now = Date.parse("2026-11-06T14:00:00Z");
	const { deps, run, waits, locks } = flushing(next);
	const followUps: number[] = [];
	// No ingest server, so repricing fails but the ordinary pass still discovers the PR.
	expect(await flush(deps, () => {}, { since: null, followUp: () => followUps.push(locks.size) })).toBe(false);
	expect(followUps).toEqual([0]);
	expect(waits).toEqual([]);
	expect(pending(env)).toHaveLength(1);
	await run();
	expect(waits).toEqual([RECORDS_INTERVAL]);
	expect(pending(env)).toEqual([]);
});

test("a session whose checkout is deleted names the repository and PR it started on", async () => {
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
			// Its transcript names no branch, so the one it started on heads its PR.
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
		const pulls = [opened(9, "fix/x", "2026-11-06T10:20:00Z"), opened(10, "fix/y", "2026-11-06T10:20:00Z")];
		const { deps, uploads } = sender(env, 200, sessions, () => {}, pulls);
		forkOfAcme(deps, { fork, parent: false });
		await sendPass(deps);
		expect(parseWorkerUpload(uploads[0]!.body).records.map((r) => [r.session, r.pulls, r.branch])).toEqual([
			["s1", [9], "fix/x"],
			["s2", [10], "fix/y"],
			["s3", [], "fix/x"],
			["sub", [9], "fix/x"],
			// A private fork of this public repository keeps its sub-agent's session to itself.
			...(fork ? [] : [["pushedToFork", [9], "fix/x"]]),
			...(fork ? [] : [["borrower", [9], "fix/x"]]),
		]);
	}
});

test("a session sent before a PR opened on the branch it started on is resent with that PR", async () => {
	const env = home();
	const root = checkout();
	execFileSync("git", ["-C", root, "symbolic-ref", "HEAD", "refs/heads/fix/y"]);
	const file = transcript();
	hook(
		{ hook_event_name: "SessionStart", cwd: root, session_id: "s1", source: "startup", transcript_path: file },
		{ env },
	);
	queue(stopped(root), env);
	// Its transcript names only the branch it moved to.
	const first = session("s1", "fix/x", { files: [file] });
	await sendPass(sender(env, 200, [first]).deps);
	expect(remembered(env)).toEqual(["s1"]);
	const s2 = later(env, root, "s2");
	const pr = opened(9, "fix/y", "2026-11-06T13:30:00Z");
	const next = sender(env, 200, [first, s2], () => {}, [pr]);
	next.clock.now = Date.parse("2026-11-06T14:00:00Z");
	await sendPass(next.deps);
	const resend = sender(env, 200, [first, s2], () => {}, [pr]);
	await sendPass(resend.deps);
	expect(parseWorkerUpload(resend.uploads[0]!.body).records.map((r) => [r.session, r.pulls])).toEqual([["s1", [9]]]);
});

test("a session remembered under a repository's former name is resent once a PR opens on its branch there", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const first = session("s1", "fix/x", { files: [transcript()] });
	await sendPass(sender(env, 200, [first]).deps);
	// The record was remembered before the repository moved, so it names the repository's former name.
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "remembered");
	for (const group of readdirSync(dir))
		for (const name of readdirSync(join(dir, group))) {
			const path = join(dir, group, name);
			writeFileSync(path, readFileSync(path, "utf8").replaceAll("acme/proj", "old/proj"));
		}
	const s2 = later(env, root, "s2");
	const next = sender(env, 200, [first, s2], () => {}, [opened(9, "fix/x", "2026-11-06T13:30:00Z")]);
	next.clock.now = Date.parse("2026-11-06T14:00:00Z");
	await sendPass(next.deps);
	expect(pending(env)).toHaveLength(1);
});

test("a remembered repository GitHub fails to answer for holds the group's upload back, not repeats it", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const first = session("s1", "fix/x", { files: [transcript()] });
	await sendPass(sender(env, 200, [first]).deps);
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "remembered");
	for (const group of readdirSync(dir))
		for (const name of readdirSync(join(dir, group))) {
			const path = join(dir, group, name);
			writeFileSync(path, readFileSync(path, "utf8").replaceAll("acme/proj", "broken/proj"));
		}
	const s2 = later(env, root, "s2");
	const next = sender(env, 200, [first, s2]);
	const github = next.deps.github;
	next.deps.github = () => ({
		...github(),
		fetch: (async (input: string | URL | Request, init?: RequestInit) =>
			new URL(String(input)).pathname === "/repos/broken/proj"
				? new Response("down", { status: 500 })
				: (github().fetch as typeof fetch)(input, init)) as typeof fetch,
	});
	await expect(sendPass(next.deps)).rejects.toThrow("broken/proj");
	expect(next.uploads).toEqual([]);
});

test("a pass that fails before its resends are queued reads their PRs again, even ones older than its sessions", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const first = session("s1", "fix/x", { files: [transcript()] });
	await sendPass(sender(env, 200, [first]).deps);
	expect(remembered(env)).toEqual(["s1"]);
	// The PR opens at 12:30, before s2 starts, so only the cursor's read still reaches it.
	const s2 = later(env, root, "s2");
	const pr = opened(9, "fix/x", "2026-11-06T12:30:00Z");
	const queueDir = join(env.XDG_STATE_HOME!, "quest", "records", "pending");
	// The upload succeeds, then queueing s1's resend fails: the queue's directory is a file for the rest of the pass.
	const failing = sender(
		env,
		200,
		[first, s2],
		() => {
			renameSync(queueDir, `${queueDir}.away`);
			writeFileSync(queueDir, "");
		},
		[pr],
	);
	failing.clock.now = Date.parse("2026-11-06T14:00:00Z");
	await expect(sendPass(failing.deps)).rejects.toThrow("EEXIST");
	rmSync(queueDir);
	renameSync(`${queueDir}.away`, queueDir);
	expect(pending(env)).toHaveLength(1);
	const retry = sender(env, 200, [first, s2], () => {}, [pr]);
	retry.clock.now += 120_000;
	await sendPass(retry.deps);
	expect(pending(env)).toHaveLength(1);
	const resend = sender(env, 200, [first, s2], () => {}, [pr]);
	await sendPass(resend.deps);
	expect(parseWorkerUpload(resend.uploads[0]!.body).records.map((r) => [r.session, r.pulls])).toEqual([["s1", [9]]]);
});

test("a resend names every PR its earlier upload did, even one its own window misses", async () => {
	const env = home();
	const root = checkout();
	const at = (time: string) => Date.parse(`2026-11-06T${time}:00Z`);
	// s0 starts at 10:00, so the first upload reads PR 7, last updated at 11:00; s1 starts after that update.
	queue({ ...stopped(root), session: "s0" }, env);
	writeFileSync(join(root, "s1.jsonl"), `{"type":"user","timestamp":"2026-11-06T11:30:00Z"}\n`);
	queue({ ...stopped(root), transcript: join(root, "s1.jsonl") }, env);
	const s0 = session("s0", "main", { files: [transcript()] });
	const late = { start: at("11:30"), end: at("11:50") };
	const s1 = session("s1", "quest/m0/a", {
		...late,
		files: [join(root, "s1.jsonl")],
		branches: [{ name: "quest/m0/a", first: at("11:30"), last: at("11:40") }],
	});
	const sub = session("sub", "fix/sub", {
		...late,
		parent: "s1",
		branches: [{ name: "fix/sub", first: at("11:30"), last: at("11:40") }],
	});
	const first = sender(env, 200, [s0, s1, sub]);
	await sendPass(first.deps);
	expect(parseWorkerUpload(first.uploads[0]!.body).records.map((r) => [r.session, r.pulls])).toEqual([
		["s0", []],
		["s1", [7]],
		["sub", [7]],
	]);
	// The sub-agent's PR opens, so the tree is resent, alone in its group's pass.
	const s2 = later(env, root, "s2");
	const pr = opened(11, "fix/sub", "2026-11-06T13:30:00Z");
	const next = sender(env, 200, [s0, s1, sub, s2], () => {}, [pr]);
	next.clock.now = at("14:00");
	await sendPass(next.deps);
	const resend = sender(env, 200, [s0, s1, sub, s2], () => {}, [pr]);
	await sendPass(resend.deps);
	expect(resend.windows).toEqual([new Date(late.start)]);
	expect(parseWorkerUpload(resend.uploads[0]!.body).records.map((r) => [r.session, r.pulls])).toEqual([
		["s1", [7]],
		["sub", [11]],
	]);
});

test("a moved session and a sub-agent's fresh branch wait for their own PRs; a PR on an older branch triggers nothing", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const at = (time: string) => Date.parse(`2026-11-06T${time}:00Z`);
	// s1 moved from quest/m0/a, whose PR 7 is open, to fix/y; its sub-agent works on fix/sub.
	const s1 = session("s1", "quest/m0/a", {
		files: [transcript()],
		branches: [
			{ name: "quest/m0/a", first: at("10:00"), last: at("10:10") },
			{ name: "fix/y", first: at("10:20"), last: at("10:30") },
		],
	});
	const sub = session("sub", "fix/sub", { parent: "s1" });
	const first = sender(env, 200, [s1, sub]);
	await sendPass(first.deps);
	expect(parseWorkerUpload(first.uploads[0]!.body).records.map((r) => [r.session, r.pulls])).toEqual([
		["s1", [7]],
		["sub", [7]],
	]);
	const pass = async (id: string, now: string, pulls: object[]) => {
		const s = later(env, root, id);
		const each = sender(env, 200, [s1, sub, s], () => {}, pulls);
		each.clock.now = Date.parse(`2026-11-06T${now}:00Z`);
		await sendPass(each.deps);
		const resend = sender(env, 200, [s1, sub, s], () => {}, pulls);
		await sendPass(resend.deps);
		return resend.uploads.map((u) => parseWorkerUpload(u.body).records.map((r) => [r.session, r.pulls]));
	};
	// Newest update first, as GitHub lists them.
	const pulls = [
		opened(12, "fix/y", "2026-11-06T15:30:00Z"),
		opened(11, "fix/sub", "2026-11-06T14:30:00Z"),
		opened(10, "quest/m0/a", "2026-11-06T13:30:00Z"),
	];
	// Another PR on quest/m0/a changes nothing attribution would send.
	expect(await pass("s2", "14:00", pulls.slice(2))).toEqual([]);
	// A PR on the sub-agent's branch resends the tree; s1 still waits for fix/y.
	expect(await pass("s3", "15:00", pulls.slice(1))).toEqual([
		[
			["s1", [7]],
			["sub", [11]],
		],
	]);
	expect(remembered(env)).toEqual(["s1", "s2", "s3"]);
	expect(await pass("s4", "16:00", pulls)).toEqual([
		[
			["s1", [12]],
			["sub", [11]],
		],
	]);
	expect(remembered(env)).toEqual(["s2", "s3", "s4"]);
});

test("a remembered session is forgotten once its transcript is gone or unlisted, without a notice", async () => {
	const env = home();
	const root = checkout();
	const files = [transcript(), transcript()];
	for (const id of ["gone", "unlisted"]) queue({ ...stopped(root), session: id }, env);
	const sessions = ["gone", "unlisted"].map((id, i) => session(id, `fix/${id}`, { files: [files[i]!] }));
	await sendPass(sender(env, 200, sessions).deps);
	expect(remembered(env)).toEqual(["gone", "unlisted"]);
	rmSync(files[0]!);
	const pulls = ["gone", "unlisted"].map((id, i) => opened(20 + i, `fix/${id}`, "2026-11-06T13:30:00Z"));
	const s2 = later(env, root, "s2");
	const next = sender(env, 200, [...sessions, s2], () => {}, pulls);
	next.clock.now = Date.parse("2026-11-06T14:00:00Z");
	await sendPass(next.deps);
	expect(pending(env)).toHaveLength(1);
	expect(remembered(env)).toEqual(["s2", "unlisted"]);
	// token-max no longer lists it, as once its transcript is pruned: it is dropped without a notice.
	const resend = sender(env, 200, [s2], () => {}, pulls);
	await sendPass(resend.deps);
	expect(resend.uploads).toEqual([]);
	expect(pending(env)).toEqual([]);
	expect(remembered(env)).toEqual(["s2"]);
	expect(queue(stopped(root), env).notices).toEqual([]);
});

/** Two more Kixel Quests, which a user's tokens file pairs with tokens of their own. */
const OTHER = "https://other.example";
const GONE = "https://gone.example";

/** Route a sender's requests for `OTHER` and `GONE` to the one fake store, recording each request's host and token. */
function viaHosts(deps: SendDependencies, refuse: string[] = []) {
	const hosts: { host: string; path: string; token: string }[] = [];
	const fetch = deps.fetch;
	deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const headers = init?.headers as Record<string, string>;
		hosts.push({ host: url.origin, path: url.pathname, token: headers.authorization ?? headers.Authorization! });
		if (refuse.includes(url.origin) && url.pathname === "/forge") return new Response("", { status: 401 });
		return fetch(`${URL_}${url.pathname}`, init);
	}) as typeof globalThis.fetch;
	return hosts;
}

test.each([
	["names a third Kixel Quest", "https://elsewhere.example"],
	["names none", undefined],
])("a record is sent to the Kixel Quest its hook queued it for when the sender's environment %s", async (_, named) => {
	const env = home();
	writeTokens(env, { [URL_]: "one", [OTHER]: "two", [GONE]: "three" });
	const root = checkout();
	queue({ ...stopped(root), session: "s1" }, env);
	const laterStop = stopped(root);
	writeFileSync(laterStop.transcript, `{"timestamp":"2026-11-06T10:30:00Z"}\n`);
	queue({ ...laterStop, session: "s2" }, { ...env, QUEST_KIXEL_URL: OTHER });
	queue({ ...stopped(root), session: "s3" }, { ...env, QUEST_KIXEL_URL: GONE });
	// The person removed one token after its record was queued.
	writeTokens(env, { [URL_]: "one", [OTHER]: "two" });
	const sessions = [session("s1", "quest/m0/a"), session("s2", "quest/m0/a"), session("s3", "quest/m0/a")];
	const { deps, uploads, windows } = sender({ ...env, QUEST_KIXEL_URL: named }, 200, sessions);
	const hosts = viaHosts(deps);
	expect(await sendPass(deps)).toHaveLength(2);
	expect(windows.map((window) => window.toISOString()).sort()).toEqual([
		"2026-11-06T10:00:00.000Z",
		"2026-11-06T10:30:00.000Z",
	]);
	// Queue files are named by random IDs, so the Kixel Quests are reached in no fixed order.
	const reached = hosts.filter((h) => h.path === "/records").map((h) => [h.host, h.token]);
	expect(reached.sort()).toEqual([
		[URL_, "Bearer one"],
		[OTHER, "Bearer two"],
	]);
	expect(uploads.map((u) => parseWorkerUpload(u.body).records.map((r) => r.session)).sort()).toEqual([
		["s1"],
		["s2"],
	]);
	expect(pending(env)).toEqual([]);
});

test("a resumed session's uploaded cost is independent of another destination's cutoff", async () => {
	const env = home();
	writeTokens(env, { [URL_]: "one", [OTHER]: "two" });
	const root = checkout();
	queue(stopped(root), env);
	const resumed = { ...stopped(root), session: "resumed" };
	const cutoff = Date.parse("2026-11-06T10:30:00Z");
	writeFileSync(resumed.transcript, `{"timestamp":"2026-11-06T10:30:00Z"}\n`);
	const other = { ...env, QUEST_KIXEL_URL: OTHER };
	queue(resumed, other);

	const old = session("s1", "quest/m0/a");
	const recent = session("resumed", "quest/m0/a");
	const { deps, uploads, clock } = sender(env, 200, []);
	viaHosts(deps);
	const cutoffs: number[] = [];
	deps.sessions = (since) => {
		cutoffs.push(since.getTime());
		if (since.getTime() >= cutoff) return [recent];
		// token-max aggregates both requests at the wider cutoff, with the same session end.
		return [old, { ...recent, cost: 5, models: [{ ...recent.models[0]!, input: 2, cost: 5 }] }];
	};
	await sendPass(deps);

	clock.now += RECORDS_INTERVAL;
	queue(resumed, other);
	await sendPass(deps);

	const costs = uploads
		.filter((upload) => upload.token === "Bearer two")
		.flatMap((upload) => parseWorkerUpload(upload.body).records.map((record) => record.models[0]?.cost));
	expect(costs).toEqual([2, 2]);
	// Distinct destinations with different cutoffs each run token-max, from their own cutoff.
	expect(cutoffs.slice(0, 2).sort()).toEqual([Date.parse("2026-11-06T10:00:00Z"), cutoff]);
});

test("distinct destinations with the same cutoff share one token-max export in a pass", async () => {
	const env = home();
	writeTokens(env, { [URL_]: "one", [OTHER]: "two" });
	const root = checkout();
	queue({ ...stopped(root), session: "s1" }, env);
	queue({ ...stopped(root), session: "s2" }, { ...env, QUEST_KIXEL_URL: OTHER });
	const { deps, uploads } = sender(env, 200, [session("s1", "quest/m0/a"), session("s2", "quest/m0/a")]);
	viaHosts(deps);
	const exported: string[] = [];
	const sessions = deps.sessions;
	deps.sessions = (since) => (exported.push(since.toISOString()), sessions(since));
	expect(await sendPass(deps)).toHaveLength(2);
	expect(exported).toEqual(["2026-11-06T10:00:00.000Z"]);
	expect(uploads.map((u) => parseWorkerUpload(u.body).records.map((r) => r.session)).sort()).toEqual([
		["s1"],
		["s2"],
	]);
});

test("a Kixel Quest that refuses its token drops only its own records", async () => {
	const env = home();
	writeTokens(env, { [URL_]: "one", [OTHER]: "two" });
	const root = checkout();
	queue({ ...stopped(root), session: "s1" }, env);
	queue({ ...stopped(root), session: "s2" }, { ...env, QUEST_KIXEL_URL: OTHER });
	const { deps, uploads } = sender(env, 200, [session("s1", "quest/m0/a"), session("s2", "quest/m0/a")]);
	viaHosts(deps, [OTHER]);
	const sent = await sendPass(deps);
	expect(sent.map((s) => [s.endpoint, s.refused]).sort()).toEqual([
		[ENDPOINT, false],
		[`${OTHER}/records`, true],
	]);
	expect(uploads.map((u) => parseWorkerUpload(u.body).records.map((r) => r.session))).toEqual([["s1"]]);
	expect(pending(env)).toEqual([]);
});

test("a failing Kixel Quest keeps its records without holding back another's", async () => {
	const env = home();
	writeTokens(env, { [URL_]: "one", [OTHER]: "two" });
	const root = checkout();
	queue({ ...stopped(root), session: "s1" }, env);
	queue({ ...stopped(root), session: "s2" }, { ...env, QUEST_KIXEL_URL: OTHER });
	const { deps, uploads } = sender(env, 200, [session("s1", "quest/m0/a"), session("s2", "quest/m0/a")]);
	const fetch = deps.fetch;
	deps.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
		String(input).startsWith(OTHER)
			? new Response("down", { status: 503 })
			: fetch(input, init)) as typeof globalThis.fetch;
	await expect(sendPass(deps)).rejects.toThrow(OTHER);
	expect(uploads).toHaveLength(1);
	expect(pending(env)).toHaveLength(1);
});

test("each Kixel Quest that does not serve a repository says so once, whichever said it first", async () => {
	const env = home();
	writeTokens(env, { [URL_]: "one", [OTHER]: "two" });
	const root = checkout();
	queue({ ...stopped(root), session: "s1" }, env);
	queue({ ...stopped(root), session: "s2" }, { ...env, QUEST_KIXEL_URL: OTHER });
	const { deps } = sender(env, 200, [session("s1", "quest/m0/a"), session("s2", "quest/m0/a")], undefined, [], []);
	viaHosts(deps);
	expect(await sendPass(deps)).toEqual([]);
	expect(pending(env)).toEqual([]);
	const [notice] = queue({ ...stopped(root), session: "s3" }, env).notices;
	expect(notice).toContain(`${URL_} does not serve acme/proj`);
	expect(notice).toContain(`${OTHER} does not serve acme/proj`);
});

test("an agy advisor's session, which token-max cannot read, is priced from its queued tokens and kept for its PR", async () => {
	const env = home();
	const root = checkout();
	const start = Date.parse("2026-11-06T10:00:00Z");
	const untracked = {
		model: "gemini-4-neon",
		effort: "high",
		input: 1000,
		cached: 400,
		output: 90,
		end: start + 60_000,
	};
	const advising = (session: string, pull: string | null, branch: string) =>
		queue({ harness: "agy", session, cwd: root, start, pull, branch, role: "advising", untracked }, env);
	advising("on-pr", "https://github.com/acme/proj/pull/7", "quest/m0/a");
	// Queued twice, as a resend does, it is still one record.
	advising("early", null, "fix/x");
	advising("early", null, "fix/x");
	const first = sender(env, 200, []);
	await sendPass(first.deps);
	const records = parseWorkerUpload(first.uploads[0]!.body).records;
	// The queue lists its files in no set order, so sessions that start together go by their IDs.
	expect(records.map((r) => [r.harness, r.session, r.pulls, r.role, r.models[0]!.cacheRead])).toEqual([
		["agy", "early", [], "advising", 400],
		["agy", "on-pr", [7], "advising", 400],
	]);
	expect(records[1]!.models[0]!.cost).toBeCloseTo((600 * 3 + 400 * 0.15 + 90 * 15) / 1e6);
	expect(records[1]!.complete).toBe(true);
	// With no transcript to prune, it waits for a PR on its branch through later passes.
	expect(remembered(env)).toEqual(["early"]);
	const s2 = later(env, root, "s2");
	await sendPass(sender(env, 200, [s2]).deps);
	expect(remembered(env)).toEqual(["early", "s2"]);
	const pr = opened(9, "fix/x", "2026-11-06T13:30:00Z");
	const s3 = later(env, root, "s3");
	await sendPass(sender(env, 200, [s2, s3], () => {}, [pr]).deps);
	const resend = sender(env, 200, [s2, s3], () => {}, [pr]);
	await sendPass(resend.deps);
	expect(parseWorkerUpload(resend.uploads[0]!.body).records.map((r) => [r.session, r.pulls, r.role])).toEqual([
		["early", [9], "advising"],
	]);
});

test("an Antigravity conversation its hooks kept is sent on its PR from token-max's record, never its queued tokens too", async () => {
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
	// `quest advise` queued the same conversation with the tokens its turn reported, which token-max's record outranks.
	queue(
		{
			harness: "agy",
			session: "c1",
			cwd: root,
			start: Date.parse("2026-11-06T10:00:00Z"),
			pull: null,
			branch: "quest/m0/a",
			untracked: {
				model: "gemini-4-neon",
				effort: "high",
				input: 5,
				cached: 0,
				output: 1,
				end: Date.parse("2026-11-06T10:05:00Z"),
			},
		},
		env,
	);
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
	const records = parseWorkerUpload(uploads[0]!.body).records;
	expect(records.map((r) => [r.harness, r.session, r.pulls, r.branch, r.cost, r.complete, r.routing])).toEqual([
		["agy", "c1", [7], "quest/m0/a", 7, true, routing],
		// A model token-max cannot price leaves the child's cost a lower bound.
		["agy", "child", [7], "quest/m0/a", 0, false, null],
	]);
});

test("an agy agent's reported tokens outlast its own Stop hook's entry where token-max lists no transcript", async () => {
	const env = home();
	const root = checkout();
	const path = join(tempDir(), "transcript.jsonl");
	writeFileSync(path, `{"step_index":0,"created_at":"2026-11-06T10:00:00Z"}\n`);
	const start = Date.parse("2026-11-06T10:00:00Z");
	const untracked = {
		model: "gemini-4-neon",
		effort: "high",
		input: 100,
		cached: 0,
		output: 10,
		end: start + 60_000,
	};
	// Queue files list in no set order, so several sessions make either order of the two entries show.
	const ids = ["w1", "w2", "w3", "w4", "w5", "w6"];
	for (const session of ids) {
		queue({ harness: "agy", session, transcript: path, cwd: root }, env);
		queue({ harness: "agy", session, cwd: root, start, pull: null, branch: "quest/m0/a", untracked }, env);
		queue({ harness: "agy", session, transcript: path, cwd: root }, env);
	}
	const { deps, uploads } = sender(env, 200, []);
	await sendPass(deps);
	const records = parseWorkerUpload(uploads[0]!.body).records;
	expect(records.map((r) => [r.session, r.branch, r.models[0]!.output])).toEqual(
		ids.map((id) => [id, "quest/m0/a", 10]),
	);
});

/** A transcript in which the session asked one question and the person took the recommendation a minute later. */
function askedTranscript(): string {
	const questions = [
		{
			question: "Which store?",
			header: "Store",
			multiSelect: false,
			options: [{ label: "R2 (Recommended)" }, { label: "D1" }],
		},
	];
	return transcriptFile(
		[
			{
				type: "assistant",
				timestamp: "2026-11-06T10:15:00Z",
				message: { content: [{ type: "tool_use", id: "q", name: "AskUserQuestion", input: { questions } }] },
			},
			{
				type: "user",
				timestamp: "2026-11-06T10:16:00Z",
				cwd: "/w",
				message: { role: "user", content: [{ type: "tool_result", tool_use_id: "q", content: "answered" }] },
				toolUseResult: { questions, answers: { "Which store?": "R2 (Recommended)" } },
			},
		]
			.map((line) => JSON.stringify(line))
			.join("\n") + "\n",
	);
}

/** `deps` with Kixel Quest's `POST /decisions` answering each status of `answers` in turn, the last one repeating. */
function decisionsAnswer(deps: SendDependencies, answers: (number | "malformed" | { refused: string[] })[]) {
	const posts: { token: string; body: unknown }[] = [];
	const fetch = deps.fetch;
	deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		if (String(input) !== `${URL_}/decisions`) return fetch(input, init);
		expect(init?.redirect).toBe("error");
		posts.push({
			token: String((init?.headers as Record<string, string>).authorization),
			body: parseDecisions(JSON.parse(String(init?.body))),
		});
		const answer = answers[Math.min(posts.length - 1, answers.length - 1)]!;
		if (answer === "malformed") return new Response("{}", { status: 200 });
		return typeof answer === "number"
			? new Response("", { status: answer })
			: new Response(JSON.stringify({ decisions: 1, refused: answer.refused }), { status: 200 });
	}) as typeof globalThis.fetch;
	return posts;
}

test("the sender posts each session's asked decisions after its records, retrying a 5xx with the records", async () => {
	const env = home();
	await updateLogin(URL_, env, () => ({ token: "secret", transcripts: true }));
	queue(stopped(checkout()), env);
	const { deps, uploads, clock } = sender(env, 200, [session("s1", "quest/m0/a", { files: [askedTranscript()] })]);
	const posts = decisionsAnswer(deps, [503, { refused: [] }]);
	await expect(sendPass(deps)).rejects.toThrow(`${URL_}/decisions answered 503`);
	expect(pending(env)).toHaveLength(1);
	clock.now += 60_000;
	expect(await sendPass(deps)).toEqual([
		{ endpoint: ENDPOINT, repository: "acme/proj", records: 1, decisions: 1, refused: false },
	]);
	expect(uploads).toHaveLength(2);
	expect(posts).toHaveLength(2);
	expect(posts[1]).toEqual({
		token: "Bearer secret",
		body: {
			decisions: [
				expect.objectContaining({
					repository: "acme/proj",
					number: 7,
					session: "s1",
					index: 1,
					title: "scope question",
					actor: expect.objectContaining({
						role: "implementing",
						harness: "claude",
						model: "m",
						effort: "high",
					}),
					recommended: null,
					picked: null,
					answer: "agreed",
					load: { prompts: 1, waiting: 0, answerMs: 60_000 },
					// The quest that queued the stop names the rules.
					rulesVersion: "dev",
				}),
			],
		},
	});
	expect(pending(env)).toEqual([]);
});

test("the sender posts each Agent: entry its session introduced into a PR body it posted as one unasked decision", async () => {
	const env = home();
	await updateLogin(URL_, env, () => ({ token: "secret", transcripts: true }));
	queue(stopped(checkout()), env);
	const lines = [
		// The session read an entry another session already posted, which it carries without claiming.
		{
			type: "user",
			timestamp: "2026-11-06T10:20:00Z",
			message: {
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "v",
						content: "## Decisions\n\n- Agent: kept the old flag\n",
					},
				],
			},
		},
		{
			type: "assistant",
			timestamp: "2026-11-06T10:21:00Z",
			message: {
				content: [
					{
						type: "tool_use",
						id: "e",
						name: "Bash",
						input: {
							command:
								"gh pr edit 7 --body \"$(cat <<'EOF'\n## Decisions\n\n- Agent: kept the old flag\n- Agent: named the new one plainly\nEOF\n)\"",
						},
					},
				],
			},
		},
	];
	const transcript =
		readFileSync(askedTranscript(), "utf8") + lines.map((line) => JSON.stringify(line)).join("\n") + "\n";
	const { deps } = sender(env, 200, [session("s1", "quest/m0/a", { files: [transcriptFile(transcript)] })]);
	const posts = decisionsAnswer(deps, [{ refused: [] }]);
	expect(await sendPass(deps)).toEqual([expect.objectContaining({ records: 1, decisions: 2 })]);
	expect((posts[0]!.body as { decisions: unknown[] }).decisions).toEqual([
		expect.objectContaining({
			number: 7,
			index: 1,
			surfaced: true,
			category: "scope",
		}),
		// Indexed apart from the asked one, so neither replaces the other.
		expect.objectContaining({
			number: 7,
			session: "s1",
			index: 1,
			at: "2026-11-06T10:21:00.000Z",
			title: "local-choice entry",
			category: "local-choice",
			surfaced: false,
			answer: null,
			load: { prompts: 1, waiting: 0, answerMs: null },
		}),
	]);
	expect(JSON.stringify(posts)).not.toContain("flag");
	expect(JSON.stringify(posts)).not.toContain("plainly");
});

test("a failed read of the PRs' body history backs the group off before anything is sent, so nothing goes twice", async () => {
	const env = home();
	await updateLogin(URL_, env, () => ({ token: "secret", transcripts: true }));
	const root = checkout();
	queue(stopped(root), env);
	const { deps, uploads, clock } = sender(env, 200, [session("s1", "quest/m0/a", { files: [askedTranscript()] })]);
	const github = deps.github;
	let history = 422;
	deps.github = () => {
		const base = github();
		return {
			...base,
			fetch: (async (input: string | URL | Request, init?: RequestInit) =>
				new URL(String(input)).pathname === "/graphql" && history !== 200
					? new Response("", { status: history })
					: (base.fetch as typeof fetch)(input, init)) as typeof fetch,
		};
	};
	const posts = decisionsAnswer(deps, [{ refused: [] }]);
	await expect(sendPass(deps)).rejects.toThrow();
	expect(uploads).toHaveLength(0);
	expect(posts).toEqual([]);
	expect(pending(env)).toHaveLength(1);
	history = 200;
	clock.now += 60_000;
	expect(await sendPass(deps)).toEqual([expect.objectContaining({ records: 1, decisions: 1, refused: false })]);
	expect(uploads).toHaveLength(1);
	expect(posts).toHaveLength(1);
	expect(pending(env)).toEqual([]);
});

test("decisions never hold back records or refuse the token: what they fail on is said once and dropped", async () => {
	const env = home();
	await updateLogin(URL_, env, () => ({ token: "secret", transcripts: true }));
	const root = checkout();
	const pass = async (answer: number | { refused: string[] }, files = [askedTranscript()]) => {
		queue(stopped(root), env);
		const { deps } = sender(env, 200, [session("s1", "quest/m0/a", { files })]);
		decisionsAnswer(deps, [answer]);
		const sent = await sendPass(deps);
		expect(sent).toEqual([expect.objectContaining({ records: 1, refused: false })]);
		expect(pending(env)).toEqual([]);
		return queue(stopped(root), env).notices.join("\n");
	};
	expect(await pass({ refused: ["decision acme/proj claude s1#1: only people who can push"] })).toContain(
		"left out 1 decisions of acme/proj",
	);
	expect(await pass({ refused: ["decision acme/proj claude s1#1: only people who can push"] })).not.toContain(
		"left out",
	);
	expect(await pass(401)).toContain(`${URL_}/decisions refused acme/proj's decisions (401)`);
	expect(await pass(404)).not.toContain("refused acme/proj's decisions");
	expect(await pass({ refused: [] }, [transcriptFile('{"type":"user","human"\n')])).toContain(
		"claude session s1 was sent without its decisions",
	);
	// The token still works.
	expect(existsSync(join(env.XDG_STATE_HOME!, "quest", "records", "refused"))).toBe(false);
});

test("decisions are posted only while the origin's transcript consent is on, with no PR body history read without it", async () => {
	const env = home();
	const root = checkout();
	const sent = async (stage: string) => {
		queue(stopped(root), env);
		const { deps } = sender(env, 200, [session("s1", "quest/m0/a", { files: [askedTranscript()] })]);
		const github = deps.github;
		let graphql = 0;
		deps.github = () => {
			const base = github();
			return {
				...base,
				fetch: (async (input: string | URL | Request, init?: RequestInit) => {
					if (new URL(String(input)).pathname === "/graphql") graphql++;
					return (base.fetch as typeof fetch)(input, init);
				}) as typeof fetch,
			};
		};
		const posts = decisionsAnswer(deps, [{ refused: [] }]);
		const [pass] = await sendPass(deps);
		return { stage, records: pass!.records, decisions: pass!.decisions, posts: posts.length, graphql };
	};
	// No consent yet: records only.
	expect(await sent("declined")).toEqual({ stage: "declined", records: 1, decisions: 0, posts: 0, graphql: 0 });
	await updateLogin(URL_, env, () => ({ token: "secret", transcripts: true }));
	const agreed = await sent("agreed");
	expect([agreed.records, agreed.decisions, agreed.posts]).toEqual([1, 1, 1]);
	expect(agreed.graphql).toBeGreaterThan(0);
	// Opting out stops the next pass's decisions.
	await setupTelemetry({ transcripts: false }, { env, say: () => {} });
	expect(await sent("opted out")).toEqual({ stage: "opted out", records: 1, decisions: 0, posts: 0, graphql: 0 });
});

test("decisions stop with the consent they are read under: a transcript 403, or an opt-out while a pass is in flight", async () => {
	const run = async (change: "refused" | "opt-out") => {
		const env = home();
		await updateLogin(URL_, env, () => ({ token: "secret", transcripts: true }));
		const root = checkout();
		let graphql = 0;
		let n = 0;
		// A new session each pass, so no decision of the last is cached with its PR's history.
		const pass = async () => {
			const id = `s${++n}`;
			queue({ ...stopped(root), session: id }, env);
			const { deps } = sender(
				env,
				200,
				[session(id, "quest/m0/a", { files: [askedTranscript()] })],
				() => {},
				[],
				["acme/proj"],
				change === "refused" ? 403 : 200,
			);
			const github = deps.github;
			deps.github = () => {
				const base = github();
				return {
					...base,
					fetch: (async (input: string | URL | Request, init?: RequestInit) => {
						if (new URL(String(input)).pathname === "/graphql") graphql++;
						return (base.fetch as typeof fetch)(input, init);
					}) as typeof fetch,
				};
			};
			if (change === "opt-out") {
				const upload = deps.fetch;
				deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
					const response = await upload(input, init);
					if (String(input) === ENDPOINT)
						await setupTelemetry({ transcripts: false }, { env, say: () => {} });
					return response;
				}) as typeof globalThis.fetch;
			}
			const posts = decisionsAnswer(deps, [{ refused: [] }]);
			const [sent] = await sendPass(deps);
			expect(sent!.decisions).toBe(0);
			return posts.length;
		};
		// The decisions were built before the consent went, but are not posted.
		expect(await pass()).toBe(0);
		expect(graphql).toBeGreaterThan(0);
		graphql = 0;
		expect(await pass()).toBe(0);
		expect(graphql).toBe(0);
	};
	await run("refused");
	await run("opt-out");
});

test.each([false, true])(
	"a decision post over Kixel Quest's size limit is split (opt-out after the first: %p)",
	async (optOut) => {
		const env = home();
		await updateLogin(URL_, env, () => ({ token: "secret", transcripts: true }));
		queue(stopped(checkout()), env);
		const long = "x".repeat(150);
		const many = Array.from({ length: 6000 }, (_, i) => ({
			question: `${long} ${i}?`,
			header: "H",
			multiSelect: false,
			options: [{ label: `${long} (Recommended)` }],
		}));
		const path = transcriptFile(
			[
				{
					type: "assistant",
					timestamp: "2026-11-06T10:05:00Z",
					message: {
						content: [{ type: "tool_use", id: "q", name: "AskUserQuestion", input: { questions: many } }],
					},
				},
				{
					type: "user",
					timestamp: "2026-11-06T10:06:00Z",
					cwd: "/w",
					message: {
						role: "user",
						content: [{ type: "tool_result", tool_use_id: "q", content: "answered" }],
					},
					toolUseResult: {
						questions: many,
						answers: Object.fromEntries(many.map((q) => [q.question, `${long} (Recommended)`])),
					},
				},
			]
				.map((line) => JSON.stringify(line))
				.join("\n") + "\n",
		);
		const { deps } = sender(env, 200, [session("s1", "quest/m0/a", { files: [path] })]);
		// A malformed answer to one post is said, and the rest are still sent.
		const posts = decisionsAnswer(deps, ["malformed", { refused: [] }]);
		if (optOut) {
			const post = deps.fetch;
			deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
				const response = await post(input, init);
				if (String(input) === `${URL_}/decisions`)
					await setupTelemetry({ transcripts: false }, { env, say: () => {} });
				return response;
			}) as typeof globalThis.fetch;
		}
		const [sent] = await sendPass(deps);
		if (optOut) {
			// Withdrawn while the first post was in flight: the rest are not sent, nor counted.
			expect(posts).toHaveLength(1);
			expect(sent!.decisions).toBeLessThan(6000);
			return;
		}
		expect(posts.length).toBeGreaterThan(1);
		const sizes = posts.map((p) => JSON.stringify(p.body).length);
		expect(Math.max(...sizes)).toBeLessThan(1024 * 1024);
		expect(posts.flatMap((p) => (p.body as { decisions: unknown[] }).decisions)).toHaveLength(6000);
	},
);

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
	{ flags: ["--arm", "B", "--cohort", "m-writer-effort"], arm: "B", cohort: "m-writer-effort", passed: [] },
	{ flags: ["--plan-advice", "advised"], arm: null, cohort: null, passed: [], planAdvice: true },
	{ flags: ["--plan-advice", "control"], arm: null, cohort: null, passed: [], planAdvice: false },
] satisfies ({ flags: string[] } & Pick<Routing, "arm" | "cohort" | "passed" | "planAdvice">)[])(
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
			expect(run(...brief, ...flags).stderr).toContain("the environment names no claude session");
			stubEnv("CLAUDE_CODE_SESSION_ID", "s1");
			const unbound = run(...brief, ...flags);
			expect(unbound.code).toBe(2);
			expect(unbound.stderr).toContain("with the Quest hook installed");
			expect(run(...brief, ...flags, "--claude-session", "sub")).toEqual({ code: 0, stdout: "", stderr: "" });
			const invalid = run(...brief, "--arm", "A", "--claude-session", "sub");
			expect(invalid.code).toBe(2);
			expect(invalid.stderr).toContain("the routing's arm and cohort go together");
		} finally {
			unstubAllEnvs();
		}
		queue(stopped(cwd), env);
		const { deps, uploads } = sender(env, 200, [
			session("s1", "quest/m0/a"),
			session("sub", "quest/m0/a", { parent: "s1" }),
		]);
		await sendPass(deps);
		const records = parseWorkerUpload(uploads[0]!.body).records;
		const { planAdvice: _draw, ...legacy } = routing;
		expect(Object.fromEntries(records.map((r) => [r.session, r.routing]))).toEqual({ s1: null, sub: legacy });
		const ingest = { ...ingestHome(), XDG_STATE_HOME: env.XDG_STATE_HOME };
		queue(stopped(cwd), ingest);
		const pass = store(ingest, [session("s1", "quest/m0/a"), session("sub", "quest/m0/a", { parent: "s1" })], []);
		await sendPass(pass.deps);
		expect(pass.bodies[0]!.records.find((r) => r.session === "sub")?.routing).toEqual(routing);
	},
);

test("invalid routing fails at its source, with a review seat still queued", () => {
	const env = home();
	const routing: Routing = {
		size: "M",
		picked: { harness: "claude", model: "claude-opus-5-5", effort: "medium" },
		arm: "B",
		cohort: null,
		passed: [],
	};
	expect(() => saveRouting(env, "claude", "s2", routing)).toThrow("the routing's arm and cohort go together");
	const seat = queue(
		{
			harness: "codex",
			session: "seat",
			cwd: checkout(),
			start: Date.parse("2026-11-06T10:00:00Z"),
			pull: null,
			branch: "quest/m0/a",
			role: "reviewing",
			routing,
		},
		env,
	);
	expect(seat).toEqual({
		queued: true,
		notices: [expect.stringContaining("cannot keep this session's routing: malformed session record")],
	});
});

test("the sender's hourly heartbeat names each session it saw end, once, and beats with none", async () => {
	const env = home();
	const root = checkout();
	const { deps, beats, beat, clock } = sender(env, 200, [session("s1", "quest/m0/a"), session("s2", "quest/m0/a")]);
	// Nothing ended yet still beats, so a quiet host shows it runs.
	expect(await heartbeat(deps)).toEqual([{ endpoint: `${URL_}/heartbeats`, ended: 0 }]);
	queue(stopped(root), env);
	await sendPass(deps);
	// Within the hour, the sessions wait for the next beat.
	expect(await heartbeat(deps)).toEqual([]);
	clock.now += HEARTBEAT_INTERVAL;
	expect(await heartbeat(deps)).toEqual([{ endpoint: `${URL_}/heartbeats`, ended: 1 }]);
	expect(beats.map((b) => b.body.ended)).toEqual([
		[],
		[{ repository: "acme/proj", harness: "claude", session: "s1" }],
	]);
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
	await expect(heartbeat(deps)).rejects.toThrow(`${URL_}/heartbeats answered 500`);
	beat.status = 200;
	expect(await heartbeat(deps)).toEqual([{ endpoint: `${URL_}/heartbeats`, ended: 2 }]);
	expect(beats.at(-1)!.body.ended).toEqual([
		{ repository: "acme/proj", harness: "claude", session: "s2" },
		{ repository: "acme/proj", harness: "claude", session: "s3" },
	]);

	// A refused token is said, as a refused upload is, and sends no more heartbeats, or records.
	clock.now += HEARTBEAT_INTERVAL;
	beat.status = 401;
	await expect(heartbeat(deps)).rejects.toThrow(`${URL_} refused this host's token (401)`);
	clock.now += HEARTBEAT_INTERVAL;
	const sent = beats.length;
	expect(await heartbeat(deps)).toEqual([]);
	expect(beats).toHaveLength(sent);
});

test("ingest posts records and opted-in decisions with the static token while transcripts stay local", async () => {
	const env = home();
	env.QUEST_INGEST_URL = URL_;
	env.QUEST_INGEST_TOKEN = "static";
	await updateLogin(URL_, env, () => ({ token: "secret", transcripts: true }));
	const root = checkout();
	for (const enabled of [undefined, true, false]) {
		if (enabled !== undefined) await setupTelemetry({ decisions: enabled }, { env, say: () => {} });
		queue(stopped(root), env);
		const { deps, asked, transcripts } = sender(env, 200, [
			session("s1", "quest/m0/a", { files: [askedTranscript()] }),
		]);
		const worker = deps.fetch;
		const posted: string[] = [];
		deps.fetch = (async (input, init) => {
			if (String(input) === URL_ + "/forge") return worker(input, init);
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer static");
			expect(init?.method).toBe("POST");
			posted.push(new URL(String(input)).pathname);
			// Records carry the ID of the repository the sender resolved their name to.
			if (String(input).endsWith("/ingest/records"))
				expect(parseUpload(JSON.parse(String(init?.body))).repositoryId).toBe(1001);
			return Response.json({ rows: {} });
		}) as typeof fetch;
		const [sent] = await sendPass(deps);
		expect(sent?.decisions).toBe(enabled ? 1 : 0);
		expect(posted).toEqual(enabled ? ["/ingest/records", "/ingest/decisions"] : ["/ingest/records"]);
		expect(asked).toEqual(["Bearer secret"]);
		expect(transcripts).toEqual([]);
	}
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
	const file = join(
		dir,
		pending(env).find((name) => !before.has(name))!,
	);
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

test("the legacy Worker is sent records without their quest version, which it refuses", async () => {
	const env = home();
	queue(stopped(checkout()), env);
	const { deps, uploads } = sender(env, 200, [session("s1", "quest/m0/a")]);
	await sendPass(deps);
	const records = (uploads[0]!.body as { records: Record<string, unknown>[] }).records;
	expect(records.map((r) => [r.session, "rulesVersion" in r])).toEqual([["s1", false]]);
});

test("an ingest host whose Kixel Quest sign-in is refused drops its queued records and says so once", async () => {
	const env = home();
	env.QUEST_INGEST_URL = URL_;
	env.QUEST_INGEST_TOKEN = "static";
	const root = checkout();
	expect(queue(stopped(root), env).queued).toBe(true);
	const { deps } = sender(env, 200, [session("s1", "quest/m0/a")]);
	const posted: string[] = [];
	deps.fetch = (async (input) => {
		posted.push(String(input));
		return new Response("", { status: 401 });
	}) as typeof fetch;
	await sendPass(deps);
	expect(posted).toEqual([`${URL_}/forge`]);
	expect(pending(env)).toEqual([]);
	expect(queue(stopped(root), env).notices).toEqual([
		expect.stringContaining(`${URL_} refused this host's token (401), so it is sent no more session records`),
	]);
	expect(queue(stopped(root), env)).toEqual({ notices: [], queued: false });
});

test("an ingest 422 for one repository's coverage backs off only its group, keeping its records and the token", async () => {
	const env = home();
	env.QUEST_INGEST_URL = URL_;
	env.QUEST_INGEST_TOKEN = "static";
	const root = checkout();
	queue(stopped(root), env);
	const other = checkout();
	execFileSync("git", ["-C", other, "remote", "set-url", "origin", "https://github.com/acme/other.git"]);
	queue({ ...stopped(other), session: "s2" }, env);
	const sessions = [session("s1", "quest/m0/a"), session("s2", "main", { repositories: ["acme/other"] })];
	const { deps } = sender(env, 200, sessions, undefined, [], ["acme/proj", "acme/other"]);
	const worker = deps.fetch;
	const stored: number[] = [];
	deps.fetch = (async (input, init) => {
		if (!String(input).endsWith("/ingest/records")) return worker(input, init);
		const { repositoryId } = JSON.parse(String(init?.body)) as RecordUpload;
		if (repositoryId === 1002) return Response.json({ error: "not admitted here" }, { status: 422 });
		stored.push(repositoryId);
		return Response.json({ rows: {} });
	}) as typeof fetch;
	await expect(sendPass(deps)).rejects.toThrow("answered 422");
	expect(stored).toEqual([1001]);
	expect(pending(env)).toHaveLength(1);
	// The token still sends: a later stop queues, which a refused one would not.
	expect(queue({ ...stopped(root), session: "s3" }, env).queued).toBe(true);
});

test("records queued for the production Worker drain to configured ingest", async () => {
	const worker = "https://kixel.quest";
	const env = home();
	writeTokens(env, { [worker]: "legacy", [URL_]: "other" });
	const root = checkout();
	for (const id of ["s1", "s2"]) {
		expect(queue({ ...stopped(root), session: id }, { ...env, QUEST_KIXEL_URL: worker }).queued).toBe(true);
	}
	const backlog = pending(env);
	expect(backlog).toHaveLength(2);
	const ingest = "https://ingest.example";
	const endpoint = `${ingest}/ingest/records`;
	env.QUEST_INGEST_URL = ingest;
	env.QUEST_INGEST_TOKEN = "expired";
	const first = session("s1", "fix/x", { files: [transcript()] });
	const second = session("s2", "quest/m0/a");
	const { deps } = sender(env, 200, [first, second]);
	const requests: string[] = [];
	const uploads: RecordUpload[] = [];
	deps.fetch = (async (input, init) => {
		const url = String(input);
		requests.push(url);
		const token = new Headers(init?.headers).get("authorization");
		if (url === `${worker}/forge`) {
			expect(init?.method).toBe("GET");
			expect(token).toBe("Bearer legacy");
			return Response.json({ login: "me", repositories: ["acme/proj"] });
		}
		expect(url).toBe(endpoint);
		expect(init?.method).toBe("POST");
		if (token === "Bearer expired") return new Response("", { status: 401 });
		expect(token).toBe("Bearer static");
		const upload = parseUpload(JSON.parse(String(init?.body)));
		expect(upload.repositoryId).toBe(1001);
		uploads.push(upload);
		return Response.json({ rows: {} });
	}) as typeof fetch;
	const batch = { endpoint, repository: "acme/proj", records: 2, decisions: 0 };
	expect(await sendPass(deps)).toEqual([{ ...batch, refused: true }]);
	expect(pending(env)).toEqual(backlog);
	expect(await sendPass(deps)).toEqual([]);
	expect(pending(env)).toEqual(backlog);
	env.QUEST_INGEST_TOKEN = "static";
	expect(await sendPass(deps)).toEqual([{ ...batch, refused: false }]);
	expect(uploads[0]?.records.map(({ session }) => session).sort()).toEqual(["s1", "s2"]);
	expect(pending(env)).toEqual([]);
	expect(await sendPass(deps)).toEqual([]);
	expect(requests).toEqual([`${worker}/forge`, endpoint, `${worker}/forge`, endpoint]);

	// A new stop queued directly to ingest sees the migrated session's PR and queues its resend to ingest.
	const third = later(env, root, "s3");
	const pr = opened(9, "fix/x", "2026-11-06T13:30:00Z");
	const next = sender(env, 200, [first, second, third], () => {}, [pr]);
	next.clock.now = Date.parse("2026-11-06T14:00:00Z");
	const forge = next.deps.fetch;
	next.deps.fetch = ((input, init) =>
		String(input) === `${URL_}/forge` ? forge(input, init) : deps.fetch(input, init)) as typeof fetch;
	await sendPass(next.deps);
	expect(uploads[1]?.records.map((r) => r.session)).toEqual(["s3"]);
	expect(pending(env)).toHaveLength(1);
	await sendPass(next.deps);
	expect(uploads[2]?.records.map((r) => [r.session, r.pulls])).toEqual([["s1", [9]]]);
	expect(pending(env)).toEqual([]);
});

test("a migrated stop retried for its unfinished transcript waits, as the cutover backlog does, on a refused ingest credential", async () => {
	const worker = "https://kixel.quest";
	const env = home();
	writeTokens(env, { [worker]: "legacy", [URL_]: "other" });
	const root = checkout();
	expect(queue(stopped(root), { ...env, QUEST_KIXEL_URL: worker }).queued).toBe(true);
	const backlog = pending(env);
	const ingest = "https://ingest.example";
	const endpoint = `${ingest}/ingest/records`;
	env.QUEST_INGEST_URL = ingest;
	env.QUEST_INGEST_TOKEN = "static";
	const file = transcript();
	appendFileSync(file, '{"type":"assistant"');
	const s1 = session("s1", "quest/m0/a", { cwd: root, files: [file], complete: false, deferredBytes: 19 });
	const { deps } = sender(env, 200, [s1]);
	const tokens: (string | null)[] = [];
	deps.fetch = (async (input, init) => {
		const url = String(input);
		// Its eligibility stays with the production Worker it was queued for.
		if (url === `${worker}/forge`) return Response.json({ login: "me", repositories: ["acme/proj"] });
		expect(url).toBe(endpoint);
		const token = new Headers(init?.headers).get("authorization");
		tokens.push(token);
		return token === "Bearer static" ? Response.json({ rows: {} }) : new Response("", { status: 401 });
	}) as typeof fetch;
	// The unfinished transcript gives the harness another pass to finish writing.
	await sendPass(deps);
	expect(pending(env)).toEqual(backlog);
	env.QUEST_INGEST_TOKEN = "expired";
	await sendPass(deps);
	expect(pending(env)).toEqual(backlog);
	await sendPass(deps);
	expect(pending(env)).toEqual(backlog);
	env.QUEST_INGEST_TOKEN = "static";
	await sendPass(deps);
	expect(pending(env)).toEqual([]);
	expect(tokens).toEqual(["Bearer static", "Bearer expired", "Bearer static"]);
});

test.each([
	["after", "a.json", "z.json", ""],
	["before", "z.json", "a.json", ""],
	["after", "a.json", "z.json", "acme/other"],
	["before", "z.json", "a.json", "acme/other"],
])(
	"a session queued to both the production Worker and ingest keeps the PR either copy recorded, uploaded %s the pinned copy (%s, %s, push %s)",
	async (_order, first, last, push) => {
		const worker = "https://kixel.quest";
		const ingest = "https://ingest.example";
		const endpoint = `${ingest}/ingest/records`;
		const env = home();
		writeTokens(env, { [worker]: "legacy", [URL_]: "other" });
		const root = checkout();
		const start = Date.parse("2026-11-06T10:00:00Z");
		const reviewed = { harness: "claude", session: "rev", cwd: root, start, role: "reviewing" as const };
		// Recorded before its PR opened, then resumed after cutover and recorded on it.
		expect(queue({ ...reviewed, pull: null, branch: "wip/q" }, { ...env, QUEST_KIXEL_URL: worker }).queued).toBe(
			true,
		);
		const [unpinned] = pending(env);
		const hooks = { ...env, QUEST_INGEST_URL: ingest, QUEST_INGEST_TOKEN: "static" };
		// Resumed later, so the ingest queue's own cutoff is later than the backlog's.
		if (push)
			execFileSync("git", [
				"-C",
				root,
				"remote",
				"set-url",
				"--push",
				"origin",
				`https://github.com/${push}.git`,
			]);
		const resumed = { ...reviewed, start: start + 30 * 60_000 };
		expect(queue({ ...resumed, pull: "https://github.com/acme/proj/pull/8", branch: "fix/y" }, hooks).queued).toBe(
			true,
		);
		const [pinned] = pending(env).filter((name) => name !== unpinned);
		// Queues are read in file order, which decides which copy's pass uploads last.
		const dir = join(env.XDG_STATE_HOME!, "quest", "records", "pending");
		renameSync(join(dir, pinned!), join(dir, first));
		renameSync(join(dir, unpinned!), join(dir, last));
		// Whichever queue is merged second must still check its child's original destination.
		const second = first === "a.json" ? { ...env, QUEST_KIXEL_URL: worker } : hooks;
		queue({ ...stopped(root), harness: "codex", session: "private" }, second);
		const child = pending(env).find((name) => name !== first && name !== last)!;
		renameSync(join(dir, child), join(dir, "zz.json"));
		env.QUEST_INGEST_URL = ingest;
		env.QUEST_INGEST_TOKEN = "static";
		const pr = opened(8, "fix/y", "2026-11-06T11:30:00Z");
		const { deps } = sender(
			env,
			200,
			[
				session("rev", "kix-review/1"),
				session("private", "fix/y", { harness: "codex", recorded: true, repositories: ["me/proj"] }),
			],
			() => {},
			[pr],
		);
		forkOfAcme(deps, { fork: true, parent: false });
		// Both queues post to the one ingest, so they upload once from its earliest cutoff after one token-max export.
		const exported: string[] = [];
		const sessions = deps.sessions;
		deps.sessions = (since) => (exported.push(since.toISOString()), sessions(since));
		const uploads: RecordUpload[] = [];
		deps.fetch = (async (input, init) => {
			const url = String(input);
			if (url === `${worker}/forge` || url === `${URL_}/forge`)
				return Response.json({ login: "me", repositories: ["acme/proj"] });
			expect(url).toBe(endpoint);
			uploads.push(parseUpload(JSON.parse(String(init?.body))));
			return Response.json({ rows: {} });
		}) as typeof fetch;
		await sendPass(deps);
		expect(exported).toEqual(["2026-11-06T10:00:00.000Z"]);
		expect(uploads.map((u) => u.records.map((r) => [r.session, r.pulls]))).toEqual([[["rev", [8]]]]);
		expect(pending(env)).toEqual([]);
	},
);

test.each([
	["custom Worker to ingest", undefined, "https://ingest.example"],
	["distinct ingest origins", "https://staging.example", "https://ingest.example"],
	["ingest to Worker", URL_, undefined],
])("records wait across %s, and the flush says so once", async (_mode, from, to) => {
	const env = home();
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
			`session records queued for ${from ? `${from}/ingest` : URL_} wait, since this flush posts to ${to ? `${to}/ingest` : URL_}`,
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

test("ingest record posts fill up to the size limit exactly, leave out only a record over it alone, and drop only a refused post", async () => {
	const env = home();
	env.QUEST_INGEST_URL = URL_;
	env.QUEST_INGEST_TOKEN = "static";
	queue(stopped(checkout()), env);
	const { deps } = sender(env, 200, [session("s1", "quest/m0/a")]);
	const worker = deps.fetch;
	let upload: RecordUpload | undefined;
	deps.fetch = (async (input, init) => {
		if (String(input) === URL_ + "/forge") return worker(input, init);
		upload = JSON.parse(String(init?.body));
		return Response.json({ rows: {} });
	}) as typeof fetch;
	await sendPass(deps);
	const one = upload!;
	expect(one.records).toHaveLength(1);
	// A second session of the same size.
	const two = {
		...one,
		records: [one.records[0]!, { ...one.records[0]!, session: one.records[0]!.session!.replace("s1", "s2") }],
	};
	const sizes: number[] = [];
	const fetch = (async (_input, init) => {
		sizes.push(Buffer.byteLength(String(init?.body)));
		return Response.json({ rows: {} });
	}) as typeof globalThis.fetch;
	const exact = (body: RecordUpload) => Buffer.byteLength(JSON.stringify(body));
	const post = (body: RecordUpload, limit: number) =>
		postIngest(fetch, URL_ + "/ingest/records", "static", body, limit);
	expect((await post(one, exact(one))).oversized.size).toBe(0);
	expect((await post(two, exact(two))).oversized.size).toBe(0);
	expect(sizes).toEqual([exact(one), exact(two)]);
	sizes.length = 0;
	// One byte less splits the pair, and leaves out a record that alone is over it.
	expect((await post(two, exact(two) - 1)).oversized.size).toBe(0);
	expect(sizes).toEqual([exact(one), exact(one)]);
	expect((await post(one, exact(one) - 1)).oversized.size).toBe(1);

	// A post refused for good drops only its own records: the ones after it still post. A failure a retry may fix stops
	// them, and is the answer, so the whole group is retried.
	const three = {
		...two,
		records: [...two.records, { ...one.records[0]!, session: one.records[0]!.session!.replace("s1", "s3") }],
	};
	const answers = (statuses: number[]) => {
		const sent: number[] = [];
		const fetch = (async () => {
			const status = statuses[sent.length]!;
			sent.push(status);
			return new Response("{}", { status });
		}) as unknown as typeof globalThis.fetch;
		return { sent, fetch };
	};
	const refused = answers([200, 400, 200]);
	const settled = await postIngest(refused.fetch, URL_ + "/ingest/records", "static", three, exact(one));
	expect(refused.sent).toEqual([200, 400, 200]);
	expect(settled.response?.status).toBe(200);
	expect([...settled.refused!.records]).toEqual([three.records[1]!]);
	const failing = answers([400, 503, 200]);
	const retried = await postIngest(failing.fetch, URL_ + "/ingest/records", "static", three, exact(one));
	expect(failing.sent).toEqual([400, 503]);
	expect(retried.response?.status).toBe(503);
	// With every post refused, nothing was stored.
	const all = await postIngest(answers([413, 400, 400]).fetch, URL_ + "/ingest/records", "static", three, exact(one));
	expect(all.response).toBeNull();
	expect(all.refused?.records.size).toBe(3);
});

test("a refused ingest post drops only its own sessions, and the stored ones still send their decisions", async () => {
	const ingestEnv = async () => {
		const env = home();
		env.QUEST_INGEST_URL = URL_;
		env.QUEST_INGEST_TOKEN = "static";
		await updateLogin(URL_, env, () => ({ token: "secret", transcripts: true }));
		await setupTelemetry({ decisions: true }, { env, say: () => {} });
		return env;
	};
	const sessions = [
		session("s1", "quest/m0/a", { files: [askedTranscript()] }),
		session("s2", "fix/sub", { parent: "s1", files: [askedTranscript()] }),
	];
	// One session's post, sized first, sets a limit that fits one record and not two.
	const probe = await ingestEnv();
	queue(stopped(checkout()), probe);
	const sized = sender(probe, 200, [sessions[0]!]);
	let one = 0;
	const probeWorker = sized.deps.fetch;
	sized.deps.fetch = (async (input, init) => {
		if (String(input).endsWith("/ingest/records")) one = Buffer.byteLength(String(init?.body));
		return String(input) === URL_ + "/forge" ? probeWorker(input, init) : Response.json({ rows: {} });
	}) as typeof fetch;
	await sendPass(sized.deps);
	expect(one).toBeGreaterThan(0);

	const env = await ingestEnv();
	const root = checkout();
	queue(stopped(root), env);
	const { deps } = sender(env, 200, sessions);
	const worker = deps.fetch;
	const posted: string[] = [];
	const decided: string[] = [];
	deps.fetch = (async (input, init) => {
		if (String(input) === URL_ + "/forge") return worker(input, init);
		const body = JSON.parse(String(init?.body));
		if (String(input).endsWith("/decisions")) {
			decided.push(...new Set<string>(body.decisions.map((d: { session: string }) => d.session)));
			return Response.json({ rows: {} });
		}
		const sessions = body.records.map((r: { session: string }) => r.session);
		posted.push(...sessions);
		return sessions.includes("s1") ? new Response("bad record", { status: 400 }) : Response.json({ rows: {} });
	}) as typeof fetch;
	const records = INGEST.records as { limit: number };
	const limit = records.limit;
	records.limit = one + 128;
	let sent: Awaited<ReturnType<typeof sendPass>>;
	try {
		sent = await sendPass(deps);
	} finally {
		records.limit = limit;
	}
	expect(posted.sort()).toEqual(["s1", "s2"]);
	expect(decided).toEqual(["s2"]);
	expect(remembered(env)).toEqual(["s1"]);
	expect(sent).toEqual([expect.objectContaining({ records: 1, decisions: 1, refused: false })]);
	expect(pending(env)).toEqual([]);
	expect(queue({ ...stopped(root), session: "s3" }, env).notices).toEqual([
		expect.stringContaining(`${URL_}/ingest/records refused 1 session records (400); dropped: bad record`),
	]);
});

test("hooks and a flush read ingest.json alike, and a queue keeps its origin when the file names another", async () => {
	const env = home();
	const configure = (url: string) =>
		writeFileSync(ingestPath(env), JSON.stringify({ url, token: "static" }), { mode: 0o600 });
	configure(URL_);
	const root = checkout();
	expect(queue(stopped(root), env).queued).toBe(true);
	// Moved to another server before the sender ran: the queued records wait rather than go there.
	configure("https://other.example");
	const { deps, uploads } = sender(env, 200, [session("s1", "quest/m0/a")]);
	await sendPass(deps);
	expect(queue(stopped(root), env).notices).toEqual([
		expect.stringContaining(
			`session records queued for ${URL_}/ingest wait, since this flush posts to https://other.example/ingest`,
		),
	]);
	expect(uploads).toEqual([]);
	expect(pending(env).length).toBeGreaterThan(0);
	// Back on the server they were queued for, they post with the file's token.
	configure(URL_);
	const worker = deps.fetch;
	const posted: string[] = [];
	deps.fetch = (async (input, init) => {
		if (String(input) === URL_ + "/forge") return worker(input, init);
		expect(new Headers(init?.headers).get("authorization")).toBe("Bearer static");
		posted.push(new URL(String(input)).pathname);
		return Response.json({ rows: {} });
	}) as typeof fetch;
	await sendPass(deps);
	expect(posted).toEqual(["/ingest/records"]);
});

/**
 * Rewrite `ingest.json` to the next of `urls` (null removes it) each time a read of the ingest settings starts, then
 * keep the last, so a pass deciding from more than one read sees the file change between them.
 */
function flipIngest(env: NodeJS.ProcessEnv, urls: (string | null)[]): () => number {
	let reads = 0;
	Object.defineProperty(env, "QUEST_INGEST_TOKEN", {
		enumerable: false,
		get() {
			const url = urls[Math.min(reads++, urls.length - 1)];
			if (url === null) rmSync(ingestPath(env), { force: true });
			else writeFileSync(ingestPath(env), JSON.stringify({ url, token: "static" }), { mode: 0o600 });
			return undefined;
		},
	});
	return () => reads;
}

test("a pass routes and authorizes from one read of ingest.json, so an edit mid-pass drops no queued stop", async () => {
	const env = home();
	writeFileSync(ingestPath(env), JSON.stringify({ url: URL_, token: "static" }), { mode: 0o600 });
	const root = checkout();
	expect(queue(stopped(root), env).queued).toBe(true);
	// Edited away and back between reads: a pass reading the destination and token separately settled the stop unsent.
	const reads = flipIngest(env, [URL_, URL_, "https://other.example", URL_]);
	const { deps } = sender(env, 200, [session("s1", "quest/m0/a")]);
	const worker = deps.fetch;
	const posted: string[] = [];
	deps.fetch = (async (input, init) => {
		if (String(input) === URL_ + "/forge") return worker(input, init);
		expect(new Headers(init?.headers).get("authorization")).toBe("Bearer static");
		posted.push(new URL(String(input)).pathname);
		return Response.json({ rows: {} });
	}) as typeof fetch;
	await sendPass(deps);
	expect(reads()).toBeGreaterThan(0);
	expect(posted).toEqual(["/ingest/records"]);
	expect(pending(env)).toEqual([]);
});

test("a Worker queue posts to the Worker when ingest.json appears after its pass read the settings", async () => {
	const env = home();
	const root = checkout();
	expect(queue(stopped(root), env).queued).toBe(true);
	flipIngest(env, [null, null, "https://ingest.example"]);
	const { deps, uploads } = sender(env, 200, [session("s1", "quest/m0/a")]);
	await sendPass(deps);
	expect(uploads.map((u) => u.token)).toEqual(["Bearer secret"]);
	expect(pending(env)).toEqual([]);
});

/** Each remembered session's kept file, by session. */
const rememberedFiles = (env: NodeJS.ProcessEnv) => {
	const dir = join(env.XDG_STATE_HOME!, "quest", "records", "remembered");
	return new Map(
		readdirSync(dir)
			.flatMap((group) => readdirSync(join(dir, group)).map((name) => join(dir, group, name)))
			.map((path) => {
				const kept = JSON.parse(readFileSync(path, "utf8")) as { pending: Pending; incomplete?: string };
				return [kept.pending.session, kept] as const;
			}),
	);
};

/** `s` priced by a token-max that lacks its model's rates, or by one that has them. */
const unpriced = (s: Session): Session => ({
	...s,
	models: [{ ...s.models[0]!, model: "new-model", cost: 0, complete: false }],
	cost: 0,
	complete: false,
});
const repriced = (s: Session): Session => ({
	...s,
	models: [{ ...s.models[0]!, model: "new-model", cost: 3, complete: true }],
	cost: 3,
	complete: true,
});

test("a session priced incompletely is sent again once per new token-max, keeping its stop's review, rules, and tokens", async () => {
	const env = home();
	const root = checkout();
	const start = Date.parse("2026-11-06T10:00:00Z");
	const review = {
		harness: "claude",
		session: "rev",
		cwd: root,
		start,
		branch: "quest/m0/a",
		role: "reviewing" as const,
	};
	queue({ ...review, pull: "https://github.com/acme/proj/pull/7" }, env);
	queue({ ...stopped(root), session: "stuck" }, env);
	const end = Date.parse("2026-11-06T11:00:00Z");
	queue(
		{
			harness: "agy",
			session: "advisor",
			cwd: root,
			start,
			pull: "https://github.com/acme/proj/pull/7",
			branch: "quest/m0/a",
			role: "advising",
			untracked: { model: "unknown-model", effort: "high", end, input: 9, output: 2, cached: 0 },
		},
		env,
	);
	queue({ ...stopped(root), session: "exact" }, env);
	const files = { rev: [transcript()], stuck: [transcript()], exact: [transcript()] };
	const at = (id: keyof typeof files, tail = "kix-review/1") => session(id, tail, { files: files[id] });
	const old = [unpriced(at("rev")), unpriced(at("stuck", "quest/m0/a")), at("exact", "quest/m0/a")];
	const sent = (pass: ReturnType<typeof sender>) =>
		pass.uploads.flatMap((u) =>
			parseWorkerUpload(u.body).records.map((r) => [r.session, r.role, r.pulls, r.cost, r.complete]),
		);

	const first = sender(env, 200, old);
	await sendPass(first.deps);
	expect(pending(env)).toEqual([]);
	// The exact session needs nothing; every incomplete one keeps its whole stop and the token-max that priced it.
	const kept = rememberedFiles(env);
	expect([...kept.keys()].sort()).toEqual(["advisor", "rev", "stuck"]);
	expect(kept.get("rev")).toMatchObject({
		incomplete: "0.1.0",
		pending: { reviewed: { pull: "https://github.com/acme/proj/pull/7", branch: "quest/m0/a", role: "reviewing" } },
	});
	expect(kept.get("advisor")!.pending.untracked).toMatchObject({ model: "unknown-model", input: 9 });
	for (const each of kept.values()) {
		expect(each.pending.rules).toBeString();
		expect(each.pending.read).toBeNumber();
	}

	// The same token-max sends nothing again.
	const same = sender(env, 200, old);
	await sendPass(same.deps);
	expect(same.uploads).toEqual([]);

	// A new one requeues each once: the review keeps its PR and role, priced exactly now, and is forgotten.
	const fresh = [repriced(at("rev")), unpriced(at("stuck", "quest/m0/a")), at("exact", "quest/m0/a")];
	const upgraded = sender(env, 200, fresh);
	upgraded.deps.tokenMaxVersion = () => "0.2.0";
	await sendPass(upgraded.deps);
	expect(sent(upgraded).sort()).toEqual([
		["advisor", "advising", [7], expect.any(Number), false],
		["rev", "reviewing", [7], 3, true],
		["stuck", "implementing", [7], 0, false],
	]);
	expect(upgraded.windows).toEqual([new Date(start)]);
	expect(pending(env)).toEqual([]);
	const after = rememberedFiles(env);
	expect([...after.keys()].sort()).toEqual(["advisor", "stuck"]);
	expect(after.get("stuck")).toMatchObject({ incomplete: "0.2.0" });
	expect({ ...after.get("advisor")!.pending, queued: "" }).toEqual({ ...kept.get("advisor")!.pending, queued: "" });

	// Still incomplete under it, they are not retried on every pass.
	const again = sender(env, 200, fresh);
	again.deps.tokenMaxVersion = () => "0.2.0";
	await sendPass(again.deps);
	expect(again.uploads).toEqual([]);
});

test("automatic repricing keeps archived rollouts until attribution expires and preserves independent PR waits", async () => {
	const env = home();
	const root = checkout();
	const dir = tempDir();
	mkdirSync(join(dir, "sessions"));
	mkdirSync(join(dir, "archived_sessions"));
	const path = join(dir, "sessions", "rollout-old.jsonl");
	const archive = join(dir, "archived_sessions", "rollout-old.jsonl");
	writeFileSync(path, readFileSync(transcript()));
	const sessions = (file: string) => [
		unpriced(session("s1", "quest/m0/a", { files: [file] })),
		unpriced(session("waiting", "fix/x", { files: [file] })),
	];
	queue(stopped(root), env);
	queue({ ...stopped(root), session: "waiting" }, env);
	await sendPass(sender(env, 200, sessions(path)).deps);
	renameSync(path, archive);
	const next = sender(env, 200, sessions(archive));
	next.deps.tokenMaxVersion = () => "new";
	await sendPass(next.deps);
	expect(next.uploads).toHaveLength(1);
	next.clock.now += ROUTING_AGE;
	next.deps.tokenMaxVersion = () => "newer";
	await sendPass(next.deps);
	expect(next.uploads).toHaveLength(1);
	expect(remembered(env)).toEqual(["waiting"]);
	expect(rememberedFiles(env).get("waiting")!.incomplete).toBeUndefined();
});

test("a broken pricing index or version probe reports failure without blocking queued uploads", async () => {
	const env = home();
	const root = checkout();
	const sent = sender(env, 200, [unpriced(session("s1", "quest/m0/a", { files: [transcript()] }))]);
	queue(stopped(root), env);
	await sendPass(sent.deps);
	const stray = join(env.XDG_STATE_HOME!, "quest", "records", "remembered", "bad");
	mkdirSync(stray);
	writeFileSync(join(stray, "bad.json"), "{}");
	queue(stopped(root), env);
	await expect(sendPass(sent.deps)).rejects.toThrow("holds no remembered session");
	expect(sent.uploads).toHaveLength(2);
	rmSync(stray, { recursive: true });
	sent.deps.tokenMaxVersion = () => {
		throw new Error("version failed");
	};
	queue(stopped(root), env);
	await expect(sendPass(sent.deps)).rejects.toThrow("version failed");
	expect(sent.uploads).toHaveLength(3);
	expect(pending(env)).toEqual([]);
});

test("an incomplete session whose transcript is gone is forgotten, not queued, on a token-max upgrade", async () => {
	const env = home();
	const root = checkout();
	queue(stopped(root), env);
	const file = transcript();
	await sendPass(sender(env, 200, [unpriced(session("s1", "quest/m0/a", { files: [file] }))]).deps);
	expect(remembered(env)).toEqual(["s1"]);
	rmSync(file);
	const upgraded = sender(env, 200, []);
	upgraded.deps.tokenMaxVersion = () => "0.2.0";
	await sendPass(upgraded.deps);
	expect(upgraded.uploads).toEqual([]);
	expect(pending(env)).toEqual([]);
	expect(remembered(env)).toEqual([]);
});

/** A record the store holds, as an older pass sent it for a detached reviewer. */
const storedRecord = (id: string, extra: Partial<SessionRecord> = {}): SessionRecord => ({
	harness: "codex",
	session: id,
	parent: null,
	repository: "acme/proj",
	branch: "fix/x",
	quest: null,
	pulls: [5],
	role: "reviewing",
	models: [
		{
			model: "new-model",
			effort: "high",
			input: 1,
			cacheWrite: 0,
			cacheRead: 0,
			output: 1,
			cost: 0,
			complete: false,
		},
	],
	cost: 0,
	complete: false,
	start: "2026-11-06T10:00:00.000Z",
	end: "2026-11-06T11:00:00.000Z",
	waits: [],
	gated: [],
	shell: null,
	split: null,
	routing: {
		size: "M",
		picked: { harness: "codex", model: "gpt", effort: "high" },
		arm: null,
		cohort: null,
		passed: [],
	},
	rulesVersion: "0.30.0",
	...extra,
});

/** A user whose host sends to, and queries, one ingest server. */
const ingestHome = () => ({ ...home(), QUEST_INGEST_URL: URL_, QUEST_INGEST_TOKEN: "static", QUEST_QUERY_TOKEN: "q" });

/**
 * An ingest host's sender whose query server stores `stored`, by repository ID, recording each SQL and upload, and
 * refusing uploads naming a repository in `stale` as the store refuses one it no longer admits under that name.
 */
function store(
	env: NodeJS.ProcessEnv,
	sessions: Session[],
	stored: { id: number; record: SessionRecord }[],
	stale: string[] = [],
) {
	const pass = sender(env, 200, sessions);
	const worker = pass.deps.fetch;
	const sql: string[] = [];
	const bodies: RecordUpload[] = [];
	const down = { query: false };
	pass.deps.fetch = (async (input, init) => {
		const url = String(input);
		if (url === `${URL_}/forge`) return worker(input, init);
		if (url === `${URL_}/api/query?format=json`) {
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer q");
			if (down.query) return new Response("down", { status: 503 });
			const text = String(init?.body);
			sql.push(text);
			const line = (row: object) => `${JSON.stringify(row)}\n`;
			const asked = [...text.matchAll(/\('(\w+)', '([\w-]+)'\)/g)].map((m) => `${m[1]}\0${m[2]}`);
			const rows = asked.length
				? stored
						.filter(({ record }) => asked.includes(`${record.harness}\0${record.session}`))
						.map(({ id, record }) =>
							line({
								harness: record.harness,
								session: record.session,
								repository_id: String(id),
								raw: JSON.stringify(record),
							}),
						)
				: stored.map(({ record }) =>
						line({
							harness: record.harness,
							session: record.session,
							start_ms: String(Date.parse(record.start)),
						}),
					);
			return new Response(rows.join(""));
		}
		// A flush's heartbeat and quota steps, which these tests leave failing.
		if (url !== `${URL_}/ingest/records`) return new Response("not here", { status: 404 });
		expect(new Headers(init?.headers).get("authorization")).toBe("Bearer static");
		const body = parseUpload(JSON.parse(String(init?.body)));
		if (stale.includes(body.records[0]!.repository))
			return new Response("repository acme/old (id 1001) is not one the Kixel Quest App admits here", {
				status: 422,
			});
		bodies.push(body);
		return Response.json({ rows: {} });
	}) as typeof fetch;
	return { ...pass, sql, bodies, down };
}

test("--reprice-incomplete reprices only stored incomplete records with transcripts here, keeping all else as stored", async () => {
	const env = ingestHome();
	const root = checkout();
	queue({ ...stopped(root), session: "kept" }, env);
	const codex = (id: string, extra: Partial<Session> = {}) =>
		session(id, "fix/x", { harness: "codex", files: [transcript()], ...extra });
	const kept = session("kept", "quest/m0/a", { files: [transcript()] });
	// The host first sends one incomplete session itself, so it is remembered for a token-max upgrade.
	const before = store(env, [unpriced(kept)], []);
	await sendPass(before.deps);
	expect(remembered(env)).toEqual(["kept"]);
	const remembering = rememberedFiles(env).get("kept");

	const sessions = [
		repriced(codex("old")),
		unpriced(codex("unknown")),
		codex("exact"),
		repriced(kept),
		repriced(codex("moved")),
		repriced(codex("orphan")),
	];
	const stored = [
		{ id: 1001, record: storedRecord("old") },
		// token-max still cannot price it, so it is not resent.
		{ id: 1001, record: storedRecord("unknown") },
		// Another host's: token-max lists no transcript for it here.
		{ id: 1001, record: storedRecord("elsewhere") },
		{ id: 1001, record: storedRecord("kept", { harness: "claude", role: "implementing", pulls: [7] }) },
		// Sent before its repository was renamed, so the store no longer admits it under that name.
		{ id: 1001, record: storedRecord("moved", { repository: "acme/old" }) },
		// Neither its sender nor the store's name history names its repository.
		{ id: 0, record: storedRecord("orphan", { repository: "acme/gone" }) },
	];
	const pass = store(env, sessions, stored, ["acme/old"]);
	const done = await repriceIncomplete(pass.deps, Date.parse("2026-11-01T00:00:00Z"));
	expect(done).toEqual({
		stored: 6,
		local: 5,
		sent: 2,
		exact: 2,
		unread: [
			"codex session orphan: the store resolves acme/gone to no repository",
			`${URL_}/ingest/records refused 1 records of acme/old: repository acme/old (id 1001) is not one the Kixel Quest App admits here`,
		],
	});
	expect(pass.sql[0]).toContain("NOT (complete AND arrayAll(m -> tupleElement(m, 'complete'), models))");
	expect(pass.sql[0]).toContain(`start >= fromUnixTimestamp64Milli(toInt64(${Date.parse("2026-11-01T00:00:00Z")}))`);
	expect(pass.sql[0]).toContain("FROM sessions FINAL");
	expect(pass.sql[1]).toContain("aliases[repository]");
	expect(pass.sql[1]).toContain(
		"FROM sessions FINAL WHERE (harness, session) IN (('codex', 'old'), ('codex', 'unknown'), ('claude', 'kept'), ('codex', 'moved'), ('codex', 'orphan')) AND NOT (complete",
	);
	expect(pass.windows).toEqual([new Date("2026-11-06T10:00:00Z")]);
	// Only its pricing changes: the detached reviewer's and the remembered session's role, PR, routing, and rules
	// stay as stored.
	const patched = (record: SessionRecord, s: Session) => ({
		...record,
		models: [s.models[0]!],
		cost: 3,
		complete: true,
	});
	expect(pass.bodies).toEqual([
		{
			repositoryId: 1001,
			records: [
				patched(storedRecord("old"), repriced(codex("old"))),
				patched(storedRecord("kept", { harness: "claude", role: "implementing", pulls: [7] }), repriced(kept)),
			],
			breakages: [],
		},
	]);
	// Nothing is queued, and the remembered session is left for the upgrade path.
	expect(pending(env)).toEqual([]);
	expect(rememberedFiles(env).get("kept")).toEqual(remembering);
});

test("a manual pass bypasses a sleeping scheduler, uses the caller's query token and flushes even on failure", async () => {
	const env = ingestHome();
	const root = checkout();
	const old = session("old", "fix/x", {
		harness: "codex",
		files: [transcript()],
	});
	const pass = store(env, [repriced(old), session("s1", "quest/m0/a")], [{ id: 1001, record: storedRecord("old") }]);
	const { deps, run, waits } = flushing(pass);
	await run();
	const lines: string[] = [];
	const manual = () =>
		flush(deps, (line) => lines.push(line), {
			since: null,
			followUp: () => {
				throw new Error("unexpected follow-up");
			},
		});
	queue(stopped(root), env);
	await run({
		...deps,
		env: { ...env, QUEST_QUERY_TOKEN: "other" },
		sleep: async (ms) => {
			await manual();
			pass.clock.now += ms;
		},
	});
	expect(lines[0]).toContain("sent 1 priced afresh");
	expect(pass.bodies.map((b) => b.records.map((r) => r.session))).toEqual([["old"], ["s1"]]);
	expect(waits).toEqual([]);
	pass.down.query = true;
	queue(stopped(root), env);
	lines.length = 0;
	expect(await manual()).toBe(false);
	expect(lines[0]).toContain("503");
	expect(lines[1]).toContain("sent 1 records");
	expect(pending(env)).toEqual([]);
});

test("a manual pass waits for a killed holder and preserves the request through repricing", async () => {
	const env = ingestHome();
	const pass = store(env, [], []);
	const { deps, locks } = flushing(pass);
	queue(stopped(checkout()), env);
	const path = join(flushRequest(env), "..", "lock");
	locks.add(path);
	const events: string[] = [];
	const fetch = deps.fetch;
	deps.fetch = (async (input, init) => {
		if (String(input).includes("/api/query"))
			events.push(`query: ${locks.has(path)} ${existsSync(flushRequest(env))}`);
		return fetch(input, init);
	}) as typeof fetch;
	deps.sleep = async () => {
		if (!locks.delete(path)) throw new Error("unexpected wait");
		events.push("holder died");
	};
	await flush(deps, () => {}, { since: null, followUp: () => {} });
	expect(events).toEqual(["holder died", "query: true true"]);
	expect(locks.size).toBe(0);
});

test("a scheduler rechecks the request after losing the pass lock to a manual flush", async () => {
	const pass = store(ingestHome(), [], []);
	const { deps, run, log } = flushing(pass);
	let raced = false;
	await run({
		...deps,
		lock: async (path) => {
			if (!raced && path === join(flushRequest(deps.env), "..", "lock")) {
				raced = true;
				await flush(deps, () => {}, { since: null, followUp: () => {} });
			}
			return deps.lock(path);
		},
	});
	expect(pass.sql).toHaveLength(1);
	expect(log).toEqual([]);
});

test("--reprice-incomplete fails before reading anything without an ingest server, or querying another", async () => {
	const env = home();
	const { deps } = sender(env, 200, []);
	await expect(repriceIncomplete(deps, null)).rejects.toThrow("none is configured");
	Object.assign(env, { QUEST_INGEST_URL: URL_, QUEST_INGEST_TOKEN: "static" });
	writeFileSync(
		join(env.XDG_CONFIG_HOME!, "quest", "query.json"),
		JSON.stringify({ url: "https://other.example", token: "q" }),
		{ mode: 0o600 },
	);
	await expect(repriceIncomplete(deps, null)).rejects.toThrow(
		"the query server https://other.example is not the ingest server",
	);
});

test("a protected breaker caller still sends metrics after opting in", async () => {
	const env = home();
	env.CODEX_THREAD_ID = "caller";
	const root = checkout();
	const file = transcriptFile('{"timestamp":"2026-11-06T10:00:00Z"}\n');
	expect(protectCaller(env)).toBe(false);
	saveStarted(env, "codex", "caller", {
		origin: "acme/proj",
		repositories: ["acme/proj"],
		branch: "quest/m0/a",
		transcript: file,
	});
	expect(protectCaller({ ...env, CLAUDE_CODE_SESSION_ID: "parent" })).toBe(false);
	expect(protectCaller(env)).toBe(true);
	await updateLogin(URL_, env, () => ({ token: "secret", transcripts: true }));
	queue({ cwd: root, harness: "codex", session: "caller", transcript: file }, env);
	const { deps, transcripts, uploads } = sender(env, 200, [
		session("caller", "quest/m0/a", { harness: "codex", files: [file] }),
	]);
	await sendPass(deps);
	expect(parseWorkerUpload(uploads[0]!.body).records[0]?.session).toBe("caller");
	expect(transcripts).toEqual([]);
});
