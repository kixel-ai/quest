// The ingest transcript sender end to end: `quest setup --transcripts`, a stop hook, and `quest records flush` passes,
// posting through the real ingest routes into ClickHouse, with only GitHub, Kixel Quest's `/forge`, and token-max
// faked. Synthetic transcripts stand in for a harness's.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, expect, test } from "bun:test";

import { INGEST, REFERENCE_LINE, parseTranscript } from "@kixel-ai/quest-core/core";

import { type SendDependencies, queue, sendPass } from "../../cli/src/send";
import { setupTelemetry } from "../../cli/src/telemetry-config";
import type { Session } from "../../cli/src/usage";
import { writeTokens } from "../../../test/kixel-fakes";
import { tempDir } from "../../../test/teardown";
import { ingestTokens, tokenDigests } from "../src/auth";
import { routes } from "../src/main";
import { type Connection, insert, rows } from "../src/shared/clickhouse";
import { sharedClickHouse } from "./clickhouse";

const SECRET = "laptop-token";
const KIXEL = "https://kixel.example";
const REPOSITORY_ID = 1001;
const HOUR = 3_600_000;
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

let db: Connection;
const servers: ReturnType<typeof Bun.serve>[] = [];
/** Two ingest origins over one store, so a test can tell which origin a transcript went to. */
let origin: string;
let other: string;

beforeAll(async () => {
	const clickhouse = await sharedClickHouse();
	db = clickhouse.db;
	const at = "2000-01-01T00:00:00Z";
	await insert(db, "repository_names", [{ repository_id: REPOSITORY_ID, name: "acme/proj", at, source: "seed" }]);
	await insert(db, "app_repositories", [{ repository_id: REPOSITORY_ID, installation: 1, admitted: true, at }]);
	for (let i = 0; i < 2; i++)
		servers.push(
			Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				...routes({
					query: { readonly: clickhouse.reader, tokens: tokenDigests(digest("query-token")) },
					ingest: {
						db,
						tokens: ingestTokens(`kixelated:1@laptop=${digest(SECRET)}`),
						taskCacheTokens: tokenDigests(digest("cache-token")),
						oidc: null,
						now: () => Date.now(),
					},
				}),
			}),
		);
	[origin, other] = servers.map((s) => s.url.origin) as [string, string];
});

afterAll(async () => {
	for (const server of servers) await server.stop(true);
});

/** A checkout that uses Quest, with a GitHub origin. */
function checkout(): string {
	const dir = tempDir();
	execFileSync("git", ["init", "-q", dir]);
	execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/acme/proj.git"]);
	writeFileSync(join(dir, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	return dir;
}

/** A host signed in to Kixel Quest, posting to the ingest server at `at`. */
function host(at = origin): NodeJS.ProcessEnv {
	const env = {
		XDG_STATE_HOME: tempDir(),
		XDG_CONFIG_HOME: tempDir(),
		QUEST_KIXEL_URL: KIXEL,
		QUEST_INGEST_URL: at,
		QUEST_INGEST_TOKEN: SECRET,
	};
	mkdirSync(join(env.XDG_STATE_HOME, "quest", "records", "pending"), { recursive: true });
	writeTokens(env, { [KIXEL]: "secret" });
	return env;
}

const line = (at: number, text: string) =>
	`${JSON.stringify({ type: "user", timestamp: new Date(at).toISOString(), message: { role: "user", content: text } })}\n`;

/** A transcript file starting at `start` with `lines` lines. */
function transcript(start: number, lines: string[], name = "t.jsonl"): string {
	const path = join(tempDir(), name);
	writeFileSync(path, lines.map((text, i) => line(start + i * 1000, text)).join(""));
	return path;
}

/** token-max's listing of a session in acme/proj on a PR's branch. */
const session = (id: string, files: string[], start: number, cwd: string, parent: string | null = null): Session => ({
	host: null,
	harness: "claude",
	id,
	parent,
	review: false,
	cwd,
	repositories: ["acme/proj"],
	branches: [{ name: "quest/m0/a", first: start, last: start + 60_000 }],
	start,
	end: start + HOUR,
	models: [{ model: "m", effort: "high", input: 1, cacheWrite: 0, cacheRead: 0, output: 1, cost: 2, complete: true }],
	cost: 2,
	complete: true,
	skippedLines: 0,
	files,
});

/** Each transcript chunk posted, by origin. */
type Posted = { origin: string; session: string; file: string; offset: number; lines: number };

/** Sender dependencies for `env`, faking GitHub, `/forge`, and token-max, with the ingest servers real. */
function sender(env: NodeJS.ProcessEnv, sessions: Session[], now: number) {
	const posted: Posted[] = [];
	const json = (value: unknown) => Response.json(value);
	const github = async (input: string | URL | Request) => {
		const url = new URL(String(input));
		if (url.pathname === "/repos/acme/proj")
			return json({
				id: REPOSITORY_ID,
				owner: { login: "acme" },
				name: "proj",
				default_branch: "main",
				clone_url: "https://github.com/acme/proj.git",
				ssh_url: "git@github.com:acme/proj.git",
				fork: false,
				private: false,
			});
		if (url.pathname === "/repos/acme/proj/pulls")
			return json([
				{
					number: 7,
					html_url: "https://github.com/acme/proj/pull/7",
					title: "A",
					head: { ref: "quest/m0/a", repo: { full_name: "acme/proj" } },
					state: "open",
					draft: true,
					merged_at: null,
					created_at: new Date(now - 2 * HOUR).toISOString(),
					updated_at: new Date(now - HOUR).toISOString(),
					closed_at: null,
					body: "",
				},
			]);
		return new Response("not found", { status: 404 });
	};
	/** Wraps each request to an ingest server, as a test replaces it. */
	let intercept = (input: string, init: RequestInit | undefined): Promise<Response> => fetch(input, init);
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
		sessions: () => sessions,
		waits: () => [],
		now: () => now,
		interval: 60_000,
		fetch: (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url === `${KIXEL}/forge`) return json({ login: "me", repositories: ["acme/proj"] });
			if (url.endsWith(INGEST.transcripts.path)) {
				const chunk = parseTranscript(JSON.parse(String(init?.body)));
				posted.push({
					origin: new URL(url).origin,
					session: chunk.session,
					file: chunk.file,
					offset: chunk.offset,
					lines: chunk.text.split("\n").length - 1,
				});
			}
			return intercept(url, init);
		}) as typeof fetch,
	};
	return {
		deps,
		posted,
		intercept: (next: typeof intercept) => {
			intercept = next;
		},
	};
}

/** The stored lines of `session`, joined back into each file's text. */
async function stored(session: string): Promise<Record<string, string>> {
	const lines = await rows<{ file: string; byte_offset: number; line: string }>(
		db,
		`SELECT file, byte_offset, line FROM transcripts FINAL WHERE session = {session:String} ORDER BY file, byte_offset`,
		{ param_session: session },
	);
	const files: Record<string, string> = {};
	for (const { file, line } of lines) files[file] = (files[file] ?? "") + `${line}\n`;
	return files;
}

/** Queue `id`'s stop, as the stop hook does, then run one flush pass. */
async function stop(env: NodeJS.ProcessEnv, root: string, file: string, id: string, deps: SendDependencies) {
	expect(queue({ harness: "claude", session: id, transcript: file, cwd: root }, env).queued).toBe(true);
	return sendPass(deps);
}

test("an opted-in host's new session uploads byte for byte, and a later flush posts only appended lines", async () => {
	const now = Date.now();
	const env = host();
	await setupTelemetry({ transcripts: true }, { env, say: () => {}, now: () => now - 3 * HOUR });
	const root = checkout();
	const start = now - 2 * HOUR;
	const main = transcript(start, ["hi", "é and 🙂", "bye"], "s-new.jsonl");
	const sub = transcript(start + 5000, ["sub-agent"], "agent-1.jsonl");
	const sessions = [session("s-new", [main], start, root), session("s-new-sub", [sub], start + 5000, root, "s-new")];
	const { deps, posted } = sender(env, sessions, now);
	const [sent] = await stop(env, root, main, "s-new", deps);
	expect(sent?.records).toBe(2);
	expect(await stored("s-new")).toEqual({ "s-new.jsonl": readFileSync(main, "utf8") });
	expect(await stored("s-new-sub")).toEqual({ "agent-1.jsonl": readFileSync(sub, "utf8") });

	const before = readFileSync(main).length;
	appendFileSync(main, line(start + 60_000, "more") + line(start + 61_000, "and more"));
	// An unfinished last line waits for its newline.
	appendFileSync(main, '{"type":"user"');
	posted.length = 0;
	await stop(env, root, main, "s-new", deps);
	expect(posted).toEqual([{ origin, session: "s-new", file: "s-new.jsonl", offset: before, lines: 2 }]);
	const text = readFileSync(main, "utf8");
	expect(await stored("s-new")).toEqual({ "s-new.jsonl": text.slice(0, text.lastIndexOf("\n") + 1) });
});

test("a session started before the opt-in, a host never opted in, and a changed origin post no transcript", async () => {
	const now = Date.now();
	const start = now - 2 * HOUR;
	const root = checkout();
	const cases: [string, NodeJS.ProcessEnv, number | null][] = [
		["s-before", host(), now - HOUR],
		["s-never", host(), null],
		["s-moved", host(), now - 3 * HOUR],
	];
	for (const [id, env, optedIn] of cases) {
		if (optedIn !== null) await setupTelemetry({ transcripts: true }, { env, say: () => {}, now: () => optedIn });
		// Consent names the first origin; this host now posts to the other.
		if (id === "s-moved") env.QUEST_INGEST_URL = other;
		const file = transcript(start, ["hello"], `${id}.jsonl`);
		const { deps, posted } = sender(env, [session(id, [file], start, root)], now);
		const [sent] = await stop(env, root, file, id, deps);
		expect({ id, records: sent?.records, posted }).toEqual({ id, records: 1, posted: [] });
		expect(await stored(id)).toEqual({});
	}
});

test("an opt-out between chunks sends no further chunk and leaves the local files", async () => {
	const now = Date.now();
	const env = host();
	await setupTelemetry({ transcripts: true }, { env, say: () => {}, now: () => now - 3 * HOUR });
	const root = checkout();
	const start = now - 2 * HOUR;
	const files = [transcript(start, ["one"], "a.jsonl"), transcript(start, ["two"], "b.jsonl")];
	const { deps, posted, intercept } = sender(env, [session("s-out", files, start, root)], now);
	let optedOut = false;
	intercept(async (input, init) => {
		const response = await fetch(input, init);
		// The first chunk is stored, and the opt-out returns before the sender reads its answer.
		if (input.endsWith(INGEST.transcripts.path) && !optedOut) {
			await setupTelemetry({ transcripts: false }, { env, say: () => {} });
			optedOut = true;
		}
		return response;
	});
	await stop(env, root, files[0]!, "s-out", deps);
	expect(optedOut).toBe(true);
	expect(posted.map((p) => p.file)).toEqual(["a.jsonl"]);
	expect(files.every((file) => existsSync(file))).toBe(true);
	// Nothing is left to send after it, whatever a later pass finds.
	await stop(env, root, files[0]!, "s-out", deps);
	expect(posted.map((p) => p.file)).toEqual(["a.jsonl"]);
	expect(existsSync(join(env.XDG_STATE_HOME!, "quest", "records", "ingest-transcripts"))).toBe(false);
});

test("against a server without the endpoint the records are stored, and the transcripts arrive once it has one", async () => {
	const now = Date.now();
	const env = host();
	await setupTelemetry({ transcripts: true }, { env, say: () => {}, now: () => now - 3 * HOUR });
	const root = checkout();
	const start = now - 2 * HOUR;
	const file = transcript(start, ["first", "second"], "s-late.jsonl");
	const { deps, intercept } = sender(env, [session("s-late", [file], start, root)], now);
	intercept(async (input, init) =>
		input.endsWith(INGEST.transcripts.path)
			? Response.json({ error: "not an ingest endpoint" }, { status: 404 })
			: fetch(input, init),
	);
	const [sent] = await stop(env, root, file, "s-late", deps);
	expect(sent?.records).toBe(1);
	expect(
		await rows(db, "SELECT session FROM sessions FINAL WHERE session = 's-late'").then((r) => r.length),
	).toBeGreaterThan(0);
	expect(await stored("s-late")).toEqual({});
	// A later pass, with no new stop, sends them once the server has the endpoint.
	intercept((input, init) => fetch(input, init));
	await sendPass(deps);
	expect(await stored("s-late")).toEqual({ "s-late.jsonl": readFileSync(file, "utf8") });
});
