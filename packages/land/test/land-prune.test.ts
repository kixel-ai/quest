// The land daemons delete their finished logs after the retention window, never one a record still reads.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";
import { privateRepository } from "../src/land-daemon";
import { LOG_RETENTION, pruneLogs, pruneRecords, reapTransient } from "../src/land-prune";

test("prunes expired logs of the daemon and keeps every cited or unrelated file", () => {
	const state = mkdtempSync(join(tmpdir(), "land-prune-"));
	try {
		const now = Date.now();
		const old = (now - LOG_RETENTION - 60_000) / 1000;
		const write = (name: string, body = "") => {
			writeFileSync(join(state, name), body);
			utimesSync(join(state, name), old, old);
		};
		const json = (name: string, value: unknown) => write(name, JSON.stringify(value));
		// Expired and unreferenced: a finished watcher's logs.
		const gone = ["removal-7-20261101T000000Z.log"];
		for (const name of gone) write(name);
		json("recovery-7.json", { failure: "x", taken: 1, log: join(state, "removal-7-20261101T000000Z.log") });
		// A removal awaiting recovery keeps its log across a restart.
		write("removal-8-20261101T000000Z.log");
		json("recovery-8.json", {
			failure: "x",
			log: join(state, "removal-8-20261101T000000Z.log"),
		});
		// Recent, unrelated, or not a regular file.
		writeFileSync(join(state, "removal-10-20261101T000000Z.log"), "");
		write("notes.log");
		write("removal-7-x.log.bak");
		mkdirSync(join(state, "fix-XyZ789"));
		mkdirSync(join(state, "codex-repro-1"));
		write(join("codex-repro-1", "failure.log"));
		mkdirSync(join(state, "conflict-10-0123456789ab.log"));

		expect(
			pruneLogs(state, now, (message) => {
				throw new Error(message);
			}).sort(),
		).toEqual([...gone].sort());
		const left = readdirSync(state);
		for (const name of gone) expect(left).not.toContain(name);
		for (const name of [
			"removal-8-20261101T000000Z.log",
			"removal-10-20261101T000000Z.log",
			"notes.log",
			"removal-7-x.log.bak",
			"fix-XyZ789",
			"codex-repro-1",
			"conflict-10-0123456789ab.log",
		])
			expect(left).toContain(name);
		expect(readdirSync(join(state, "codex-repro-1"))).toEqual(["failure.log"]);
	} finally {
		rmSync(state, { recursive: true, force: true });
	}
});

test("an unreadable record warns and deletes nothing", () => {
	const state = mkdtempSync(join(tmpdir(), "land-prune-"));
	try {
		writeFileSync(join(state, "removal-7-20261101T000000Z.log"), "");
		utimesSync(join(state, "removal-7-20261101T000000Z.log"), 0, 0);
		writeFileSync(join(state, "recovery-8.json"), "{");
		const warnings: string[] = [];
		expect(pruneLogs(state, Date.now(), (message) => warnings.push(message))).toEqual([]);
		expect(warnings).toHaveLength(1);
		expect(readdirSync(state)).toContain("removal-7-20261101T000000Z.log");
	} finally {
		rmSync(state, { recursive: true, force: true });
	}
});

test("prunes a closed PR's aged records, and never an open one's or an unfinished recovery", async () => {
	const state = tempDir();
	const now = Date.now();
	const old = (now - LOG_RETENTION - 60_000) / 1000;
	const sha = "a".repeat(40);
	const write = (name: string, value: unknown = {}, at = old) => {
		writeFileSync(join(state, name), JSON.stringify(value));
		utimesSync(join(state, name), at, at);
	};
	const closed = [`carry-7-${sha}.json`, `generated-7-${sha}.json`, "retry-7.json", "recovery-7.json"];
	for (const name of closed) write(name);
	const kept = [`carry-8-${sha}.json`, "recovery-9.json", "recovery-10.json", "retry-11.json", "queue.json"];
	write(kept[0]!);
	write(kept[1]!, { failure: {} });
	write(kept[2]!, { failure: {}, taken: "handback", announcement: { text: "x" } });
	write(kept[3]!, {}, now / 1000);
	write(kept[4]!);
	const asked: number[] = [];
	const prune = (at: number) =>
		pruneRecords(
			state,
			at,
			async (number) => {
				asked.push(number);
				return number === 8;
			},
			(message) => {
				throw new Error(message);
			},
		);
	expect((await prune(now)).sort()).toEqual([...closed].sort());
	expect(readdirSync(state).sort()).toEqual([...kept].sort());
	// The open one is asked about again only after another retention.
	expect(await prune(now + 60_000)).toEqual([]);
	expect(asked.sort()).toEqual([7, 8]);
	expect(await prune(now + LOG_RETENTION + 60_000)).toEqual(["retry-11.json"]);
});

test("a failed read of a PR's state warns and keeps its records", async () => {
	const state = tempDir();
	writeFileSync(join(state, "retry-7.json"), "{}");
	utimesSync(join(state, "retry-7.json"), 0, 0);
	const warnings: string[] = [];
	const down = () => Promise.reject(new Error("GitHub is down"));
	expect(await pruneRecords(state, Date.now(), down, (line) => warnings.push(line))).toEqual([]);
	expect(warnings).toEqual(["quest land: pruning records failed: GitHub is down"]);
	expect(readdirSync(state)).toEqual(["retry-7.json"]);
});

test("a start reaps what a crash left in its own state, and nothing a live process or another daemon holds", () => {
	const state = tempDir();
	const sibling = tempDir();
	const root = privateRepository(state);
	// A process that has exited, so its ID names none.
	const dead = spawnSync("true").pid;
	for (const dir of [state, sibling])
		for (const name of ["generate-a1", "quest-regenerate-b2"]) {
			mkdirSync(join(dir, name));
			writeFileSync(join(dir, name, "file"), "");
		}
	const draft = `queue.json.${randomUUID()}.new`;
	for (const name of [draft, "queue.json", "removal-1.log"]) writeFileSync(join(state, name), "{}");
	const index = (pid: number) => join(root, `quest-land-file-${pid}.index`);
	for (const pid of [dead, process.pid, process.ppid]) writeFileSync(index(pid), "");
	reapTransient(state);
	expect(readdirSync(state).sort()).toEqual(["queue.json", "removal-1.log", "repository.git"]);
	expect([dead, process.pid, process.ppid].map((pid) => existsSync(index(pid)))).toEqual([false, false, true]);
	expect(readdirSync(sibling).sort()).toEqual(["generate-a1", "quest-regenerate-b2"]);
});
