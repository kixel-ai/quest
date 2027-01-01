import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { PrStateResponse, PullProgress, PullWriterState } from "@kixel-ai/quest-protocol/pr-state";

import { iterateWriters } from "../src/pr/writers";
import * as models from "../src/review/models";
import { ADVICE, WRITERS } from "../src/review/models";
import { postedLevel } from "../src/review/size";
import { reviewedPull } from "../src/telemetry/pr-state";
import { enableExperiments, Tree } from "./fixture";

afterEach(() => {
	mock.restore();
});

const none: PullWriterState = { models: [], arm: null, cohort: null };

test("an iterate uses the size ladder while keeping a running cohort's arm for attribution", () => {
	enableExperiments();
	spyOn(models, "armEntry").mockReturnValue(WRITERS.L[1]!);
	for (const arm of ["A", "B"] as const) {
		const armed = { arm, cohort: "l-try" } as const;
		expect(iterateWriters("XS", armed)).toEqual({ ...armed, models: WRITERS.XS });
	}
});

test("an iterate returns to the size ladder for ended or absent arms", () => {
	enableExperiments();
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
		"s-opus-effort-down",
		"m-opus-effort-down",
		"l-opus-effort-down",
		"xl-opus-effort-down",
		"s-astra-opus",
		"m-astra-opus",
		"l-astra-opus",
		"xl-astra-opus",
		"s-astra-opus-base",
		"m-astra-opus-base",
		"l-astra-opus-base",
		"xl-astra-opus-base",
		"s-astra-high-opus-base",
		"m-astra-high-opus-base",
		"l-astra-high-opus-base",
		"xl-astra-high-opus-base",
		"m-opus-xhigh",
		"l-opus-xhigh",
		"xl-opus-xhigh",
		"s-astra-high-opus-high",
		"m-astra-high-opus-high",
		"l-astra-high-opus-high",
		"xl-astra-high-opus-high",
	])
		for (const arm of ["A", "B"] as const) {
			expect(iterateWriters("XS", { arm, cohort })).toEqual({ arm: null, cohort: null, models: WRITERS.XS });
		}
	for (const writer of [null, { arm: null, cohort: null }])
		expect(iterateWriters("S", writer)).toEqual({ arm: null, cohort: null, models: WRITERS.S });
	expect(iterateWriters("M", { arm: "B", cohort: "m-opus-astra" }, "advice")).toEqual({
		arm: null,
		cohort: null,
		models: ADVICE.M,
	});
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

test("a review reads its PR's highest level with the ingest token alone", async () => {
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
	expect(postedLevel(progress)).toBe("L");
	expect(requests).toEqual([[endpoint, "Bearer ingest", { pulls: [pull] }]]);
	expect(postedLevel(null)).toBeNull();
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
	return { state, warnings };
}

test("a review goes on without an unavailable answer, always saying so", async () => {
	const throwing = (error: Error) => () => {
		throw error;
	};
	for (const [respond, reason] of [
		[() => new Response("maintenance", { status: 503 }), "answered HTTP 503: maintenance"],
		// Not a repository Kixel Quest serves, or one this token's holder cannot push to.
		[() => new Response("writer access required", { status: 403 }), "answered HTTP 403: writer access required"],
		[() => new Response("rate limited", { status: 429 }), "answered HTTP 429: rate limited"],
		[throwing(new TypeError("connection refused")), "failed: connection refused"],
		[throwing(new DOMException("the operation timed out", "TimeoutError")), "failed: the operation timed out"],
	] as const) {
		const { state, warnings } = await reading(respond);
		expect(state).toBeNull();
		expect(warnings).toEqual([expect.stringContaining(`${endpoint} ${reason}`)]);
		expect(warnings[0]).toContain("Remote review levels and open findings may be missing");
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
		[() => Response.json({ ...answer, progress: [] }), "progress does not answer each ref"],
	] as const)
		await expect(reading(respond)).rejects.toThrow(message);
	const invalid = { ...env, QUEST_INGEST_URL: "invalid" };
	await expect(reading(() => Response.json(answer), invalid)).rejects.toThrow("is not a URL");
});
