// The reports `quest test --report <dir>` writes: each task's (or Cargo
// crate's or npm package's) `junit.xml` and `metrics.json` (Bencher Metric Format samples), under `<task>/` or
// `<task>/<unit>/`. The rules are the legacy Worker's (the legacy artifact collectors), so `quest test`
// refuses what it would.

import type { CiBenchmark } from "@kixel-ai/quest-protocol/ci";
import { isPackageUnitName, unitNameSegment } from "@kixel-ai/quest-protocol/unit-name";
import { SaxesParser } from "saxes";

/** One report directory: its task and crate, and its files' paths. */
export interface ReportDir {
	/** Its directory, empty at the root. */
	dir: string;
	task: string;
	crate: string;
	metrics: string | null;
	junit: string | null;
}

/**
 * The reports among `names`, by directory: `<task>/` and `<task>/<unit>/` name theirs, and one at the root takes `root`
 * as its task. Scoped and dot-terminated package names are decoded from a single segment. Throws on a malformed report path.
 */
export function reportDirs(names: string[], root: string): ReportDir[] {
	const found = new Map<string, ReportDir>();
	for (const name of names) {
		const parts = name.split("/");
		const file = parts.pop();
		if (file !== "metrics.json" && file !== "junit.xml") continue;
		if (parts.length > 2 || parts.some((p) => p === "" || p === "." || p === ".."))
			throw new Error(`${name} is not a report path`);
		const dir = parts.join("/");
		const report = found.get(dir) ?? {
			dir,
			task: parts[0] ?? root,
			crate: reportUnit(parts[1] ?? "", name),
			metrics: null,
			junit: null,
		};
		report[file === "junit.xml" ? "junit" : "metrics"] = name;
		found.set(dir, report);
	}
	return [...found.values()];
}

// Only segments `unitNameSegment` escapes are decoded; any other `%` passes through as the legacy reports did.
function reportUnit(segment: string, path: string): string {
	if (!segment.startsWith("%40") && !segment.endsWith("%2E")) return segment;
	let name: string;
	try {
		name = decodeURIComponent(segment);
	} catch (cause) {
		throw new Error(`${path} is not a report path`, { cause });
	}
	if (!isPackageUnitName(name) || unitNameSegment(name) !== segment) throw new Error(`${path} is not a report path`);
	return name;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The longest benchmark, and measure or unit, name taken, in characters, as Bencher allows. */
const BENCHMARK_LIMIT = 1024;
const MEASURE_LIMIT = 64;

/** A benchmark point and the commit its sample measured. */
export type MetricsPoint = CiBenchmark & { commit: string };

/**
 * Every benchmark point of a `metrics.json`, each with the commit its sample measured, `head` where it names none.
 * Throws why on anything but an object of `units`, each measure's unit, and a non-empty list of `samples`, each an
 * optional full `commit` ID and `metrics` in the Bencher Metric Format, every measure with a unit and finite values
 * inside their bounds.
 */
export function readMetrics(text: string, head: string): MetricsPoint[] {
	const fail = (why: string): never => {
		throw new Error(why);
	};
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		return fail("it is not JSON");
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
	if (!isObject(json)) return fail("it is not an object");
	exact(json, ["units", "samples"], "the file");
	const { units, samples } = json;
	if (!isObject(units)) return fail("units is not an object");
	for (const [measure, unit] of Object.entries(units)) {
		named(measure, MEASURE_LIMIT, "measure");
		if (typeof unit !== "string") return fail(`measure ${measure}'s unit is not a string`);
		named(unit, MEASURE_LIMIT, "unit");
	}
	if (!Array.isArray(samples) || samples.length === 0) return fail("samples is not a non-empty list");
	const points: MetricsPoint[] = [];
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
				const lower = metric.lower_value === undefined ? null : finite(metric.lower_value, `${what}'s lower_value`);
				const upper = metric.upper_value === undefined ? null : finite(metric.upper_value, `${what}'s upper_value`);
				if ((lower !== null && lower > value) || (upper !== null && upper < value))
					fail(`${what}'s value is outside its bounds`);
				points.push({ benchmark, measure, unit, value, lower, upper, commit });
			}
		}
	}
	return points;
}

/** A child of `testcase` that says it failed, and one that says it failed before a retry passed. */
const FAILED = new Set(["failure", "error", "rerunFailure", "rerunError"]);
const FLAKY = new Set(["flakyFailure", "flakyError"]);

/** One testcase, as its report named it. */
export interface Testcase {
	/** Its `classname`, or its suite's name where it names none. */
	suite: string;
	name: string;
	/** `flaky` failed, then passed on retry. */
	status: "passed" | "failed" | "flaky" | "skipped";
}

/**
 * Each testcase of a JUnit report, in order. Throws why on XML that is not well formed, a DTD, a root other than
 * `testsuites` or `testsuite`, a testcase outside a testsuite, or a testcase with no name.
 */
export function readJunit(text: string): Testcase[] {
	const parser = new SaxesParser();
	const suites: string[] = [];
	const found: Testcase[] = [];
	let test: { suite: string; name: string; failed: boolean; flaky: boolean; skipped: boolean } | null = null;
	const stack: string[] = [];
	const fail = (why: string): never => {
		throw new Error(why);
	};
	parser.on("doctype", () => fail("it declares a DTD"));
	parser.on("opentag", (tag) => {
		const parent = stack.at(-1);
		if (parent === undefined && tag.name !== "testsuites" && tag.name !== "testsuite")
			fail(`its root is ${tag.name}, not testsuites or testsuite`);
		stack.push(tag.name);
		const attr = (key: string) => {
			const value = tag.attributes[key];
			return typeof value === "string" ? value : "";
		};
		if (tag.name === "testsuite") suites.push(attr("name"));
		else if (tag.name === "testcase") {
			if (test !== null || suites.length === 0) fail("a testcase is outside a testsuite");
			if (attr("name") === "") fail("a testcase has no name");
			test = {
				suite: attr("classname") || (suites.at(-1) ?? ""),
				name: attr("name"),
				failed: false,
				flaky: false,
				skipped: false,
			};
		} else if (test !== null && parent === "testcase") {
			// Only the testcase's own children say how it ended, not, say, a `<failure>` inside its `<system-out>`.
			if (FAILED.has(tag.name)) test.failed = true;
			else if (FLAKY.has(tag.name)) test.flaky = true;
			else if (tag.name === "skipped") test.skipped = true;
		}
	});
	parser.on("closetag", (tag) => {
		stack.pop();
		if (tag.name === "testsuite") suites.pop();
		if (tag.name !== "testcase" || test === null) return;
		const { suite, name, failed, flaky, skipped } = test;
		test = null;
		found.push({ suite, name, status: failed ? "failed" : flaky ? "flaky" : skipped ? "skipped" : "passed" });
	});
	// A handler's refusal and saxes' own, for XML that is not well formed, both throw out of here.
	parser.write(text).close();
	return found;
}

/** Text escaped for an XML attribute value or character data. */
const escapeXml = (text: string): string =>
	text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/**
 * A JUnit report's outermost testsuites grouped by `key` of each one's name, each group written as a `<testsuites>`
 * document of its own, such as one per crate of a run of several. Comments, processing instructions, and anything
 * outside a testsuite drop out. Throws why on XML that is not well formed or a DTD.
 */
export function splitJunit<K = string>(text: string, key: (suite: string) => K): Map<K, string> {
	const parser = new SaxesParser();
	const groups = new Map<K, string[]>();
	let out: string[] | null = null;
	let depth = 0;
	/** The depth of the open outermost testsuite, or -1 outside one. */
	let suiteDepth = -1;
	parser.on("doctype", () => {
		throw new Error("it declares a DTD");
	});
	parser.on("opentag", (tag) => {
		depth++;
		if (suiteDepth < 0 && tag.name === "testsuite") {
			suiteDepth = depth;
			const name = typeof tag.attributes.name === "string" ? tag.attributes.name : "";
			const group = key(name);
			if (!groups.has(group)) groups.set(group, []);
			out = groups.get(group)!;
		}
		if (out === null) return;
		const attributes = Object.entries(tag.attributes)
			.map(([name, value]) => ` ${name}="${escapeXml(String(value))}"`)
			.join("");
		out.push(`<${tag.name}${attributes}>`);
	});
	parser.on("text", (value) => out?.push(escapeXml(value)));
	parser.on("cdata", (value) => out?.push(escapeXml(value)));
	parser.on("closetag", (tag) => {
		out?.push(`</${tag.name}>`);
		if (depth === suiteDepth) {
			suiteDepth = -1;
			out = null;
		}
		depth--;
	});
	parser.write(text).close();
	return new Map(
		[...groups].map(([group, parts]) => [
			group,
			`<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>${parts.join("")}</testsuites>\n`,
		]),
	);
}
