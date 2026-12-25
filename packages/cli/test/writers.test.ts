import { expect, test } from "bun:test";
import type { PrStateResponse, PullProgress, PullWriterState } from "@kixel-ai/quest-protocol/pr-state";

import { iterateEntry, iterateWriters, pullWriters, readPullWriters } from "../src/pr/writers";
import { WRITERS } from "../src/review/models";
import { postedFloor } from "../src/review/size";
import { reviewedPull } from "../src/telemetry/pr-state";
import { Tree } from "./fixture";

const none: PullWriterState = { models: [], arm: null, cohort: null };

test("a PR's writers are every model it spent on, most first", () => {
	expect(pullWriters(none)).toBeNull();
	// An armed session with no priced model yet still enrolls the PR.
	const armed = { models: [], arm: "B", cohort: "m-writer-effort" } as const;
	expect(pullWriters({ ...armed, models: [] })).toEqual({ ...armed, models: [] });
	const models = [
		{ model: "gpt-6.2-sol", cost: 3 },
		// Spellings of one model count together, so Opus's 3.5 outspends Sol's 3.
		{ model: "Opus 5.5", cost: 2.5 },
		{ model: "claude-opus-5-5", cost: 1 },
	];
	expect(pullWriters({ models, arm: "A", cohort: "old" })).toEqual({
		models: ["claude-opus-5-5", "gpt-6.2-sol"],
		arm: "A",
		cohort: "old",
	});
});

test("an iterate keeps a running arm's entry at its cohort's size", () => {
	const armed = { arm: "B", cohort: "l-opus-effort-down" } as const;
	const lower = { harness: "claude", model: "claude-opus-5-6", effort: "medium" } as const;
	expect(iterateEntry(armed)).toEqual({ ...lower, ...armed });
	expect(iterateWriters("XS", armed)).toMatchObject({ ...armed, models: [lower, ...WRITERS.XS] });
});

test("an iterate returns to the size ladder for ended or absent arms", () => {
	for (const cohort of [
		"m-backup-writer",
		"xs-astra-low",
		"xs-astra-effort",
		"s-neon-writer",
		"s-neon-opus",
		"s-neon-astra",
		"m-neon-writer",
		"l-astra-medium",
		"l-astra-medium-75",
		"xl-astra-high",
		"xl-astra-high-75",
		"m-opus-astra",
		"l-opus-astra",
		"xl-opus-astra",
	])
		for (const arm of ["A", "B"] as const) {
			expect(() => iterateEntry({ arm, cohort })).toThrow(`cohort ${cohort} has ended`);
		}
	expect(() => iterateEntry({ arm: null, cohort: null })).toThrow("ran no writer A/B arm");
});

const pull = { repositoryId: 9, number: 7 };
const endpoint = "https://kixel.test/ingest/pr-state";
const env = { QUEST_INGEST_URL: "https://kixel.test", QUEST_INGEST_TOKEN: "ingest" };
const attempt = (level: "S" | "L" | null) => ({ level, seats: [], handBack: false });
const answer: PrStateResponse = {
	holds: [],
	writers: [{ ...none, models: [{ model: "gpt-6.2-astra", cost: 1 }] }],
	progress: [{ attempts: [attempt("S"), attempt("L"), attempt(null)], skipped: false }],
};

test("a review reads its PR's highest level and seats with the ingest token alone", async () => {
	const requests: [string, string | null, unknown][] = [];
	const progress = await reviewedPull(pull, {
		env,
		fetch: (async (url: string, init: RequestInit) => {
			requests.push([url, new Headers(init.headers).get("authorization"), JSON.parse(String(init.body))]);
			return Response.json(answer);
		}) as unknown as typeof fetch,
		warn: (line) => {
			throw new Error(line);
		},
	});
	expect(postedFloor(progress)).toEqual({ level: "L", twoSeats: false });
	expect(requests).toEqual([[endpoint, "Bearer ingest", { pulls: [pull] }]]);
	const seat = (name: "pick" | "second") => ({ id: "codex:s:1", seat: name, score: 9, open: false, findings: [] });
	const both = { ...attempt("S"), seats: [seat("pick"), seat("second")] };
	expect(postedFloor({ attempts: [both, attempt("L")], skipped: false })).toEqual({ level: "L", twoSeats: true });
	expect(postedFloor(null)).toEqual({ level: null, twoSeats: false });
});

/** What a review reads when the server answers with `respond`, and what it warned of. */
async function reading(respond: () => Response, host: NodeJS.ProcessEnv = env) {
	const warnings: string[] = [];
	const fetch = (async () => respond()) as unknown as typeof globalThis.fetch;
	const state: PullProgress | null = await reviewedPull(pull, {
		env: host,
		fetch,
		warn: (line) => warnings.push(line),
	});
	return { state, warnings, fetch };
}

test("a review goes on without an unavailable answer, always saying so", async () => {
	const throwing = (error: Error) => () => {
		throw error;
	};
	for (const [respond, reason] of [
		[() => new Response("maintenance", { status: 503 }), "answered HTTP 503: maintenance"],
		// Not a repository Kixel Quest serves, or one this token's holder cannot push to.
		[() => new Response("writer access required", { status: 403 }), "answered HTTP 403: writer access required"],
		[throwing(new TypeError("connection refused")), "failed: connection refused"],
		[throwing(new DOMException("the operation timed out", "TimeoutError")), "failed: the operation timed out"],
	] as const) {
		const { state, warnings, fetch } = await reading(respond);
		expect(state).toBeNull();
		expect(warnings).toEqual([expect.stringContaining(`${endpoint} ${reason}`)]);
		expect(warnings[0]).toContain("Remote review levels and open findings may be missing");
		await expect(readPullWriters(pull, { env, fetch })).rejects.toThrow(reason);
	}
	// A query token alone reads nothing.
	const host = { XDG_CONFIG_HOME: new Tree().path, QUEST_INGEST_URL: env.QUEST_INGEST_URL, QUEST_QUERY_TOKEN: "q" };
	const { state, warnings } = await reading(() => Response.json(answer), host);
	expect(state).toBeNull();
	expect(warnings).toEqual([expect.stringContaining("no ingest token")]);
});

test("a review on a host that never configured telemetry asks and says nothing", async () => {
	const unasked = () => {
		throw new Error("asked");
	};
	for (const url of [undefined, " "]) {
		const host = { XDG_CONFIG_HOME: new Tree().path, QUEST_INGEST_URL: url };
		expect(await reading(unasked, host)).toMatchObject({ state: null, warnings: [] });
	}
});

test("a review fails on a refused token, a malformed answer, or invalid settings", async () => {
	for (const [respond, message] of [
		[() => new Response("", { status: 302 }), "HTTP 302"],
		[() => new Response("bad request", { status: 400 }), "HTTP 400: bad request"],
		[() => new Response("unauthorized", { status: 401 }), "HTTP 401: unauthorized"],
		[() => new Response("not JSON"), "JSON"],
		[() => Response.json({ ...answer, progress: [] }), "progress does not answer each ref"],
	] as const)
		await expect(reading(respond)).rejects.toThrow(message);
	const invalid = { ...env, QUEST_INGEST_URL: "invalid" };
	await expect(reading(() => Response.json(answer), invalid)).rejects.toThrow("is not a URL");
});
