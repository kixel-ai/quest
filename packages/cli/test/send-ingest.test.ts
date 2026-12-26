// Hooks and the sender reading one `ingest.json`.

import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import type { RecordUpload } from "@kixel-ai/quest-core/record";
import { queue } from "../src/telemetry/queue";
import { postIngest, sendPass } from "../src/telemetry/send";
import { ingestPath } from "../src/telemetry/tokens";
import { checkout, ENDPOINT, home, pending, sender, session, stopped, URL_ } from "./send-fixture";

test("ingest record posts fill up to the size limit exactly, leave out only a record over it alone, and split a refused post down to the records refused", async () => {
	const env = home();
	env.QUEST_INGEST_URL = URL_;
	env.QUEST_INGEST_TOKEN = "static";
	queue(stopped(checkout()), env);
	const { deps } = sender(env, 200, [session("s1", "quest/m0/a")]);
	const worker = deps.fetch;
	let upload: RecordUpload | undefined;
	deps.fetch = (async (input, init) => {
		if (String(input) === `${URL_}/ingest/repositories`) return worker(input, init);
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
		postIngest(fetch, `${URL_}/ingest/records`, "static", body, limit);
	expect((await post(one, exact(one))).refused.size).toBe(0);
	expect((await post(two, exact(two))).refused.size).toBe(0);
	expect(sizes).toEqual([exact(one), exact(two)]);
	sizes.length = 0;
	// One byte less splits the pair, and leaves out a record that alone is over it.
	expect((await post(two, exact(two) - 1)).refused.size).toBe(0);
	expect(sizes).toEqual([exact(one), exact(one)]);
	const over = await post(one, exact(one) - 1);
	expect([over.response, over.refused.size]).toEqual([null, 1]);
	expect(sizes).toHaveLength(2);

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
	const settled = await postIngest(refused.fetch, `${URL_}/ingest/records`, "static", three, exact(one));
	expect(refused.sent).toEqual([200, 400, 200]);
	expect(settled.response?.status).toBe(200);
	expect([...settled.refused]).toEqual([[three.records[1]!, `${ENDPOINT} answered 400: {}`]]);
	const revoked = answers([200, 422, 200]);
	const halted = await postIngest(revoked.fetch, ENDPOINT, "static", three, exact(one));
	expect(revoked.sent).toEqual([200, 422]);
	expect(halted.response?.status).toBe(422);
	const failing = answers([400, 503, 200]);
	const retried = await postIngest(failing.fetch, `${URL_}/ingest/records`, "static", three, exact(one));
	expect(failing.sent).toEqual([400, 503]);
	expect(retried.response?.status).toBe(503);
	// With every post refused, nothing was stored.
	const all = await postIngest(answers([413, 400, 400]).fetch, `${URL_}/ingest/records`, "static", three, exact(one));
	expect(all.response).toBeNull();
	expect(all.refused.size).toBe(3);

	// In one post, any set of refused records is found alone, and every other is stored exactly once.
	const many = {
		...one,
		records: Array.from({ length: 7 }, (_, i) => ({ ...one.records[0]!, session: `s${i}` })),
	};
	for (let poison = 0; poison < 2 ** many.records.length; poison++) {
		const bad = new Set(many.records.filter((_, i) => poison & (1 << i)).map((r) => r.session));
		const landed: string[] = [];
		const store = (async (_input, init) => {
			const sessions = (JSON.parse(String(init?.body)) as RecordUpload).records.map((r) => r.session!);
			if (sessions.some((s) => bad.has(s))) return new Response("poison", { status: 400 });
			landed.push(...sessions);
			return Response.json({ rows: {} });
		}) as typeof globalThis.fetch;
		const { response, refused } = await postIngest(store, ENDPOINT, "static", many);
		expect([...refused.keys()].map((r) => r.session)).toEqual([...bad]);
		expect(landed).toEqual(many.records.map((r) => r.session!).filter((s) => !bad.has(s)));
		expect(response === null).toBe(landed.length === 0);
	}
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
