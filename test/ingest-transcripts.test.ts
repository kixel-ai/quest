// Ingest transcript consent at `quest setup`, and how the sender cuts files into chunks and answers each refusal. The
// whole pipeline against a real server and ClickHouse is packages/server/test/transcripts.test.ts.

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { INGEST, TRANSCRIPT_LINE_LIMIT, type TranscriptUpload, parseTranscript } from "../packages/core/src/core";
import { drainTranscripts, enrollTranscripts } from "../packages/cli/src/ingest-transcripts";
import {
	INGEST_TRANSCRIPTS_QUESTION,
	ingestTranscriptsDirectory,
	setupTelemetry,
	transcriptConsent,
} from "../packages/cli/src/telemetry-config";
import { loginFor } from "../packages/cli/src/tokens";
import type { Session } from "../packages/cli/src/usage";
import { tempDir } from "./fixture";

const ORIGIN = "https://ingest.example";
const OTHER = "https://other.example";
const KIXEL = "https://kixel.example";
const START = Date.parse("2026-11-06T10:00:00Z");
const target = { url: ORIGIN, token: "static" };

function host(origin = ORIGIN): NodeJS.ProcessEnv {
	return {
		XDG_STATE_HOME: tempDir(),
		XDG_CONFIG_HOME: tempDir(),
		QUEST_KIXEL_URL: KIXEL,
		QUEST_INGEST_URL: origin,
		QUEST_INGEST_TOKEN: "static",
	};
}

const configPath = (env: NodeJS.ProcessEnv) => join(env.XDG_CONFIG_HOME!, "quest", "config.json");
const say = () => {};

test("setup's transcript consent under ingest names the origin and its instant, which a rerun keeps", async () => {
	const env = host();
	const asked: string[] = [];
	await setupTelemetry(
		{ hostMetrics: false },
		{
			env,
			say,
			now: () => 5,
			ask: async (question) => {
				asked.push(question);
				return "y";
			},
		},
	);
	expect(asked).toEqual([INGEST_TRANSCRIPTS_QUESTION(ORIGIN)]);
	for (const words of [
		ORIGIN,
		"from now on",
		"everything a session saw",
		"quest_ro",
		"never expire",
		"deletes nothing",
	])
		expect(asked[0]).toContain(words);
	expect(transcriptConsent(env)).toEqual({ origin: ORIGIN, since: 5 });
	// The sign-in's consent is not asked or set under ingest.
	expect(loginFor(KIXEL, env)).toBeNull();

	// A scripted rerun for the same origin moves no instant and leaves the file alone.
	const before = statSync(configPath(env), { bigint: true });
	await setupTelemetry({ transcripts: true }, { env, say, now: () => 9 });
	expect(transcriptConsent(env)).toEqual({ origin: ORIGIN, since: 5 });
	const after = statSync(configPath(env), { bigint: true });
	expect([after.ino, after.ctimeNs]).toEqual([before.ino, before.ctimeNs]);

	// A changed origin is unset again: asked, and on yes it restarts the instant.
	asked.length = 0;
	const moved = { ...env, QUEST_INGEST_URL: OTHER };
	await setupTelemetry({}, { env: moved, say, now: () => 12, ask: async (q) => (asked.push(q), "y") });
	expect(asked.at(-1)).toBe(INGEST_TRANSCRIPTS_QUESTION(OTHER));
	expect(transcriptConsent(env)).toEqual({ origin: OTHER, since: 12 });
});

test("an opt-in elsewhere drops another origin's state, and --no-transcripts declines every store", async () => {
	const env = host();
	await setupTelemetry({ transcripts: true }, { env, say, now: () => 1 });
	mkdirSync(ingestTranscriptsDirectory(env, ORIGIN), { recursive: true });
	await setupTelemetry({ transcripts: true }, { env: { ...env, QUEST_INGEST_URL: OTHER }, say, now: () => 2 });
	expect(existsSync(ingestTranscriptsDirectory(env, ORIGIN))).toBe(false);

	mkdirSync(ingestTranscriptsDirectory(env, OTHER), { recursive: true });
	await setupTelemetry({ transcripts: false }, { env, say });
	expect(transcriptConsent(env)).toBeNull();
	expect(JSON.parse(readFileSync(configPath(env), "utf8")).telemetry.transcripts).toBe(false);
	expect(existsSync(ingestTranscriptsDirectory(env))).toBe(false);
	expect(loginFor(KIXEL, env)?.transcripts).toBe(false);
	// A decline is an answer, so interactive setup does not ask again.
	const asked: string[] = [];
	await setupTelemetry({ hostMetrics: false }, { env, say, ask: async (q) => (asked.push(q), null) });
	expect(asked).toEqual([]);
});

const session = (id: string, files: string[]): Session => ({
	host: null,
	harness: "claude",
	id,
	parent: null,
	review: false,
	cwd: "/w",
	repositories: ["acme/proj"],
	branches: [],
	start: START,
	end: START,
	models: [],
	cost: 0,
	complete: true,
	skippedLines: 0,
	files,
});

const stamped = (text: string) => `${JSON.stringify({ type: "user", timestamp: "2026-11-06T10:00:00Z", text })}\n`;

function file(content: string | Buffer, name = "t.jsonl"): string {
	const path = join(tempDir(), name);
	writeFileSync(path, content);
	return path;
}

/** A host opted in before START with `sessions` enrolled, and a fake ingest answering `answer` for each chunk. */
async function enrolled(sessions: Session[], answer: (upload: TranscriptUpload) => number = () => 200) {
	const env = host();
	await setupTelemetry({ transcripts: true }, { env, say, now: () => START - 1 });
	await enrollTranscripts(env, ORIGIN, 1001, sessions);
	const posts: TranscriptUpload[] = [];
	const fetch = (async (input: string, init?: RequestInit) => {
		expect(input).toBe(ORIGIN + INGEST.transcripts.path);
		expect(init?.redirect).toBe("error");
		const upload = parseTranscript(JSON.parse(String(init?.body)));
		expect(Buffer.byteLength(String(init?.body))).toBeLessThanOrEqual(INGEST.transcripts.limit);
		posts.push(upload);
		return new Response("why", { status: answer(upload) });
	}) as typeof globalThis.fetch;
	return { env, posts, drain: () => drainTranscripts(env, fetch, target) };
}

test("a file goes up as consecutive chunks within the line limit, from where the last pass stopped", async () => {
	const lines = Array.from({ length: TRANSCRIPT_LINE_LIMIT + 1 }, (_, i) => stamped(String(i)));
	const path = file(lines.join(""));
	const { posts, drain } = await enrolled([session("s", [path])]);
	expect(await drain()).toEqual({ notes: [], refusedToken: false });
	expect(posts.map((p) => [p.offset, p.text.split("\n").length - 1])).toEqual([
		[0, TRANSCRIPT_LINE_LIMIT],
		[Buffer.byteLength(lines.slice(0, -1).join("")), 1],
	]);
	expect(posts.map((p) => p.text).join("")).toBe(readFileSync(path, "utf8"));
	// Nothing new, nothing sent: a session drains again only once a later record enrolls it.
	await drain();
	expect(posts).toHaveLength(2);
});

test("a line that is not UTF-8 is dropped and said, and a file shorter than its cursor is said once and skipped", async () => {
	const bad = Buffer.concat([Buffer.from(stamped("a")), Buffer.from([0xff, 0x0a]), Buffer.from(stamped("b"))]);
	const path = file(bad);
	const { posts, drain, env } = await enrolled([session("s", [path])]);
	const { notes } = await drain();
	expect(notes).toEqual([expect.stringContaining(`has a line at byte ${stamped("a").length} that is not UTF-8`)]);
	expect(posts.map((p) => [p.offset, p.text])).toEqual([
		[0, stamped("a")],
		[stamped("a").length + 2, stamped("b")],
	]);
	truncateSync(path, 3);
	await enrollTranscripts(env, ORIGIN, 1001, [session("s", [path])]);
	expect((await drain()).notes).toEqual([expect.stringContaining("shorter than the")]);
	await enrollTranscripts(env, ORIGIN, 1001, [session("s", [path])]);
	expect((await drain()).notes).toEqual([]);
	expect(posts).toHaveLength(2);
});

test("each answer: 404 waits and is said once, 400 drops the chunk, 403 drops the repository, 401 stops", async () => {
	const path = file(stamped("a"));
	let status = 404;
	const { posts, drain, env } = await enrolled([session("s", [path])], () => status);
	expect((await drain()).notes).toEqual([expect.stringContaining("transcripts stay pending")]);
	expect((await drain()).notes).toEqual([]);
	expect(posts.map((p) => p.offset)).toEqual([0, 0]);

	status = 400;
	expect((await drain()).notes).toEqual([expect.stringContaining("answered 400: why; dropped")]);
	await drain();
	expect(posts).toHaveLength(3);

	const dir = ingestTranscriptsDirectory(env, ORIGIN);
	status = 403;
	writeFileSync(path, stamped("a") + stamped("b"));
	await enrollTranscripts(env, ORIGIN, 1001, [session("s", [path])]);
	expect((await drain()).notes).toEqual([
		expect.stringContaining("dropped the pending transcripts of repository 1001"),
	]);
	expect(readFileSync(path, "utf8")).toBe(stamped("a") + stamped("b"));
	expect(readdirSync(dir).filter((n) => n.endsWith(".json"))).toEqual([]);

	status = 401;
	await enrollTranscripts(env, ORIGIN, 1001, [session("s2", [path])]);
	expect(await drain()).toEqual({ notes: [], refusedToken: true });
});

test("a session whose transcript starts before the opt-in, or under another origin's consent, is never enrolled", async () => {
	const early = file(`${JSON.stringify({ type: "user", timestamp: "2026-11-06T09:00:00Z" })}\n`);
	const { posts, drain, env } = await enrolled([session("early", [early])]);
	await enrollTranscripts(env, OTHER, 1001, [session("s", [file(stamped("a"))])]);
	await drain();
	expect(posts).toEqual([]);
});
