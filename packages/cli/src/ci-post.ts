// A job can post itself or hand its reports and measurements to a trusted job in the same run attempt.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, sep } from "node:path";

import { CI_AUDIENCE } from "@kixel-ai/quest-protocol/oidc";
import {
	CI_BENCHMARK_LIMIT,
	CI_TEST_LIMIT,
	type CiBenchmark,
	type CiRun,
	type CiStatus,
	type CiTest,
	type CiUpload,
	INGEST,
	ciMeasurements,
	parseCi,
	readJunit,
	readMetrics,
	reportDirs,
} from "@kixel-ai/quest-core/core";

import { actionsToken, tokenRequest } from "./actions-token";
import { serverUrl } from "./query";
import { decode } from "./reports";
import { INGEST_TOKEN, INGEST_URL, ingestTarget } from "./tokens";

/** What a post says beyond what the job's environment does. */
export interface CiPostOptions {
	/** The directory `quest test --report` wrote, or null when the run wrote none. */
	report: string | null;
	/** A stage table written by quest ci run or a custom runner. */
	stages?: string;
	status: CiStatus;
	/** When the job started, as an ISO 8601 time. */
	startedAt: string;
	/** When the job ended, as an ISO 8601 time, or null for now, when the job posts itself as it ends. */
	endedAt: string | null;
	/** The job's name, unique within its run attempt. */
	job: string;
}

/** What a post needs from its host. */
export interface CiPostDependencies {
	env: NodeJS.ProcessEnv;
	fetch: (url: string, init: RequestInit) => Promise<Response>;
	now(): number;
}

/** The job in its run attempt, as GitHub Actions' environment and the job's OIDC token both name the attempt. */
function actionsRun(env: NodeJS.ProcessEnv, options: CiPostOptions, now: number): CiRun {
	const need = (name: string): string => {
		const value = env[name];
		if (!value) throw new Error(`quest ci post runs in a GitHub Actions job, but ${name} is unset`);
		return value;
	};
	const whole = (name: string): number => {
		const value = need(name);
		if (!/^[1-9]\d*$/.test(value)) throw new Error(`${name} is ${value}, not a whole number`);
		return Number(value);
	};
	if (options.job === "") throw new Error("--job is empty");
	const time = (flag: string, value: string): number => {
		const at = Date.parse(value);
		if (Number.isNaN(at)) throw new Error(`${flag} ${value} is not a time`);
		return at;
	};
	const started = time("--started-at", options.startedAt);
	const ended = options.endedAt === null ? now : time("--ended-at", options.endedAt);
	if (options.endedAt !== null && ended < started)
		throw new Error(`--ended-at ${options.endedAt} is before --started-at ${options.startedAt}`);
	const ref = need("GITHUB_REF");
	const pull = /^refs\/pull\/(\d+)\//.exec(ref);
	return {
		repository: need("GITHUB_REPOSITORY").toLowerCase(),
		runId: whole("GITHUB_RUN_ID"),
		attempt: whole("GITHUB_RUN_ATTEMPT"),
		workflow: need("GITHUB_WORKFLOW"),
		job: options.job,
		event: need("GITHUB_EVENT_NAME"),
		// As the server reads the token's `ref`: a branch without `refs/heads/`, anything else whole.
		branch: ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref,
		commit: need("GITHUB_SHA"),
		number: pull === null ? null : Number(pull[1]),
		status: options.status,
		startedAt: new Date(started).toISOString(),
		endedAt: new Date(ended).toISOString(),
	};
}

/**
 * The tests and the benchmark points measured at `head` in a `quest test --report` directory: each `<task>/` and
 * `<task>/<unit>/` holding a `junit.xml`, a `metrics.json`, or both, a measure sampled twice keeping the
 * later point in file and path order. Fails on a report it cannot read or one at the root.
 */
export function readReports(dir: string, head: string): { tests: CiTest[]; benchmarks: CiBenchmark[] } {
	if (!statSync(dir).isDirectory()) throw new Error(`--report ${dir} is not a directory`);
	// In path order, so which of two reports giving one measure wins never depends on the filesystem's.
	const names = readdirSync(dir, { recursive: true, encoding: "utf8" })
		.map((name) => name.split(sep).join("/"))
		.sort();
	const tests: CiTest[] = [];
	const benchmarks = new Map<string, CiBenchmark>();
	const text = (name: string): string => {
		const read = decode(readFileSync(join(dir, name)));
		if (read === null) throw new Error(`${name} is not UTF-8`);
		return read;
	};
	for (const report of reportDirs(names, "")) {
		if (report.dir === "") throw new Error(`${dir} holds a report at its root, which names no task`);
		try {
			// One at a time: a large report's tests would pass the engine's argument limit spread into one call.
			if (report.junit !== null)
				for (const test of readJunit(text(report.junit), report.task, report.crate).tests) tests.push(test);
			if (report.metrics !== null)
				for (const { commit, ...point } of readMetrics(text(report.metrics), head)) {
					// Another commit's sample, such as a paired comparison's base, describes that commit, not this run.
					if (commit !== head) continue;
					// A measure sampled twice, in one file or two, keeps the later point in path order, as the Worker kept it.
					benchmarks.set(JSON.stringify([point.benchmark, point.measure, point.unit]), point);
				}
		} catch (error) {
			throw new Error(`${report.dir}: ${(error as Error).message}`, { cause: error });
		}
	}
	return { tests, benchmarks: [...benchmarks.values()] };
}

/** Accept a JSON array, one JSON object per line, or a tab-separated table with column names. */
export function readStages(path: string) {
	const file = statSync(path);
	if (!file.isFile() || file.size > INGEST.ci.limit)
		throw new Error("--stages needs a regular file within the CI post limit");
	const text = decode(readFileSync(path))
		?.trimStart()
		.replace(/[\r\n]+$/, "");
	if (!text) throw new Error("--stages needs a nonempty UTF-8 table");
	if (text.startsWith("[")) return ciMeasurements(JSON.parse(text));
	const lines = text.split(/\r?\n/);
	if (text.startsWith("{")) return ciMeasurements(lines.map((line) => JSON.parse(line)));
	const columns = lines.shift()!.split("\t");
	if (new Set(columns).size !== columns.length) throw new Error("duplicate --stages column");
	return ciMeasurements(
		lines.map((line) => {
			const fields = line.split("\t");
			if (fields.length !== columns.length) throw new Error("wrong number of --stages fields");
			return Object.fromEntries(
				columns.flatMap((key, i) => {
					const value = fields[i]!;
					if (!value) return [];
					return [[key, key === "name" || key === "status" ? value : JSON.parse(value)]];
				}),
			);
		}),
	);
}

/** The bytes a post leaves for its run and brackets beyond its tests and benchmarks. */
const OVERHEAD = 64 * 1024;

/**
 * `upload` split into posts within the server's body and list limits, each with the run, so a large run lands whole
 * across several. One without tests or benchmarks is one post of its run.
 */
export function batches(upload: CiUpload, limit: number = INGEST.ci.limit): CiUpload[] {
	const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) + 1;
	const room = limit - OVERHEAD - bytes(upload.run);
	const out: CiUpload[] = [];
	let current: CiUpload = { run: upload.run, tests: [], benchmarks: [] };
	let size = 0;
	if (upload.stages) {
		current.stages = upload.stages;
		size = bytes(upload.stages);
		if (size > room) throw new Error("stage table exceeds a CI post");
	}
	const add = <K extends "tests" | "benchmarks">(list: K, item: CiUpload[K][number], max: number) => {
		const n = bytes(item);
		if (n > room) throw new Error(`a ${list === "tests" ? "test" : "benchmark"} takes ${n} bytes, past a post's`);
		if (size + n > room || current[list].length === max) {
			out.push(current);
			current = { run: upload.run, tests: [], benchmarks: [] };
			size = 0;
		}
		(current[list] as CiUpload[K][number][]).push(item);
		size += n;
	};
	for (const test of upload.tests) add("tests", test, CI_TEST_LIMIT);
	for (const point of upload.benchmarks) add("benchmarks", point, CI_BENCHMARK_LIMIT);
	out.push(current);
	return out;
}

/** Where to post and the bearer token to post with: the host's ingest token, else the job's OIDC token. */
async function credential(deps: CiPostDependencies): Promise<{ url: string; token: string }> {
	const target = ingestTarget(deps.env);
	if (target !== null) return target;
	const request = tokenRequest(deps.env);
	if (request === null)
		throw new Error(
			`quest ci post needs ${INGEST_URL} and either ${INGEST_TOKEN} or the job's GitHub Actions OIDC token, or ingest.json with neither variable set, ` +
				"which a job with `permissions: id-token: write` holds",
		);
	const url = serverUrl(deps.env);
	return { url, token: await actionsToken(request, CI_AUDIENCE, deps.fetch) };
}

/** Post the job and its reports, returning a line saying what landed. */
export async function ciPost(options: CiPostOptions, deps: CiPostDependencies): Promise<string> {
	const run = actionsRun(deps.env, options, deps.now());
	const read = options.report === null ? { tests: [], benchmarks: [] } : readReports(options.report, run.commit);
	// Checked whole before anything is sent, as the server will, so a post never lands in part.
	const measured = options.stages === undefined ? undefined : readStages(options.stages);
	const posts = batches({ run: { ...run, ...measured?.totals }, ...read, stages: measured?.stages }).map((post) =>
		parseCi(post),
	);
	const { url, token } = await credential(deps);
	for (const post of posts) {
		const response = await deps.fetch(url + INGEST.ci.path, {
			method: "POST",
			redirect: "error",
			signal: AbortSignal.timeout(60_000),
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify(post),
		});
		const body = await response.text();
		if (!response.ok) {
			let why = body;
			try {
				why = String((JSON.parse(body) as { error?: unknown }).error ?? body);
			} catch {}
			throw new Error(`${url}${INGEST.ci.path} answered ${response.status}: ${why.slice(0, 500)}`);
		}
	}
	const many = posts.length === 1 ? "" : ` in ${posts.length} posts`;
	return (
		`posted ${run.repository} run ${run.runId} attempt ${run.attempt} job ${run.job} (${run.status}): ` +
		`${read.tests.length} tests and ${read.benchmarks.length} benchmark points${many}`
	);
}
