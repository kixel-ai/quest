// The `kixel-metrics` artifacts the legacy Worker kept in R2, read as `/ingest/ci` takes a run's results: each zip's
// `metrics.json` (Bencher Metric Format samples) and `junit.xml` reports, at the root or under `<task>/` or
// `<task>/<crate>/`, as `quest run --report` writes them. Only the backfill reads these; a CI job posts its results
// itself.

import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";

import { CI_MESSAGE_LIMIT, CI_NAME_LIMIT, type CiBenchmark, type CiTest } from "@kixel-ai/quest-core/core";
import { SaxesParser } from "saxes";

/** An artifact the Worker could not read as metrics, so it stored none of its attempt's results. */
export class Unreadable extends Error {}

/** The most bytes one run attempt's report files may inflate to together, as the Worker allowed. */
export const FILES = 8 << 20;

/** A zip archive's files, listed from its central directory without inflating any. */
export interface Archive {
	names: string[];
	/** The file at `name`, inflated, its declared size taken from `budget` first; refused past it. */
	read(name: string, budget: { left: number }): Uint8Array;
}

/** A zip archive as `actions/upload-artifact` writes one, sizes in its central directory; refuses ZIP64 and encryption. */
export function unzip(zip: Uint8Array): Archive {
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	const fail = (why: string): never => {
		throw new Unreadable(`not a zip archive: ${why}`);
	};
	const u16 = (at: number) => (at + 2 <= zip.length ? view.getUint16(at, true) : fail("truncated"));
	const u32 = (at: number) => (at + 4 <= zip.length ? view.getUint32(at, true) : fail("truncated"));
	let end = -1;
	for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at--)
		if (u32(at) === 0x06054b50) {
			end = at;
			break;
		}
	if (end < 0) fail("no end of central directory");
	const count = u16(end + 10);
	let at = u32(end + 16);
	const files = new Map<string, { method: number; compressed: number; size: number; local: number }>();
	const decoder = new TextDecoder("utf-8", { fatal: true });
	for (let i = 0; i < count; i++) {
		if (u32(at) !== 0x02014b50) fail("a bad central directory entry");
		const flags = u16(at + 8);
		const method = u16(at + 10);
		const compressed = u32(at + 20);
		const size = u32(at + 24);
		const nameLength = u16(at + 28);
		const extra = u16(at + 30);
		const comment = u16(at + 32);
		const local = u32(at + 42);
		if (compressed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) fail("ZIP64");
		if (flags & 1) fail("encrypted");
		const name = decoder.decode(zip.subarray(at + 46, at + 46 + nameLength));
		at += 46 + nameLength + extra + comment;
		if (name.endsWith("/")) continue;
		if (files.has(name)) fail(`${name} twice`);
		files.set(name, { method, compressed, size, local });
	}
	return {
		names: [...files.keys()],
		read(name, budget) {
			const file = files.get(name) ?? fail(`no ${name}`);
			if (file.size > budget.left)
				throw new Unreadable(`its reports inflate past the ${FILES} bytes an attempt may`);
			budget.left -= file.size;
			if (u32(file.local) !== 0x04034b50) fail(`${name} has no local header`);
			const start = file.local + 30 + u16(file.local + 26) + u16(file.local + 28);
			const data = zip.subarray(start, start + file.compressed);
			if (data.length !== file.compressed) fail(`${name} is truncated`);
			let out: Uint8Array;
			try {
				out =
					file.method === 0
						? data
						: file.method === 8
							? inflateRawSync(data, { maxOutputLength: Math.max(1, file.size) })
							: fail(`${name} uses method ${file.method}`);
			} catch (error) {
				if (error instanceof Unreadable) throw error;
				return fail(`${name} does not inflate to its declared size`);
			}
			if (out.length !== file.size) fail(`${name} inflates to ${out.length} bytes, not ${file.size}`);
			return out;
		},
	};
}

/** One report directory of an archive: its task and crate, and its files' paths. */
export interface Report {
	/** Its directory in the archive, empty at the root. */
	dir: string;
	task: string;
	crate: string;
	metrics: string | null;
	junit: string | null;
}

/**
 * The reports among an archive's paths, by directory: `<task>/` and `<task>/<crate>/` name theirs, and one at the root
 * takes `root` as its task. Refuses a report deeper than two directories.
 */
export function reports(names: string[], root: string): Report[] {
	const found = new Map<string, Report>();
	for (const name of names) {
		const parts = name.split("/");
		const file = parts.pop();
		if (file !== "metrics.json" && file !== "junit.xml") continue;
		if (parts.length > 2 || parts.some((p) => p === "" || p === "." || p === ".."))
			throw new Unreadable(`${name} is not a report path`);
		const dir = parts.join("/");
		const report = found.get(dir) ?? {
			dir,
			task: parts[0] ?? root,
			crate: parts[1] ?? "",
			metrics: null,
			junit: null,
		};
		report[file === "junit.xml" ? "junit" : "metrics"] = name;
		found.set(dir, report);
	}
	return [...found.values()];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The bytes the Worker charged a stored point beyond its names, and a test-result row beyond its artifact's name. */
const POINT = 80;
const ROW = 64;

/** The most bytes of points and test results the Worker stored for one run attempt. */
export const STORED = 12 * (4 << 20);

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).length;

/**
 * At least the bytes the Worker charged to store a report's tests under `key` (packages/web/src/junit.ts's `stored`):
 * a row for each report that did not pass, before merging repeats, with its name, and the merged passes' hashes,
 * 65,536 to a row.
 */
export function storedTests(results: CiTest[], failures: string[], key: string): number {
	const row = bytes(key) + ROW;
	const passed = results.filter((t) => t.status === "passed").length;
	const names = failures.reduce((n, id) => n + bytes(id), 0);
	return failures.length * row + names + Math.max(1, Math.ceil(passed / 65_536)) * row + passed * 16;
}

/** The longest benchmark, and measure or unit, name the Worker took, in characters. */
const BENCHMARK_LIMIT = 1024;
const MEASURE_LIMIT = 64;

/**
 * The benchmark points of a `metrics.json` measured at `head`, by the Worker's rules (packages/web/src/metrics.ts), so
 * a file it refused is refused here too. A sample of another commit, such as a paired comparison's base, describes
 * that commit, not the run, and is left out.
 */
export function benchmarks(text: string, head: string): { points: CiBenchmark[]; stored: number } {
	const fail = (why: string): never => {
		throw new Unreadable(`malformed metrics.json: ${why}`);
	};
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		return fail("not JSON");
	}
	const exact = (value: Record<string, unknown>, keys: string[], what: string) => {
		const extra = Object.keys(value).find((key) => !keys.includes(key));
		if (extra !== undefined) fail(`${what} has an unknown field ${JSON.stringify(extra)}`);
	};
	const named = (value: string, limit: number, what: string) => {
		if (value === "" || [...value].length > limit || /\p{Cc}/u.test(value)) fail(`bad ${what} name`);
	};
	const finite = (value: unknown, what: string): number =>
		typeof value === "number" && Number.isFinite(value) ? value : fail(`${what} is not a finite number`);
	if (!isObject(json)) return fail("not an object");
	exact(json, ["units", "samples"], "the file");
	const { units, samples } = json;
	if (!isObject(units)) return fail("units is not an object");
	for (const [measure, unit] of Object.entries(units)) {
		named(measure, MEASURE_LIMIT, "measure");
		if (typeof unit !== "string") return fail(`measure ${measure}'s unit is not a string`);
		named(unit, MEASURE_LIMIT, "unit");
	}
	if (!Array.isArray(samples) || samples.length === 0) return fail("samples is not a non-empty list");
	const points: CiBenchmark[] = [];
	let stored = 0;
	for (const [i, sample] of samples.entries()) {
		const where = `sample ${i}`;
		if (!isObject(sample)) return fail(`${where} is not an object`);
		exact(sample, ["commit", "metrics"], where);
		const commit = sample.commit === undefined ? head : sample.commit;
		if (typeof commit !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit))
			return fail(`${where}'s commit is not a full commit ID`);
		if (!isObject(sample.metrics) || Object.keys(sample.metrics).length === 0)
			return fail(`${where}'s metrics is not a non-empty object`);
		for (const [benchmark, measures] of Object.entries(sample.metrics)) {
			named(benchmark, BENCHMARK_LIMIT, "benchmark");
			if (!isObject(measures) || Object.keys(measures).length === 0)
				return fail(`${where}'s ${benchmark} is not a non-empty object`);
			for (const [measure, metric] of Object.entries(measures)) {
				const what = `${where}'s ${benchmark} ${measure}`;
				const unit = units[measure];
				if (typeof unit !== "string") return fail(`${what} has no unit`);
				if (!isObject(metric)) return fail(`${what} is not an object`);
				exact(metric, ["value", "lower_value", "upper_value"], what);
				const value = finite(metric.value, `${what}'s value`);
				const lower =
					metric.lower_value === undefined ? null : finite(metric.lower_value, `${what}'s lower_value`);
				const upper =
					metric.upper_value === undefined ? null : finite(metric.upper_value, `${what}'s upper_value`);
				if ((lower !== null && lower > value) || (upper !== null && upper < value))
					fail(`${what}'s value is outside its bounds`);
				stored += bytes(benchmark) + bytes(measure) + bytes(unit) + POINT;
				if (commit === head) points.push({ benchmark, measure, unit, value, lower, upper });
			}
		}
	}
	return { points, stored };
}

/** The longest test id the Worker kept, and how much of a longer one it kept before `#` and a hash of the whole. */
const ID_LIMIT = 1024;
const ID_HEAD = ID_LIMIT - 17;

/**
 * A test's id as the Worker kept it (packages/web/src/junit.ts's `reports` and `bounded`): `class::name`, its control
 * characters spaces, a longer one cut and ended with `#` and 16 hex digits of its SHA-256.
 */
export function workerId(classname: string, test: string): string {
	const id = (classname === "" ? test : `${classname}::${test}`).replace(/[\p{Cc}\u2028\u2029]+/gu, " ");
	const chars = [...id];
	if (chars.length <= ID_LIMIT) return id;
	const digest = createHash("sha256").update(id).digest("hex").slice(0, 16);
	return `${chars.slice(0, ID_HEAD).join("")}#${digest}`;
}

/** A child of `testcase` that says it failed, and one that says it failed before a retry passed. */
const FAILED = new Set(["failure", "error", "rerunFailure", "rerunError"]);
const FLAKY = new Set(["flakyFailure", "flakyError"]);

/** How bad a status is, so a test reported twice keeps its worst. */
export const RANK: Record<CiTest["status"], number> = { skipped: 0, passed: 1, flaky: 2, failed: 3 };

/** A name cut to what a CI post keeps. */
const name = (value: string): string => {
	const chars = [...value.replace(/\p{Cc}/gu, " ")];
	return chars.length <= CI_NAME_LIMIT ? chars.join("") : chars.slice(0, CI_NAME_LIMIT).join("");
};

/**
 * Each test of a JUnit report, by its class (or its suite's name where it names none) and its name, a test reported
 * twice merged to its worst status, and each report that failed or flaked before merging, which the Worker charged
 * one by one. Fails on XML that is not well formed, a DTD, or a test with no name.
 */
export function tests(text: string, task: string, crate: string): { tests: CiTest[]; failures: string[] } {
	const parser = new SaxesParser();
	const suites: string[] = [];
	const found = new Map<string, CiTest>();
	const failures: string[] = [];
	let test: (CiTest & { raw: [string, string]; failed: boolean; flaky: boolean; skipped: boolean }) | null = null;
	let depth = 0;
	const fail = (why: string): never => {
		throw new Unreadable(`malformed junit.xml: ${why}`);
	};
	parser.on("doctype", () => fail("it declares a DTD"));
	parser.on("opentag", (tag) => {
		if (depth === 0 && tag.name !== "testsuites" && tag.name !== "testsuite")
			fail(`its root is ${tag.name}, not testsuites or testsuite`);
		depth++;
		const attr = (key: string) => {
			const value = tag.attributes[key];
			return typeof value === "string" ? value : "";
		};
		if (tag.name === "testsuite") suites.push(attr("name"));
		else if (tag.name === "testcase") {
			if (test !== null || suites.length === 0) fail("a testcase is outside a testsuite");
			if (attr("name") === "") fail("a testcase has no name");
			const time = Number.parseFloat(attr("time"));
			test = {
				task,
				crate,
				suite: name(attr("classname") || (suites.at(-1) ?? "")),
				test: name(attr("name")),
				raw: [attr("classname") || (suites.at(-1) ?? ""), attr("name")],
				status: "passed",
				durationMs: Number.isFinite(time) && time >= 0 ? Math.round(time * 1000) : null,
				message: "",
				failed: false,
				flaky: false,
				skipped: false,
			};
		} else if (test !== null) {
			if (FAILED.has(tag.name)) {
				test.failed = true;
				if (test.message === "") test.message = attr("message").slice(0, CI_MESSAGE_LIMIT);
			} else if (FLAKY.has(tag.name)) test.flaky = true;
			else if (tag.name === "skipped") test.skipped = true;
		}
	});
	parser.on("closetag", (tag) => {
		depth--;
		if (tag.name === "testsuite") suites.pop();
		if (tag.name !== "testcase" || test === null) return;
		const { failed, flaky, skipped, ...result } = test;
		test = null;
		result.status = failed ? "failed" : flaky ? "flaky" : skipped ? "skipped" : "passed";
		const { raw, ...row } = result;
		if (failed || flaky) failures.push(workerId(...raw));
		const key = JSON.stringify([row.suite, row.test]);
		const had = found.get(key);
		if (had === undefined || RANK[row.status] > RANK[had.status]) found.set(key, row);
	});
	try {
		parser.write(text).close();
	} catch (error) {
		if (error instanceof Unreadable) throw error;
		fail(error instanceof Error ? error.message : String(error));
	}
	return { tests: [...found.values()], failures };
}
