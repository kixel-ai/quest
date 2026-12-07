import { applyD1Migrations, env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { WHOLE } from "../src/bounded";
import { Api } from "../src/github";
import { FRESH } from "../src/reads";
import { Reading, Shared } from "../src/shared";
import * as spend from "../src/spend";

const INSTALLATION = 7;
const OWN = { name: "moq-dev/example", id: 100 };
const PULLS = [1, 2, 3];

/** A request people's reads make, and the pull requests whose changes change its answer; null for any. */
interface Read {
	url: string;
	init?: RequestInit;
	pulls: number[] | null;
}

const graphql = (number: number): RequestInit => ({
	method: "POST",
	body: JSON.stringify({
		query:
			"query($owner: String!, $repo: String!, $number: Int!) { repository { pullRequest(number: $number) { id } } }",
		variables: { owner: "moq-dev", repo: "example", number },
	}),
});

const READS: Read[] = [
	{ url: "https://api.github.com/repos/moq-dev/example/pulls?state=open&per_page=100", pulls: null },
	...PULLS.flatMap((number) => [
		{ url: `https://api.github.com/repos/moq-dev/example/pulls/${number}`, pulls: [number] },
		{ url: `https://api.github.com/repos/moq-dev/example/issues/${number}/events`, pulls: [number] },
		{ url: "https://api.github.com/graphql", init: graphql(number), pulls: [number] },
	]),
];

const keyOf = (read: Read) => `${read.url} ${read.init?.body ?? ""}`;

/** A GitHub whose answer to each read is its version, which a change to a pull request bumps, with REST ETags. */
class Versioned {
	readonly versions = new Map<string, number>(READS.map((read) => [keyOf(read), 0]));
	/** Each version of each read and when it began, oldest first. */
	readonly history = new Map<string, { at: number; version: number }[]>(
		READS.map((read) => [keyOf(read), [{ at: 0, version: 0 }]]),
	);
	sent = 0;
	unchanged = 0;
	/** Runs once after the next answer is made and before it arrives, as a change and its webhook racing a request. */
	racing: (() => void) | null = null;

	readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		this.sent++;
		const key = `${String(input)} ${init?.body ?? ""}`;
		const version = this.versions.get(key);
		if (version === undefined) throw new Error(`unexpected request ${key}`);
		const etag = `"${version}"`;
		const race = this.racing;
		this.racing = null;
		race?.();
		if (new Headers(init?.headers).get("If-None-Match") === etag) {
			this.unchanged++;
			return new Response(null, { status: 304, headers: { ETag: etag } });
		}
		const rest = !String(input).endsWith("/graphql");
		return Response.json({ version }, { headers: rest ? { ETag: etag } : {} });
	};

	/**
	 * Changes `pull`, which every read about it sees at once, and the reads about the whole repository only when
	 * `listed`, as a comment changes no listing of pull requests though its webhook names the pull request.
	 */
	change(pull: number, listed: boolean, at: number): void {
		for (const read of READS) {
			if (read.pulls === null ? !listed : !read.pulls.includes(pull)) continue;
			const key = keyOf(read);
			const version = (this.versions.get(key) ?? 0) + 1;
			this.versions.set(key, version);
			this.history.get(key)?.push({ at, version });
		}
	}

	/** The version `key` had at `at`. */
	versionAt(key: string, at: number): number {
		return (this.history.get(key) ?? []).filter((v) => v.at <= at).at(-1)?.version ?? 0;
	}
}

/** A deterministic generator, so a failure replays. */
function random(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
		return state / 2 ** 31;
	};
}

let github: Versioned;
const START = Date.parse("2030-03-04T12:00:00Z");

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(START) });
	github = new Versioned();
	vi.spyOn(globalThis, "fetch").mockImplementation(github.fetch);
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

test("against a model GitHub whose webhooks arrive late, every shared answer is one GitHub gave since the last webhook for it and within FRESH", async () => {
	for (const seed of [1, 2, 3, 4, 5]) {
		const next = random(seed);
		const shared = new Shared(env);
		const api = new Api("inst-7", INSTALLATION);
		/** Changes whose webhook has yet to arrive. */
		let undelivered: number[] = [];
		/** Each read's version when the last webhook for it was delivered, which every later answer must reflect. */
		const delivered = new Map<string, number>();
		let reads = 0;
		const [sent, unchanged] = [github.sent, github.unchanged];
		const change = () => {
			const pull = PULLS[Math.floor(next() * PULLS.length)] as number;
			github.change(pull, next() < 0.5, Date.now());
			undelivered.push(pull);
		};
		// The deliveries so far arrive, in one go.
		const deliver = () => {
			shared.drop(OWN, undelivered);
			for (const read of READS)
				if (read.pulls === null || read.pulls.some((pull) => undelivered.includes(pull)))
					delivered.set(keyOf(read), github.versions.get(keyOf(read)) ?? 0);
			undelivered = [];
		};
		for (let step = 0; step < 400; step++) {
			const now = Date.now();
			const roll = next();
			if (roll < 0.1) change();
			else if (roll < 0.2 && undelivered.length > 0) deliver();
			else if (roll < 0.35) vi.setSystemTime(now + Math.floor(next() * 20_000));
			else {
				// One read, or several at once, as people's agents send them, which a change and its webhook may race.
				const before = new Map(delivered);
				if (next() < 0.2)
					github.racing = () => {
						change();
						deliver();
					};
				const batch = Array.from(
					{ length: next() < 0.3 ? 3 : 1 },
					() => READS[Math.floor(next() * READS.length)] as Read,
				);
				const answers = await spend.charged(env, "webhook", () =>
					Promise.all(
						batch.map(async (read) => {
							const res = await shared.fetch(new Reading(1), api, read.url, read.init);
							return { read, version: (await res.json<{ version: number }>()).version };
						}),
					),
				);
				github.racing = null;
				for (const { read, version } of answers) {
					reads++;
					const key = keyOf(read);
					// Never older than the last webhook for it delivered before it was asked, nor than FRESH ago, and never
					// from the future.
					expect(version).toBeGreaterThanOrEqual(before.get(key) ?? 0);
					expect(version).toBeGreaterThanOrEqual(github.versionAt(key, now - FRESH));
					expect(version).toBeLessThanOrEqual(github.versions.get(key) ?? 0);
				}
			}
		}
		// Sharing saved requests, and some REST revalidations cost nothing.
		expect(github.sent - sent).toBeLessThan(reads);
		expect(github.unchanged - unchanged).toBeGreaterThan(0);
	}
});

test("a full last page is read whole again rather than revalidated, as its next page may have appeared", async () => {
	const shared = new Shared(env);
	const api = new Api("inst-7", INSTALLATION);
	const url = "https://api.github.com/repos/moq-dev/example/pulls?state=open&per_page=2";
	const conditional: (string | null)[] = [];
	vi.mocked(globalThis.fetch).mockImplementation(async (_, init) => {
		conditional.push(new Headers(init?.headers).get("If-None-Match"));
		return Response.json([{ number: 1 }, { number: 2 }], { headers: { ETag: '"full"' } });
	});
	await spend.charged(env, "webhook", () => shared.fetch(new Reading(1), api, url));
	shared.drop(OWN, [1]);
	await spend.charged(env, "webhook", () => shared.fetch(new Reading(1), api, url));
	expect(conditional).toEqual([null, null]);
});

test("a live read is never answered from memory or by joining, revalidates by ETag, and keeps nothing", async () => {
	const shared = new Shared(env);
	const api = new Api("inst-7", INSTALLATION);
	const url = "https://api.github.com/repos/moq-dev/example/pulls/1";
	const conditional: (string | null)[] = [];
	vi.mocked(globalThis.fetch).mockImplementation(async (_, init) => {
		const etag = new Headers(init?.headers).get("If-None-Match");
		conditional.push(etag);
		return etag === '"1"'
			? new Response(null, { status: 304, headers: { ETag: '"1"' } })
			: Response.json({ version: 1 }, { headers: { ETag: '"1"' } });
	});
	const read = (reading: Reading) => spend.charged(env, "webhook", () => shared.fetch(reading, api, url));
	await read(new Reading(1));
	// Kept for others, yet a live read sends anew, confirming it by its ETag.
	expect(await (await read(new Reading(1, true))).json()).toEqual({ version: 1 });
	expect(conditional).toEqual([null, '"1"']);
	// What the live read confirmed is not kept as fresh: after a webhook, the next read revalidates again.
	shared.drop(OWN, [1]);
	await read(new Reading(1, true));
	await read(new Reading(1));
	expect(conditional).toEqual([null, '"1"', '"1"', '"1"']);
});

test("a GraphQL answer with errors is never served again", async () => {
	const shared = new Shared(env);
	const api = new Api("inst-7", INSTALLATION);
	let sent = 0;
	vi.mocked(globalThis.fetch).mockImplementation(async () => {
		sent++;
		return Response.json({ data: null, errors: [{ type: "INTERNAL" }] });
	});
	for (const _ of [1, 2])
		await spend.charged(env, "webhook", () =>
			shared.fetch(new Reading(1), api, "https://api.github.com/graphql", graphql(1)),
		);
	expect(sent).toBe(2);
});

test("a GraphQL answer about one pull request that also reads its repository is dropped by any webhook", async () => {
	const shared = new Shared(env);
	const api = new Api("inst-7", INSTALLATION);
	let sent = 0;
	vi.mocked(globalThis.fetch).mockImplementation(async () => {
		sent++;
		return Response.json({ data: {} });
	});
	const read = (fields: string) =>
		spend.charged(env, "webhook", () =>
			shared.fetch(new Reading(1), api, "https://api.github.com/graphql", {
				method: "POST",
				body: JSON.stringify({
					query: `query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { ${fields} } }`,
					variables: { owner: "moq-dev", repo: "example" },
				}),
			}),
		);
	await read("pullRequest(number: 1) { id }");
	await read('p1: pullRequest(number: 1) { title(format: "{") }');
	await read("pullRequest(number: 1) { id } defaultBranchRef { name }");
	expect(sent).toBe(3);
	shared.drop(OWN, [2]);
	await read("pullRequest(number: 1) { id }");
	await read('p1: pullRequest(number: 1) { title(format: "{") }');
	expect(sent).toBe(3);
	await read("pullRequest(number: 1) { id } defaultBranchRef { name }");
	expect(sent).toBe(4);
});

test("a read that stops waiting leaves the request to the others, and the last to stop aborts it", async () => {
	const shared = new Shared(env);
	const api = new Api("inst-7", INSTALLATION);
	const url = "https://api.github.com/repos/moq-dev/example/pulls/1";
	let answer = (_: Response) => {};
	const signals: AbortSignal[] = [];
	vi.mocked(globalThis.fetch).mockImplementation(async (_, init) => {
		const signal = init?.signal as AbortSignal;
		signals.push(signal);
		return new Promise<Response>((resolve, reject) => {
			answer = resolve;
			signal.addEventListener("abort", () => reject(signal.reason));
		});
	});
	const asked = (signal: AbortSignal) =>
		spend.charged(env, { asker: 1 }, () => shared.fetch(new Reading(1), api, url, { signal }));
	const first = new AbortController();
	const one = asked(first.signal);
	const two = asked(new AbortController().signal);
	await vi.waitFor(() => expect(signals).toHaveLength(1));
	// The first gives up at once, without waiting on the request still in flight for the second.
	first.abort(new Error("first gave up"));
	await expect(one).rejects.toThrow("first gave up");
	expect(signals[0]?.aborted).toBe(false);
	// A webhook meanwhile still reaches the request, so its answer is not kept.
	shared.drop(OWN, [1]);
	answer(Response.json({ version: 1 }));
	expect(await (await two).json()).toEqual({ version: 1 });
	const three = asked(new AbortController().signal);
	await vi.waitFor(() => expect(signals).toHaveLength(2));
	answer(Response.json({ version: 2 }));
	expect(await (await three).json()).toEqual({ version: 2 });

	// Once every read waiting for a request has stopped, the request is aborted.
	shared.drop(OWN, [1]);
	const last = new AbortController();
	const waiting = asked(last.signal);
	await vi.waitFor(() => expect(signals).toHaveLength(3));
	last.abort(new Error("the last gave up"));
	await expect(waiting).rejects.toThrow("the last gave up");
	expect(signals[2]?.aborted).toBe(true);
});

test("a request no one waits for any more keeps nothing it still reads, and a read that joins another's is told its age", async () => {
	const shared = new Shared(env);
	const api = new Api("inst-7", INSTALLATION);
	const url = "https://api.github.com/repos/moq-dev/example/pulls/1";
	let answer = (_: Response) => {};
	let sent = 0;
	// A response already on its way, which the abort no longer stops.
	vi.mocked(globalThis.fetch).mockImplementation(async () => {
		sent++;
		return new Promise<Response>((resolve) => {
			answer = resolve;
		});
	});
	const asked = (reading: Reading, signal?: AbortSignal) =>
		spend.charged(env, { asker: 1 }, () => shared.fetch(reading, api, url, signal ? { signal } : undefined));
	const gone = new AbortController();
	const left = asked(new Reading(1), gone.signal);
	await vi.waitFor(() => expect(sent).toBe(1));
	gone.abort(new Error("gave up"));
	await expect(left).rejects.toThrow("gave up");
	// Its body says when it was read to its end, however the response carrying it is wrapped on the way.
	let read = false;
	let pulls = 0;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (pulls++ === 0) controller.enqueue(new TextEncoder().encode(JSON.stringify({ version: 1 })));
			else {
				read = true;
				controller.close();
			}
		},
	});
	const late = new Response(body, { headers: { "Content-Type": "application/json" } });
	answer(late);
	// Read whole, and kept or not by the time the next task runs, since nothing after the read waits on I/O.
	await vi.waitFor(() => expect(read).toBe(true));
	await new Promise((resolve) => setTimeout(resolve, 0));
	// Out of every webhook's reach once it was left, so the next read sends anew.
	const first = new Reading(1);
	const sending = asked(first);
	await vi.waitFor(() => expect(sent).toBe(2));
	vi.setSystemTime(START + 10_000);
	const second = new Reading(2);
	const joining = asked(second);
	answer(Response.json({ version: 2 }));
	expect(await (await joining).json()).toEqual({ version: 2 });
	await sending;
	// The second is as old as the first's request, sent before it began.
	expect(first.oldest).toBe(Number.POSITIVE_INFINITY);
	expect(second.oldest).toBeLessThan(START + 10_000);
});

test("an answer too long to read whole streams to one read, another that joined it sends its own, and none is kept", async () => {
	const shared = new Shared(env);
	const api = new Api("inst-7", INSTALLATION);
	const url = "https://api.github.com/repos/moq-dev/example/compare/main...head";
	// Chunks as large as a socket read gives, since the test pool's streams cost far more per chunk than a Worker's.
	const chunk = `${"+".repeat(65_535)}\n`;
	const chunks = WHOLE / chunk.length + 1;
	let sent = 0;
	vi.mocked(globalThis.fetch).mockImplementation(async () => {
		sent++;
		let left = chunks;
		return new Response(
			new ReadableStream<Uint8Array>({
				pull(controller) {
					if (left-- === 0) controller.close();
					else controller.enqueue(new TextEncoder().encode(chunk));
				},
			}),
			{ headers: { ETag: '"diff"' } },
		);
	});
	const read = () =>
		spend.charged(env, "webhook", async () => {
			const res = await shared.fetch(new Reading(1), api, url, { headers: { Accept: "application/vnd.github.diff" } });
			return (await res.text()).length;
		});
	expect(await Promise.all([read(), read()])).toEqual([chunk.length * chunks, chunk.length * chunks]);
	expect(sent).toBe(2);
	expect(await read()).toBe(chunk.length * chunks);
	expect(sent).toBe(3);
});
