// Measure the transcripts table in a throwaway ClickHouse (the dev shell's, as the tests start it), so its storage and
// read costs can be rechecked as volume grows. Nothing leaves this host, and the server and its data are deleted on
// exit.
//
//   bun packages/server/scripts/transcripts-bench.ts [--days N] [transcript.jsonl ... | -]
//
// - Given transcript files, it stores them as the endpoint would and prints the compressed bytes per uploaded GB.
// - It then adds N days (default 3) of synthetic sessions at the measured volume of one busy host (784 MB a day across
//   Claude Code and Codex, lines 4.6 KB on average and up to about 1 MiB), plus one 10 MB session with 20 sub-agents,
//   and times, as the read-only user, a page of that session, the whole session, a search bounded by repository and
//   its latest sessions, and an unbounded search.

import { readFileSync } from "node:fs";
import { basename } from "node:path";

import { parseTranscript } from "@kixel-ai/quest-core/core";

import { startClickHouse } from "../test/clickhouse";
import { type Connection, exec, insert, rows, send } from "../src/shared/clickhouse";
import { DATABASE, READONLY_USER, migrate } from "../src/migrate";
import * as mapped from "../src/rows";

const args = process.argv.slice(2);
const daysAt = args.indexOf("--days");
const days = daysAt < 0 ? 3 : Number(args.splice(daysAt, 2)[1]);
if (!(days > 0)) throw new Error("--days takes a positive number of days");
// `-` reads the file list from stdin, one path a line, past the argument limit.
const files = args.flatMap((arg) =>
	arg === "-"
		? readFileSync(0, "utf8")
				.split("\n")
				.filter((line) => line !== "")
		: [arg],
);

const MB = 1_000_000;
/** One busy host's appended transcript bytes a day, measured 2026-12-10 over the files its harnesses began in a week. */
const DAILY = 784 * MB;
const LINE = 4_600;
const CHUNK = 8 * 1024 * 1024;
const REPOSITORY = 42;
const sender = { person: "bench", githubId: 1, host: "bench" };

const clickhouse = await startClickHouse();
try {
	await migrate(clickhouse.admin, "reader");
	const db: Connection = { ...clickhouse.admin, database: DATABASE };
	const reader: Connection = { ...clickhouse.admin, user: READONLY_USER, password: "reader", database: DATABASE };

	if (files.length > 0) {
		let uploaded = 0;
		for (const [i, path] of files.entries()) {
			const text = readFileSync(path, "utf8");
			const whole = text.slice(0, text.lastIndexOf("\n") + 1);
			// Whole lines in chunks under the endpoint's limit, as a sender posts them.
			for (let start = 0; start < whole.length;) {
				let end = whole.lastIndexOf("\n", start + CHUNK) + 1;
				if (end <= start) end = whole.indexOf("\n", start) + 1;
				const body = whole.slice(start, end);
				const upload = parseTranscript({
					repositoryId: REPOSITORY,
					repository: "bench/real",
					harness: path.includes("/.codex/") ? "codex" : "claude",
					session: `real-${i}`,
					file: basename(path),
					offset: Buffer.byteLength(whole.slice(0, start)),
					text: body,
				});
				await insert(db, "transcripts", mapped.transcripts(upload, sender).transcripts!);
				uploaded += Buffer.byteLength(body);
				start = end;
			}
		}
		await exec(db, "OPTIMIZE TABLE transcripts FINAL");
		const [size] = await rows<{ compressed: number; line: number }>(
			db,
			`SELECT sum(data_compressed_bytes) AS compressed, sumIf(data_compressed_bytes, name = 'line') AS line
			FROM system.columns WHERE database = currentDatabase() AND table = 'transcripts'`,
		);
		console.log(
			`real: ${files.length} files, ${(uploaded / MB).toFixed(1)} MB uploaded, ${(size!.compressed / MB).toFixed(1)} MB stored ` +
				`(${(size!.line / MB).toFixed(1)} MB of it lines): ${((size!.compressed / uploaded) * 1000).toFixed(0)} MB per uploaded GB`,
		);
		await exec(db, "TRUNCATE TABLE transcripts");
	}

	// Synthetic sessions: a ~400 KB file each, the median the host's harnesses wrote, lines of random printable text,
	// which compresses far less than real transcripts, so reads decompress more than they would.
	const sessions = Math.round((days * DAILY) / (400 * 1000));
	const lines = Math.round((days * DAILY) / LINE);
	const started = performance.now();
	await exec(
		db,
		`INSERT INTO transcripts (repository_id, harness, session, file, byte_offset, line, repository, host)
		SELECT ${REPOSITORY} + number % ${sessions} % 4, if(number % 3 = 0, 'codex', 'claude'), toString(number % ${sessions}),
			concat(toString(number % ${sessions}), '.jsonl'), intDiv(number, ${sessions}) * ${LINE},
			concat('{"type":"assistant","text":"', randomPrintableASCII(if(number % 1000 = 0, 200000, ${LINE - 40})), '"}'),
			'bench/synthetic', 'bench'
		FROM numbers(${lines})`,
	);
	// The large session: a 10 MB file of 2,000 lines, a 1 MiB one among them, and 20 sub-agents of 400 KB each.
	await exec(
		db,
		`INSERT INTO transcripts (repository_id, harness, session, file, byte_offset, line, repository, host)
		SELECT ${REPOSITORY}, 'claude', 'large', if(number < 2000, 'large.jsonl', concat('agent-', toString(intDiv(number - 2000, 87)), '.jsonl')),
			if(number < 2000, number, (number - 2000) % 87) * 5000,
			randomPrintableASCII(if(number = 1000, 1048576, if(number < 2000, 4500, 4600))), 'bench/synthetic', 'bench'
		FROM numbers(${2000 + 20 * 87})`,
	);
	const [stored] = await rows<{ rows: number; raw: number; compressed: number }>(
		db,
		`SELECT sum(rows) AS rows, sum(data_uncompressed_bytes) AS raw, sum(data_compressed_bytes) AS compressed
		FROM system.parts WHERE database = currentDatabase() AND table = 'transcripts' AND active`,
	);
	console.log(
		`synthetic: ${days} days, ${stored!.rows} rows, ${(stored!.raw / MB).toFixed(0)} MB raw, ` +
			`${(stored!.compressed / MB).toFixed(0)} MB stored, inserted in ${((performance.now() - started) / 1000).toFixed(1)} s`,
	);

	const queries: [string, string][] = [
		[
			"a 500-line page of the large session",
			`SELECT file, byte_offset, line FROM transcripts WHERE repository_id = ${REPOSITORY} AND harness = 'claude'
			AND session = 'large' AND (file, byte_offset) > ('agent-9.jsonl', 0) ORDER BY file, byte_offset LIMIT 500`,
		],
		[
			"the whole large session",
			`SELECT file, byte_offset, line FROM transcripts WHERE repository_id = ${REPOSITORY} AND harness = 'claude'
			AND session = 'large' ORDER BY file, byte_offset`,
		],
		[
			"a search over one repository's 50 latest sessions",
			`SELECT session, file, byte_offset FROM transcripts WHERE repository_id = ${REPOSITORY}
			AND session IN (SELECT toString(number) FROM numbers(${sessions - 200}, 200) WHERE number % 4 = 0)
			AND position(line, 'xyz') > 0 LIMIT 100`,
		],
		["an unbounded search", "SELECT count() FROM transcripts WHERE position(line, 'xyz') > 0"],
	];
	for (const [name, sql] of queries) {
		// Five runs, the first reading a cold cache, as the median and range of each.
		const runs: ({ ms: number } & Record<string, string | number>)[] = [];
		for (let i = 0; i < 5; i++) {
			const began = performance.now();
			const response = await send(reader, sql, { wait_end_of_query: "1", default_format: "Null" });
			const body = await response.text();
			if (!response.ok) throw new Error(`${name}: ${body}`);
			// The summary header totals what the query read, and its memory peak.
			const summary = JSON.parse(response.headers.get("X-ClickHouse-Summary") ?? "{}") as Record<string, string>;
			runs.push({ ms: performance.now() - began, ...summary });
		}
		const ms = runs.map((run) => run.ms).sort((a, b) => a - b);
		const last = runs.at(-1)!;
		console.log(
			`${name}: median ${ms[2]!.toFixed(0)} ms (${ms[0]!.toFixed(0)}-${ms[4]!.toFixed(0)}), read ${last.read_rows} rows, ` +
				`${(Number(last.read_bytes) / MB).toFixed(1)} MB, ${(Number(last.memory_usage) / MB).toFixed(0)} MB of memory`,
		);
	}
} finally {
	await clickhouse.stop();
}
