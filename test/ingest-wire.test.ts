import { expect, test } from "bun:test";

import {
	CI_BENCHMARK_LIMIT,
	CI_TEST_LIMIT,
	parseCi,
	parseQueue,
	QUEUE_EVENT_LIMIT,
	QUEUE_FAILURE_LIMIT,
	QUEUE_NAME_LIMIT,
	QUEUE_REASON_LIMIT,
} from "../packages/core/src";

const sha = "a".repeat(40);

const event = (fields: Record<string, unknown> = {}) => ({
	repository: "kixel-ai/quest",
	base: "main",
	number: 1,
	candidate: sha,
	state: "landed",
	at: "2030-01-01T00:00:00Z",
	durationMs: null,
	reason: null,
	...fields,
});

test("parseQueue keeps a post exactly and refuses one past its bounds, with an unknown field, or not in one repository", () => {
	const post = {
		repositoryId: 7,
		events: [event(), event({ state: "dropped", reason: "x".repeat(QUEUE_REASON_LIMIT), durationMs: 5 })],
	};
	expect(parseQueue(JSON.parse(JSON.stringify(post)))).toEqual(post);
	const queue = (events: unknown[]) => () => parseQueue({ repositoryId: 7, events });
	expect(queue(Array.from({ length: QUEUE_EVENT_LIMIT + 1 }, () => event()))).toThrow(/more than/);
	expect(queue([event({ reason: "x".repeat(QUEUE_REASON_LIMIT + 1) })])).toThrow(/reason/);
	expect(queue([event({ state: "merged" })])).toThrow(/state/);
	expect(queue([event({ durationMs: 1.5 })])).toThrow(/duration/);
	expect(queue([event({ candidate: "abc" })])).toThrow(/SHA/);
	expect(queue([{ ...event(), extra: 1 }])).toThrow(/unknown field extra/);
	expect(queue([event(), event({ reason: "again" })])).toThrow(/twice/);
	expect(queue([event(), event({ repository: "kixel-ai/other", number: 8 })])).toThrow(/more than one repository/);
	expect(() => parseQueue({ events: [event()] })).toThrow(/repository ID/);
});

test("parseQueue keeps a dropped event's failing jobs and refuses them on another state or past their bounds", () => {
	const job = { workflow: "Queue", job: "Build", step: "just gate", units: ["test:packages/land"] };
	const dropped = (failures: unknown) => () =>
		parseQueue({ repositoryId: 7, events: [event({ state: "dropped", failures })] });
	const failures = [job, { ...job, step: null, units: [] }, { ...job, job: "x".repeat(QUEUE_NAME_LIMIT) }];
	expect(dropped(failures)().events[0]!.failures).toEqual(failures);
	expect(() => parseQueue({ repositoryId: 7, events: [event({ failures })] })).toThrow(/without state dropped/);
	expect(dropped(Array(QUEUE_FAILURE_LIMIT + 1).fill(job))).toThrow(/more than/);
	expect(dropped([{ ...job, units: Array(QUEUE_FAILURE_LIMIT + 1).fill("a") }])).toThrow(/more than/);
	expect(dropped([{ ...job, units: ["x".repeat(QUEUE_NAME_LIMIT + 1)] }])).toThrow(/longer than/);
	expect(dropped([{ ...job, log: "x" }])).toThrow(/unknown field log/);
	expect(dropped("Build")).toThrow(/failing jobs/);
});

const run = (fields: Record<string, unknown> = {}) => ({
	repository: "kixel-ai/quest",
	runId: 1,
	attempt: 1,
	workflow: "ci",
	job: "",
	event: "push",
	branch: "main",
	commit: sha,
	number: null,
	status: "success",
	startedAt: "2030-01-01T00:00:00Z",
	endedAt: "2030-01-01T00:01:00Z",
	...fields,
});

const benchmark = { benchmark: "b", measure: "m", unit: "ns", value: -1.5, lower: null, upper: 2 };
const result = { task: "t", crate: "", suite: "s", test: "x", status: "failed", durationMs: 0, message: "" };

test("parseCi keeps a post exactly and refuses one past its bounds or out of order", () => {
	const post = { run: run(), tests: [result], benchmarks: [benchmark] };
	expect(parseCi(JSON.parse(JSON.stringify(post)))).toEqual(post);
	expect(() => parseCi({ ...post, tests: Array.from({ length: CI_TEST_LIMIT + 1 }, () => result) })).toThrow(
		/more than/,
	);
	expect(() =>
		parseCi({ ...post, benchmarks: Array.from({ length: CI_BENCHMARK_LIMIT + 1 }, () => benchmark) }),
	).toThrow(/more than/);
	expect(() => parseCi({ ...post, run: run({ endedAt: "2029-12-31T23:59:59Z" }) })).toThrow(/ends before/);
	expect(() => parseCi({ ...post, run: run({ attempt: 65536 }) })).toThrow(/attempt/);
	expect(() => parseCi({ ...post, run: run({ job: "x".repeat(1025) }) })).toThrow(/job/);
	expect(() => parseCi({ ...post, benchmarks: [{ ...benchmark, value: Number.NaN }] })).toThrow(/value/);
	expect(() => parseCi({ ...post, tests: [{ ...result, test: "x".repeat(1025) }] })).toThrow(/longer/);
	expect(() => parseCi({ ...post, tests: [{ ...result, suite: "x".repeat(1025) }] })).toThrow(/suite/);
	// A report may name no suite, but one test or measure twice would collapse to one row.
	expect(parseCi({ ...post, tests: [{ ...result, suite: "" }] }).tests[0]!.suite).toBe("");
	expect(() => parseCi({ ...post, tests: [result, { ...result, status: "passed" }] })).toThrow(/test twice/);
	expect(parseCi({ ...post, tests: [result, { ...result, crate: "c" }] }).tests).toHaveLength(2);
	expect(() => parseCi({ ...post, benchmarks: [benchmark, { ...benchmark, value: 1 }] })).toThrow(/twice/);
});
