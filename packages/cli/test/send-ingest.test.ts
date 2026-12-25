// Hooks and the sender reading one `ingest.json`.

import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { queue } from "../src/telemetry/queue";
import { sendPass } from "../src/telemetry/send";
import { ingestPath } from "../src/telemetry/tokens";
import { checkout, home, pending, sender, session, stopped, URL_ } from "./send-fixture";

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
		if (String(input) === `${URL_}/ingest/repositories`) return worker(input, init);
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
		if (String(input) === `${URL_}/ingest/repositories`) return worker(input, init);
		expect(new Headers(init?.headers).get("authorization")).toBe("Bearer static");
		posted.push(new URL(String(input)).pathname);
		return Response.json({ rows: {} });
	}) as typeof fetch;
	await sendPass(deps);
	expect(reads()).toBeGreaterThan(0);
	expect(posted).toEqual(["/ingest/records"]);
	expect(pending(env)).toEqual([]);
});
