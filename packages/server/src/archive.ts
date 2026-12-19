// The `kixel-metrics` artifacts the legacy Worker kept in R2, read as `/ingest/ci` takes a run's results: each zip's
// `metrics.json` (Bencher Metric Format samples) and `junit.xml` reports, at the root or under `<task>/` or
// `<task>/<unit>/`, as `quest test --report` writes them. Only the backfill reads these; a CI job posts its results
// itself.

import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";

import {
	type CiBenchmark,
	type CiTest,
	type MetricsPoint,
	type ReportDir,
	readJunit,
	readMetrics,
	reportDirs,
} from "@kixel-ai/quest-core/core";

/** An artifact the Worker could not read as metrics, so it stored none of its attempt's results. */
export class Unreadable extends Error {}

/** The most bytes one run attempt's report files may inflate to together, as the Worker allowed. */
export const FILES = 8 << 20;

/** A zip archive's files, listed in path order from its central directory without inflating any. */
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
		// In path order, as `quest ci post` reads a report directory, so which of two reports giving one measure wins
		// never depends on the order the ZIP was written in.
		names: [...files.keys()].sort(),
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
export type Report = ReportDir;

/**
 * The reports among an archive's paths, by directory: `<task>/` and `<task>/<unit>/` name theirs, and one at the root
 * takes `root` as its task. Decodes scoped units from one directory segment and refuses malformed report paths.
 */
export function reports(names: string[], root: string): Report[] {
	try {
		return reportDirs(names, root);
	} catch (error) {
		throw new Unreadable((error as Error).message);
	}
}

/** The bytes the Worker charged a stored point beyond its names, and a test-result row beyond its artifact's name. */
const POINT = 80;
const ROW = 64;

/** The most bytes of points and test results the Worker stored for one run attempt. */
export const STORED = 12 * (4 << 20);

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).length;

/**
 * At least the bytes the Worker charged to store a report's tests under `key` (the legacy artifact collector's `stored`):
 * a row for each report that did not pass, before merging repeats, with its name, and the merged passes' hashes,
 * 65,536 to a row.
 */
export function storedTests(results: CiTest[], failures: string[], key: string): number {
	const row = bytes(key) + ROW;
	const passed = results.filter((t) => t.status === "passed").length;
	const names = failures.reduce((n, id) => n + bytes(id), 0);
	return failures.length * row + names + Math.max(1, Math.ceil(passed / 65_536)) * row + passed * 16;
}

/**
 * The benchmark points of a `metrics.json` measured at `head`, by the Worker's rules, so a file it refused is refused
 * here too, and the bytes it charged to store every point. A sample of another commit, such as a paired comparison's
 * base, describes that commit, not the run, and is left out.
 */
export function benchmarks(text: string, head: string): { points: CiBenchmark[]; stored: number } {
	let read: MetricsPoint[];
	try {
		read = readMetrics(text, head);
	} catch (error) {
		throw new Unreadable(`malformed metrics.json: ${(error as Error).message}`);
	}
	const stored = read.reduce((n, p) => n + bytes(p.benchmark) + bytes(p.measure) + bytes(p.unit) + POINT, 0);
	return { points: read.filter((p) => p.commit === head).map(({ commit: _, ...point }) => point), stored };
}

/** The longest test id the Worker kept, and how much of a longer one it kept before `#` and a hash of the whole. */
const ID_LIMIT = 1024;
const ID_HEAD = ID_LIMIT - 17;

/**
 * A test's id as the Worker kept it (the legacy artifact collector's `reports` and `bounded`): `class::name`, its control
 * characters spaces, a longer one cut and ended with `#` and 16 hex digits of its SHA-256.
 */
export function workerId(classname: string, test: string): string {
	const id = (classname === "" ? test : `${classname}::${test}`).replace(/[\p{Cc}\u2028\u2029]+/gu, " ");
	const chars = [...id];
	if (chars.length <= ID_LIMIT) return id;
	const digest = createHash("sha256").update(id).digest("hex").slice(0, 16);
	return `${chars.slice(0, ID_HEAD).join("")}#${digest}`;
}

/**
 * Each test of a JUnit report, a test reported twice merged to its worst status, and the id of each report that failed
 * or flaked before merging, which the Worker charged one by one. Fails on XML that is not well formed, a DTD, or a test
 * with no name.
 */
export function tests(text: string, task: string, crate: string): { tests: CiTest[]; failures: string[] } {
	try {
		const read = readJunit(text, task, crate);
		return { tests: read.tests, failures: read.failures.map((f) => workerId(f.classname, f.name)) };
	} catch (error) {
		throw new Unreadable(`malformed junit.xml: ${(error as Error).message}`);
	}
}
