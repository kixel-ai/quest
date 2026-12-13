// quest ci post: a job's run attempt and the reports `quest test --report` wrote, posted to `/ingest/ci` against a fake
// server and a fake GitHub token service.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect, test } from "bun:test";

import {
	CI_MESSAGE_LIMIT,
	CI_NAME_LIMIT,
	type CiUpload,
	parseCi,
	readJunit,
	unitNameSegment,
} from "@kixel-ai/quest-core/core";

import { type CiPostOptions, batches, ciPost, readReports } from "../packages/cli/src/ci-post";
import { tempDir } from "./fixture";

const HEAD = "9".repeat(40);
const BASE = "1".repeat(40);
const NOW = Date.parse("2030-03-04T12:30:00Z");

const ACTIONS = {
	GITHUB_REPOSITORY: "Kixel-AI/Quest",
	GITHUB_RUN_ID: "123456789",
	GITHUB_RUN_ATTEMPT: "2",
	GITHUB_WORKFLOW: "Windows",
	GITHUB_EVENT_NAME: "pull_request",
	GITHUB_REF: "refs/pull/7/merge",
	GITHUB_SHA: HEAD,
	QUEST_INGEST_URL: "https://ingest.example",
};

function reports(files: Record<string, string>): string {
	const dir = tempDir();
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, name)), { recursive: true });
		writeFileSync(join(dir, name), text);
	}
	return dir;
}

/** A nextest-style report: a retry that passed, one that never did with a long message, a skip, and a test run twice. */
const JUNIT = `\ufeff<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="nextest-run">
	<testsuite name="moq" tests="5">
		<testcase name="retries" classname="moq::send" time="1.25">
			<flakyFailure message="timed out once" type="test failure"/>
		</testcase>
		<testcase name="breaks" classname="moq::send" time="0.5">
			<failure message="${"x".repeat(CI_MESSAGE_LIMIT + 10)}"/>
			<rerunFailure message="still broken"/>
		</testcase>
		<testcase name="ignored" classname="moq::send"><skipped/></testcase>
		<testcase name="twice" classname="moq::send" time="0.001"/>
		<testcase name="twice" classname="moq::send" time="0.002"><failure message="second"/></testcase>
		<testcase name="suiteless"/>
	</testsuite>
</testsuites>
`;

const METRICS = JSON.stringify({
	units: { latency: "ns", throughput: "ops/s" },
	samples: [
		{ metrics: { parse: { latency: { value: 12.5, lower_value: 11 } } } },
		{ commit: BASE, metrics: { parse: { latency: { value: 99 } } } },
		{ commit: HEAD, metrics: { parse: { throughput: { value: 1000, upper_value: 1100 } } } },
	],
});

const options = (fields: Partial<CiPostOptions> = {}): CiPostOptions => ({
	report: null,
	status: "failure",
	startedAt: "2030-03-04T12:20:00Z",
	endedAt: null,
	job: "windows-X64",
	...fields,
});

/** A fake ingest server, and GitHub's token service when `oidc` is set, recording each post. */
function server(answer: (post: CiUpload) => Response = () => Response.json({ rows: {} })) {
	const posts: { auth: string | null; body: CiUpload }[] = [];
	const tokenRequests: string[] = [];
	const fetch = async (url: string, init: RequestInit) => {
		const headers = new Headers(init.headers);
		if (url.startsWith("https://token.actions.example/")) {
			tokenRequests.push(`${url} ${headers.get("authorization")}`);
			return Response.json({ value: "a.oidc.token" });
		}
		expect(url).toBe("https://ingest.example/ingest/ci");
		expect(init.method).toBe("POST");
		const body = JSON.parse(String(init.body)) as CiUpload;
		posts.push({ auth: headers.get("authorization"), body });
		return answer(body);
	};
	return { fetch, posts, tokenRequests };
}

test("posts a run's tests and benchmark points, checked as the server checks them, with the job's OIDC token", async () => {
	const dir = reports({
		"test/junit.xml": JUNIT,
		"test/moq-relay/junit.xml": '<testsuite name="relay"><testcase name="connects" time="2"/></testsuite>',
		"test/%40moq%2Flite/junit.xml": '<testsuite name="lite"><testcase name="connects"/></testsuite>',
		"bench/metrics.json": METRICS,
	});
	const fake = server();
	const env = {
		...ACTIONS,
		ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/?x=1",
		ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
	};
	const line = await ciPost(options({ report: dir }), { env, fetch: fake.fetch, now: () => NOW });
	expect(line).toBe(
		"posted kixel-ai/quest run 123456789 attempt 2 job windows-X64 (failure): 7 tests and 2 benchmark points",
	);
	expect(fake.tokenRequests).toEqual([
		"https://token.actions.example/?x=1&audience=kixel.quest%2Fci bearer request-token",
	]);
	expect(fake.posts).toHaveLength(1);
	const { auth, body } = fake.posts[0]!;
	expect(auth).toBe("Bearer a.oidc.token");
	expect(parseCi(body)).toEqual(body);
	expect(body.run).toEqual({
		repository: "kixel-ai/quest",
		runId: 123456789,
		attempt: 2,
		workflow: "Windows",
		job: "windows-X64",
		event: "pull_request",
		branch: "refs/pull/7/merge",
		commit: HEAD,
		number: 7,
		status: "failure",
		startedAt: "2030-03-04T12:20:00.000Z",
		endedAt: "2030-03-04T12:30:00.000Z",
	});
	const byName = Object.fromEntries(body.tests.map((t) => [`${t.task}/${t.crate}/${t.suite}/${t.test}`, t]));
	expect(byName["test//moq::send/retries"]).toEqual({
		task: "test",
		crate: "",
		suite: "moq::send",
		test: "retries",
		status: "flaky",
		durationMs: 1250,
		message: "",
	});
	expect(byName["test//moq::send/breaks"]!.status).toBe("failed");
	expect(byName["test//moq::send/breaks"]!.message).toBe("x".repeat(CI_MESSAGE_LIMIT));
	expect(byName["test//moq::send/ignored"]!.status).toBe("skipped");
	// Run twice, it keeps its worst.
	expect(byName["test//moq::send/twice"]).toMatchObject({ status: "failed", durationMs: 2, message: "second" });
	// A testcase with no class files under its suite.
	expect(byName["test//moq/suiteless"]!.status).toBe("passed");
	expect(byName["test/moq-relay/relay/connects"]).toMatchObject({ crate: "moq-relay", durationMs: 2000 });
	expect(byName["test/@moq/lite/lite/connects"]).toMatchObject({ task: "test", crate: "@moq/lite" });
	// The base's sample describes another commit and is left out.
	expect(body.benchmarks).toEqual([
		{ benchmark: "parse", measure: "latency", unit: "ns", value: 12.5, lower: 11, upper: null },
		{ benchmark: "parse", measure: "throughput", unit: "ops/s", value: 1000, lower: null, upper: 1100 },
	]);
});

test("a host's ingest token wins over the job's OIDC token, and a run without reports posts its status alone", async () => {
	const fake = server();
	const env = {
		...ACTIONS,
		GITHUB_EVENT_NAME: "push",
		GITHUB_REF: "refs/heads/main",
		QUEST_INGEST_TOKEN: "land-token",
		ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/",
		ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
	};
	await ciPost(options({ status: "cancelled", job: "windows-ARM64" }), {
		env,
		fetch: fake.fetch,
		now: () => NOW,
	});
	expect(fake.tokenRequests).toEqual([]);
	expect(fake.posts.map((p) => p.auth)).toEqual(["Bearer land-token"]);
	expect(fake.posts[0]!.body).toMatchObject({
		run: { branch: "main", number: null, status: "cancelled", workflow: "Windows", job: "windows-ARM64" },
		tests: [],
		benchmarks: [],
	});
});

test("scoped and dot-terminated report unit names round trip through a single directory", () => {
	const files = Object.fromEntries(
		["@kixel-ai/quest-core", "@moq/lite.", "one", "one."].map((name) => [
			`check/${unitNameSegment(name)}/junit.xml`,
			'<testsuite name="unit"><testcase name="passes"/></testsuite>',
		]),
	);
	expect(Object.keys(files)).toEqual([
		"check/%40kixel-ai%2Fquest-core/junit.xml",
		"check/%40moq%2Flite%2E/junit.xml",
		"check/one/junit.xml",
		"check/one%2E/junit.xml",
	]);
	expect(
		readReports(reports(files), HEAD)
			.tests.map(({ crate }) => crate)
			.sort(),
	).toEqual(["@kixel-ai/quest-core", "@moq/lite.", "one", "one."]);
});

test("a report segment unitNameSegment never escapes keeps its literal %", () => {
	const files = { "bench/foo%20bar/junit.xml": '<testsuite name="unit"><testcase name="passes"/></testsuite>' };
	expect(readReports(reports(files), HEAD).tests.map(({ crate }) => crate)).toEqual(["foo%20bar"]);
});

test("fails before posting without a credential, outside a job, or on a report it cannot read", async () => {
	const fake = server();
	const post = (env: Record<string, string>, fields: Partial<CiPostOptions> = {}) =>
		ciPost(options(fields), { env, fetch: fake.fetch, now: () => NOW });
	await expect(post(ACTIONS)).rejects.toThrow(/QUEST_INGEST_TOKEN or the job's GitHub Actions OIDC token/);
	const { GITHUB_RUN_ID: _, ...noRun } = ACTIONS;
	await expect(post(noRun)).rejects.toThrow("GITHUB_RUN_ID is unset");
	const token = { ...ACTIONS, QUEST_INGEST_TOKEN: "t" };
	await expect(post(token, { startedAt: "yesterday" })).rejects.toThrow("--started-at yesterday is not a time");
	await expect(post(token, { endedAt: "later" })).rejects.toThrow("--ended-at later is not a time");
	await expect(post(token, { endedAt: "2030-03-04T12:19:59Z" })).rejects.toThrow(/is before --started-at/);
	await expect(post(token, { job: "" })).rejects.toThrow("--job is empty");
	await expect(post(token, { report: reports({ "junit.xml": JUNIT }) })).rejects.toThrow(/at its root/);
	await expect(post(token, { report: reports({ "a/junit.xml": "<report/>" }) })).rejects.toThrow(
		"a: its root is report, not testsuites or testsuite",
	);
	await expect(post(token, { report: reports({ "a/b/c/junit.xml": JUNIT }) })).rejects.toThrow(/not a report path/);
	await expect(post(token, { report: reports({ "a/%40a%2F..%2Fx/junit.xml": JUNIT }) })).rejects.toThrow(
		/not a report path/,
	);
	await expect(post(token, { report: reports({ "a/one%2Ejs%2E/junit.xml": JUNIT }) })).rejects.toThrow(
		/not a report path/,
	);
	await expect(post(token, { report: join(tempDir(), "missing") })).rejects.toThrow(/ENOENT/);
	expect(fake.posts).toEqual([]);
});

test("a benchmark measure sampled twice, in one file or two, keeps its later point", () => {
	const twice = (value: number) => ({ metrics: { parse: { latency: { value } } } });
	const metrics = (...values: number[]) => JSON.stringify({ units: { latency: "ns" }, samples: values.map(twice) });
	const value = (files: Record<string, string>) => readReports(reports(files), HEAD).benchmarks.map((b) => b.value);
	expect(value({ "a/metrics.json": metrics(1, 2) })).toEqual([2]);
	expect(value({ "a/metrics.json": metrics(1), "b/metrics.json": metrics(3) })).toEqual([3]);
});

test("a name past the limit keeps its start and a hash of the whole, within the UTF-16 limit", () => {
	const long = (tail: string) => `${"\u{1F600}".repeat(600)}${tail}`;
	const { tests } = readJunit(
		`<testsuite name="s"><testcase name="${long("a")}"/><testcase name="${long("b")}"/><testcase name="short"/></testsuite>`,
		"t",
		"",
	);
	const names = tests.map((t) => t.test);
	expect(new Set(names).size).toBe(3);
	expect(names).toContain("short");
	for (const name of names.filter((n) => n !== "short")) {
		expect(name.length).toBeLessThanOrEqual(CI_NAME_LIMIT);
		expect(name).toMatch(/^(\u{1F600})+#[0-9a-f]{16}$/u);
	}
	const run = {
		repository: "kixel-ai/quest",
		runId: 1,
		attempt: 1,
		workflow: "w",
		job: "j",
		event: "push",
		branch: "main",
		commit: HEAD,
		number: null,
		status: "success",
		startedAt: "2030-03-04T12:20:00.000Z",
		endedAt: "2030-03-04T12:20:00.000Z",
	};
	expect(parseCi({ run, tests, benchmarks: [] }).tests).toEqual(tests);
});

test("a later job posts another job's end rather than its own now", async () => {
	const fake = server();
	await ciPost(options({ endedAt: "2030-03-04T12:25:00+00:00" }), {
		env: { ...ACTIONS, QUEST_INGEST_TOKEN: "t" },
		fetch: fake.fetch,
		now: () => NOW,
	});
	expect(fake.posts.map((p) => p.body.run.endedAt)).toEqual(["2030-03-04T12:25:00.000Z"]);
});

test("a refused post fails with the server's reason", async () => {
	const fake = server(() => Response.json({ error: "the token is for another run" }, { status: 403 }));
	await expect(
		ciPost(options(), { env: { ...ACTIONS, QUEST_INGEST_TOKEN: "t" }, fetch: fake.fetch, now: () => NOW }),
	).rejects.toThrow("https://ingest.example/ingest/ci answered 403: the token is for another run");
});

test("a run past one post's bytes splits across posts, each naming the run", () => {
	const dir = reports({
		"test/junit.xml": `<testsuite name="s">${Array.from({ length: 300 }, (_, i) => `<testcase name="t${i}"><failure message="${"m".repeat(1000)}"/></testcase>`).join("")}</testsuite>`,
		"bench/metrics.json": METRICS,
	});
	const read = readReports(dir, HEAD);
	const upload: CiUpload = {
		run: {
			repository: "kixel-ai/quest",
			runId: 1,
			attempt: 1,
			workflow: "w",
			job: "j",
			event: "push",
			branch: "main",
			commit: HEAD,
			number: null,
			status: "success",
			startedAt: "2030-03-04T12:20:00.000Z",
			endedAt: "2030-03-04T12:30:00.000Z",
		},
		...read,
	};
	const limit = 64 * 1024 + 100_000;
	const stages = [{ name: "build", status: "success", wallMs: 42 }] as const;
	const posts = batches({ ...upload, stages: [...stages] }, limit);
	expect(posts.flatMap((post) => post.stages ?? [])).toEqual([...stages]);
	expect(posts.length).toBeGreaterThan(2);
	for (const post of posts) {
		expect(post.run).toEqual(upload.run);
		expect(Buffer.byteLength(JSON.stringify(post))).toBeLessThan(limit);
		expect(parseCi(post)).toEqual(post);
	}
	expect(posts.flatMap((p) => p.tests)).toEqual(upload.tests);
	expect(posts.flatMap((p) => p.benchmarks)).toEqual(upload.benchmarks);
	expect(batches({ ...upload, tests: [], benchmarks: [] })).toEqual([{ ...upload, tests: [], benchmarks: [] }]);
});

test("stage tables contribute measured sums and the maximum peak without changing the job", async () => {
	const fake = server();
	const rows = [
		{
			name: "install",
			status: "success",
			wallMs: 10,
			cpuMs: 0.25,
			peakMemoryBytes: 22,
			ioReadBytes: 4,
			psiMemoryMs: 1.75,
			nixBuiltPaths: 0,
		},
		{
			name: "gate",
			status: "failure",
			wallMs: 20,
			cpuMs: 2,
			peakMemoryBytes: 13,
			ioReadBytes: 5,
			psiMemoryMs: 1,
			nixBuiltPaths: 2,
		},
	];
	const tsv = [Object.keys(rows[0]), ...rows.map(Object.values)].map((row) => row.join("\t")).join("\n");
	for (const table of [tsv, JSON.stringify(rows), rows.map((row) => JSON.stringify(row)).join("\n")]) {
		const dir = reports({ stages: table });
		await ciPost(options({ stages: join(dir, "stages") }), {
			env: { ...ACTIONS, QUEST_INGEST_TOKEN: "host" },
			fetch: fake.fetch,
			now: () => NOW,
		});
		const body = fake.posts.at(-1)!.body;
		expect(body.run).toMatchObject({
			job: "windows-X64",
			cpuMs: 2.25,
			peakMemoryBytes: 22,
			ioReadBytes: 9,
			psiMemoryMs: 2.75,
			nixBuiltPaths: 2,
		});
		expect(body.stages).toEqual(rows.map(({ ioReadBytes: _, psiMemoryMs: __, ...stage }) => stage));
		expect(parseCi(body)).toEqual(body);
	}
});

test("an invalid artifact fails before requesting OIDC or sending any rows", async () => {
	const fake = server();
	const row = { name: "gate", status: "success", wallMs: 1 };
	for (const bad of [
		[row, row],
		[{ ...row, job: "another" }],
		[{ ...row, psiIoMs: -1 }],
		[{ ...row, ioReadBytes: 1.5 }],
		[],
	]) {
		const stages = join(reports({ table: JSON.stringify(bad) }), "table");
		await expect(
			ciPost(options({ stages }), {
				env: {
					...ACTIONS,
					ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/",
					ACTIONS_ID_TOKEN_REQUEST_TOKEN: "token",
				},
				fetch: fake.fetch,
				now: () => NOW,
			}),
		).rejects.toThrow(/CI post/);
	}
	expect(fake.posts).toEqual([]);
	expect(fake.tokenRequests).toEqual([]);
});
