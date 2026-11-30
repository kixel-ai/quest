import { SaxesParser } from "saxes";
import { Unreadable } from "./metrics";

// Per-test results, read from the `junit.xml` a `kixel-metrics` artifact may hold beside its `metrics.json`. JUnit has
// no one standard, so only what every dialect agrees on is read: each `testcase`, its name and class, and whether a
// `failure` or `error` says it failed, a `skipped` that it did not run, or a Surefire-style `flakyFailure` or
// `flakyError`, as cargo-nextest and Maven write for a retry that passed, that it failed and then passed. A file is read
// a batch of tests at a time, so what a reader holds is a batch and at most 36 bytes a test, never every name.

/** Whether a test failed, passed, or both, as a retry that passed is, in one set of results. */
export interface Outcome {
	failed: boolean;
	passed: boolean;
}

/** One report of a test: its name, the hash it is kept by, and what it says. */
export interface Report {
	id: string;
	hash: bigint;
	report: number;
}

/** What a report says, as bits, so the reports of one name combine into one byte. */
const FAILED_REPORT = 1;
const PASSED_REPORT = 2;
const FLAKY_REPORT = 4;

/** The longest test name taken, in characters, as for a benchmark. */
const NAME_LIMIT = 1024;

/** How many characters of a file the parser takes before its reports are hashed, which bounds a batch. */
const CHUNK = 1 << 16;

/** The most hashes one passes row holds, a megabyte of them, so a report of any size stays under D1's bound on a value. */
export const PART = 65_536;

/** The hex digits of one hash in a passes row. */
const HASH = 16;

/** Control characters and line breaks, which a test's name holds as spaces, so it stays one line, as a finding needs. */
const CONTROL = /[\p{Cc}\u2028\u2029]+/gu;

/** How many characters of a long name `bounded` keeps before its `#` and hash. */
const HEAD = NAME_LIMIT - HASH - 1;

/** The bytes a stored test-result row binds beyond its names and hashes, as `flakes.keep` counts them. */
export const ROW = 64;

const encoder = new TextEncoder();

/** The first 64 bits of the SHA-256 of `text`, which a test is kept and compared by. */
export async function hash(text: string): Promise<bigint> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return new DataView(digest).getBigUint64(0);
}

/** `h` as 16 hex digits, as a passes row keeps it, so the rows sort as the hashes do. */
export const hex = (h: bigint) => h.toString(16).padStart(16, "0");

/**
 * `id` within `NAME_LIMIT`: a longer one is cut and ends in a hash of the whole, so two long parametrized names that
 * share a prefix stay two tests.
 */
async function bounded(id: string): Promise<string> {
	if (id.length <= NAME_LIMIT) return id;
	const chars = [...id];
	if (chars.length <= NAME_LIMIT) return id;
	const tail = hex(await hash(id));
	return `${chars.slice(0, HEAD).join("")}#${tail}`;
}

/**
 * A suite whose name is past `NAME_LIMIT`, as each test naming no class stands in it: the head `bounded` would keep of
 * any such test's name and SHA-256 resumed past `name::`, so a test costs its own name, not the suite's again.
 */
interface Long {
	head: string;
	sha: Sha256;
}

/**
 * A suite's name, as `reports` keeps it on the stack: normalized as a test's name is, and resumable when it is long, so a
 * test naming no class gets the very name `bounded` gives `suite::name`.
 */
function suite(raw: string): string | Long {
	const name = raw.replace(CONTROL, " ");
	if (name.length <= NAME_LIMIT) return name;
	const chars = [...name];
	if (chars.length <= NAME_LIMIT) return name;
	const sha = new Sha256();
	sha.update(encoder.encode(`${name}::`));
	return { head: chars.slice(0, HEAD).join(""), sha };
}

/** The SHA-256 round constants. */
const K = Uint32Array.from(
	"428a2f98 71374491 b5c0fbcf e9b5dba5 3956c25b 59f111f1 923f82a4 ab1c5ed5 d807aa98 12835b01 243185be 550c7dc3 72be5d74 80deb1fe 9bdc06a7 c19bf174 e49b69c1 efbe4786 0fc19dc6 240ca1cc 2de92c6f 4a7484aa 5cb0a9dc 76f988da 983e5152 a831c66d b00327c8 bf597fc7 c6e00bf3 d5a79147 06ca6351 14292967 27b70a85 2e1b2138 4d2c6dfc 53380d13 650a7354 766a0abb 81c2c92e 92722c85 a2bfe8a1 a81a664b c24b8b70 c76c51a3 d192e819 d6990624 f40e3585 106aa070 19a4c116 1e376c08 2748774c 34b0bcb5 391c0cb3 4ed8aa4a 5b9cca4f 682e6ff3 748f82ee 78a5636f 84c87814 8cc70208 90befffa a4506ceb bef9a3f7 c67178f2"
		.split(" ")
		.map((w) => Number.parseInt(w, 16)),
);

const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

/**
 * SHA-256 that can be copied midway, which WebCrypto's cannot, so the hash of a long suite's name is taken once and each
 * of its tests resumes it. `hash` checks against it in `test/junit.test.ts`.
 */
class Sha256 {
	#h = Uint32Array.of(0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19);
	#block = new Uint8Array(64);
	#used = 0;
	#bytes = 0;

	/** This hash so far, to go on from apart. */
	copy(): Sha256 {
		const out = new Sha256();
		out.#h.set(this.#h);
		out.#block.set(this.#block);
		out.#used = this.#used;
		out.#bytes = this.#bytes;
		return out;
	}

	/** Adds `data`. */
	update(data: Uint8Array): void {
		this.#bytes += data.length;
		for (let i = 0; i < data.length; ) {
			const take = Math.min(64 - this.#used, data.length - i);
			this.#block.set(data.subarray(i, i + take), this.#used);
			this.#used += take;
			i += take;
			if (this.#used === 64) {
				this.#compress();
				this.#used = 0;
			}
		}
	}

	/** The first 64 bits of the digest, as `hash` gives them; this hash is spent. */
	first(): bigint {
		const bits = this.#bytes * 8;
		this.#block[this.#used++] = 0x80;
		if (this.#used > 56) {
			this.#block.fill(0, this.#used);
			this.#compress();
			this.#used = 0;
		}
		this.#block.fill(0, this.#used);
		const view = new DataView(this.#block.buffer);
		view.setUint32(56, Math.floor(bits / 2 ** 32));
		view.setUint32(60, bits >>> 0);
		this.#compress();
		return (BigInt(this.#h[0] as number) << 32n) | BigInt(this.#h[1] as number);
	}

	#compress(): void {
		const w = new Uint32Array(64);
		const view = new DataView(this.#block.buffer);
		for (let i = 0; i < 16; i++) w[i] = view.getUint32(i * 4);
		for (let i = 16; i < 64; i++) {
			const a = w[i - 15] as number;
			const b = w[i - 2] as number;
			const s0 = rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3);
			const s1 = rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10);
			w[i] = ((w[i - 16] as number) + s0 + (w[i - 7] as number) + s1) | 0;
		}
		let [a, b, c, d, e, f, g, h] = this.#h as unknown as number[];
		for (let i = 0; i < 64; i++) {
			const t1 =
				((h as number) +
					(rotr(e as number, 6) ^ rotr(e as number, 11) ^ rotr(e as number, 25)) +
					(((e as number) & (f as number)) ^ (~(e as number) & (g as number))) +
					(K[i] as number) +
					(w[i] as number)) |
				0;
			const t2 =
				((rotr(a as number, 2) ^ rotr(a as number, 13) ^ rotr(a as number, 22)) +
					(((a as number) & (b as number)) ^ ((a as number) & (c as number)) ^ ((b as number) & (c as number)))) |
				0;
			h = g;
			g = f;
			f = e;
			e = ((d as number) + t1) | 0;
			d = c;
			c = b;
			b = a;
			a = (t1 + t2) | 0;
		}
		const h0 = this.#h;
		[a, b, c, d, e, f, g, h].forEach((v, i) => {
			h0[i] = ((h0[i] as number) + (v as number)) | 0;
		});
	}
}

/** A child of `testcase` that says it failed. */
const FAILED = new Set(["failure", "error", "rerunFailure", "rerunError"]);
/** A child of `testcase` that says it failed before a retry passed. */
const FLAKY = new Set(["flakyFailure", "flakyError"]);

/**
 * Each report of a test in a JUnit file, a batch at a time: its name, by its class, or its suite's name where it names
 * none, and its name, joined as `class::name`, its control characters spaces and cut to `NAME_LIMIT` by `bounded`. A
 * skipped test is no report. Throws `Unreadable` on XML that is not well formed, a DTD, which could declare entities,
 * or a test with no name; a batch already yielded may precede it, so a caller judges nothing before the last.
 */
export async function* reports(text: string): AsyncGenerator<Report[]> {
	const fail = (why: string): never => {
		throw new Unreadable(`malformed junit.xml: ${why}`);
	};
	const parser = new SaxesParser();
	const stack: string[] = [];
	// Each open testsuite's name, which stands in for a testcase's class when it names none.
	const suites: (string | Long)[] = [];
	let pending: { id: string; report: number }[] = [];
	let test: { id: string; failed: boolean; flaky: boolean; skipped: boolean } | null = null;
	parser.on("doctype", () => fail("it declares a DTD"));
	parser.on("opentag", (tag) => {
		const parent = stack.at(-1);
		stack.push(tag.name);
		// Read once here, since every testcase naming no class repeats it: each of them taking it whole would cost its length.
		if (tag.name === "testsuite") suites.push(suite(tag.attributes.name ?? ""));
		if (parent === undefined) {
			if (tag.name !== "testsuites" && tag.name !== "testsuite")
				fail(`its root is ${tag.name}, not testsuites or testsuite`);
			return;
		}
		if (tag.name === "testcase") {
			if (test !== null || !stack.includes("testsuite")) fail("a testcase is outside a testsuite");
			const name = tag.attributes.name ?? "";
			if (name === "") fail("a testcase has no name");
			const classname = tag.attributes.classname || (suites.at(-1) ?? "");
			let id: string;
			if (typeof classname !== "string") {
				// What `bounded` makes of `suite::name`, with the suite's hash resumed rather than taken again.
				const sha = classname.sha.copy();
				sha.update(encoder.encode(name.replace(CONTROL, " ")));
				id = `${classname.head}#${hex(sha.first())}`;
			} else {
				// A name is one line, as a finding needs, and bounded, so a long parametrized one is cut rather than refused.
				id = (classname === "" ? name : `${classname}::${name}`).replace(CONTROL, " ");
			}
			test = { id, failed: false, flaky: false, skipped: false };
		} else if (test !== null && parent === "testcase") {
			if (FAILED.has(tag.name)) test.failed = true;
			else if (FLAKY.has(tag.name)) test.flaky = true;
			else if (tag.name === "skipped") test.skipped = true;
		}
	});
	parser.on("closetag", (tag) => {
		stack.pop();
		if (tag.name === "testsuite") suites.pop();
		if (tag.name !== "testcase" || test === null) return;
		const { id, failed, flaky, skipped } = test;
		test = null;
		// A skipped test ran nowhere, unless it failed before it was skipped.
		if (skipped && !failed && !flaky) return;
		pending.push({ id, report: failed ? FAILED_REPORT : flaky ? FLAKY_REPORT : PASSED_REPORT });
	});
	const feed = (write: () => void) => {
		try {
			write();
		} catch (err) {
			if (err instanceof Unreadable) throw err;
			fail(err instanceof Error ? err.message : String(err));
		}
	};
	for (let at = 0; at < text.length; ) {
		let end = Math.min(at + CHUNK, text.length);
		// A chunk never ends between the halves of a surrogate pair.
		if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end++;
		const chunk = text.slice(at, end);
		feed(() => parser.write(chunk));
		at = end;
		yield await batch(pending);
		pending = [];
	}
	feed(() => parser.close());
	if (pending.length > 0) yield await batch(pending);
}

/** `pending`'s reports with their names bounded and hashed. */
async function batch(pending: { id: string; report: number }[]): Promise<Report[]> {
	const out: Report[] = [];
	for (const { id, report } of pending) {
		const name = await bounded(id);
		out.push({ id: name, hash: await hash(name), report });
	}
	return out;
}

/**
 * What every report of each test in one file says, by hash: an open-addressed table of 9 bytes a slot, doubled before
 * it is half full, so at most 36 bytes a test past its first 144 bytes, which keep an artifact of thousands of tiny reports small, since a `Map` of a file's names took most of what
 * reading one held.
 */
export class Outcomes {
	#keys = new BigUint64Array(16);
	#reports = new Uint8Array(16);
	#size = 0;
	// The test whose hash is 0, the table's empty slot, kept apart.
	#zero = 0;
	// The reports that did not pass, and the UTF-8 bytes of their names, which `stored` charges.
	#failures = 0;
	#failing = 0;

	/** Adds the report `r`. */
	add(r: Report): void {
		const { hash, report } = r;
		if (report !== PASSED_REPORT) {
			this.#failures++;
			this.#failing += encoder.encode(r.id).length;
		}
		if (hash === 0n) {
			this.#zero |= report;
			return;
		}
		if (2 * (this.#size + 1) > this.#keys.length) this.#grow();
		const at = this.#slot(hash);
		if (this.#keys[at] === 0n) {
			this.#keys[at] = hash;
			this.#size++;
		}
		this.#reports[at] = (this.#reports[at] as number) | report;
	}

	/**
	 * The outcome of the test `hash` once its every report is added; null when it has none, or reports that disagree,
	 * which are tests that share a name, such as one class in two suites, not a retry: a runner that retries marks it,
	 * so they say nothing of any test.
	 */
	outcome(hash: bigint): Outcome | null {
		const reports = hash === 0n ? this.#zero : (this.#reports[this.#slot(hash)] as number);
		return outcome(reports);
	}

	/** The hashes of every test that passed, ascending. */
	passed(): BigUint64Array {
		const out: bigint[] = [];
		if (outcome(this.#zero)?.passed) out.push(0n);
		this.#keys.forEach((key, i) => {
			if (key !== 0n && outcome(this.#reports[i] as number)?.passed) out.push(key);
		});
		return BigUint64Array.from(out).sort();
	}

	/**
	 * At least the bytes of rows `flakes.keep` binds to store these results under `artifact`: each report that did not
	 * pass, by name, and the passes, `PART` hashes a row, so `metrics.STORED` bounds them as it does points.
	 */
	stored(artifact: string): number {
		const row = encoder.encode(artifact).length + ROW;
		let passed = outcome(this.#zero)?.passed ? 1 : 0;
		this.#keys.forEach((key, i) => {
			if (key !== 0n && outcome(this.#reports[i] as number)?.passed) passed++;
		});
		const parts = Math.max(1, Math.ceil(passed / PART));
		return this.#failures * row + this.#failing + parts * row + passed * HASH;
	}

	#slot(hash: bigint): number {
		const mask = this.#keys.length - 1;
		let at = Number(hash & BigInt(mask));
		while (this.#keys[at] !== 0n && this.#keys[at] !== hash) at = (at + 1) & mask;
		return at;
	}

	#grow(): void {
		const keys = this.#keys;
		const reports = this.#reports;
		this.#keys = new BigUint64Array(keys.length * 2);
		this.#reports = new Uint8Array(keys.length * 2);
		keys.forEach((key, i) => {
			if (key === 0n) return;
			const at = this.#slot(key);
			this.#keys[at] = key;
			this.#reports[at] = reports[i] as number;
		});
	}
}

/** The outcome reports combined as bits say, or null for none or reports that disagree. */
function outcome(reports: number): Outcome | null {
	if (reports === 0 || (reports & (reports - 1)) !== 0) return null;
	return { failed: reports !== PASSED_REPORT, passed: reports !== FAILED_REPORT };
}

/** Every test's outcome in a JUnit file, by hash, reading the whole file, so it throws `Unreadable` as `reports` does. */
export async function outcomes(text: string): Promise<Outcomes> {
	const table = new Outcomes();
	for await (const batch of reports(text)) for (const r of batch) table.add(r);
	return table;
}
