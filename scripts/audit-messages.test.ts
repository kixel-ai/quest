import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { configure, initRepository, tempDir } from "../packages/cli/test/fixture";
import { messages, missingAnswers, readT3Messages } from "./audit-messages";

const query = { since: "2026-01-01", repository: null };
const timestamp = "2026-01-02T00:00:00.000Z";

test("T3 workflow and agent messages are skipped alongside a typed message", () => {
	const path = join(tempDir(), "statev2.sqlite");
	const db = new DatabaseSync(path);
	try {
		db.exec(`
			CREATE TABLE orchestration_v2_projection_messages (message_id, created_at, payload_json, run_id, thread_id, role);
			CREATE TABLE orchestration_v2_projection_runs (run_id, provider_thread_id);
			CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id, payload_json);
			CREATE TABLE orchestration_v2_projection_threads (thread_id, project_id);
			CREATE TABLE projection_projects (project_id, workspace_root);
			INSERT INTO orchestration_v2_projection_threads VALUES ('thread', 'project');
			INSERT INTO projection_projects VALUES ('project', 'root');
		`);
		const insert = db.prepare(
			"INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, NULL, 'thread', 'user')",
		);
		for (const createdBy of ["system", "agent", "user"]) {
			insert.run(createdBy, timestamp, JSON.stringify({ createdBy, creationSource: "web", text: createdBy }));
		}
	} finally {
		db.close();
	}
	expect(readT3Messages(path, 0, { name: (dir) => dir }).map((m) => m.text)).toEqual(["user"]);
});

function log(home: string, session: string, ...records: unknown[]) {
	const dir = join(home, ".claude", "projects", "project");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${session}.jsonl`), `${records.map((row) => JSON.stringify(row)).join("\n")}\n`);
}

test("a T3 cache without state warns and leaves native messages available", () => {
	const home = tempDir();
	mkdirSync(join(home, ".t3"));
	log(home, "native", { type: "user", timestamp, cwd: home, origin: { kind: "human" }, message: { content: "hello" } });
	const warnings: string[] = [];
	const entries = messages(query, { env: {}, home, warn: (line) => warnings.push(line) });
	expect(entries).toMatchObject([{ kind: "message", text: "hello" }]);
	expect(warnings).toEqual([expect.stringContaining(join(home, ".t3", "userdata", "statev2.sqlite"))]);
});

function reply(cwd: string, id: string | null, ...questions: string[]) {
	return {
		type: "user",
		timestamp,
		cwd,
		message: { content: id === null ? [] : [{ type: "tool_result", tool_use_id: id }] },
		toolUseResult: {
			questions: questions.map((question) => ({ question, options: [] })),
			answers: Object.fromEntries(questions.map((question) => [question, "yes"])),
		},
	};
}

test("resumed Claude dialogs keep the resolved repository even across timestamps and sessions", () => {
	const home = tempDir();
	const repo = initRepository();
	configure(repo, { "remote.origin.url": "https://github.com/acme/project.git" });
	const gone = join(home, "removed");
	log(home, "a", reply(gone, "one", "First?", "Second?"), reply(repo, "two", "First?"));
	log(
		home,
		"b",
		{ ...reply(repo, "one", "First?", "Second?"), timestamp: "2026-01-03T00:00:00Z" },
		reply(gone, "two", "First?"),
	);
	const entries = messages(query, { env: {}, home });
	expect(entries.map((e) => [e.repository, e.session, e.kind === "answer" && e.question])).toEqual([
		["acme/project", "a", "First?"],
		["acme/project", "b", "First?"],
		["acme/project", "b", "Second?"],
	]);
	expect(messages({ ...query, repository: gone }, { env: {}, home })).toEqual([]);
	// T3's projection for the discarded session must not bring back the duplicate.
	const projected = entries.flatMap((e) =>
		e.kind === "answer" && e.dialogId === "one" ? [{ ...e, session: "a" }] : [],
	);
	expect(missingAnswers(entries, projected)).toEqual([]);
});

test("same-time Claude answers distinguish dialog IDs and use question text only without an ID", () => {
	const home = tempDir();
	log(home, "a", reply(home, "one", "Same?"), reply(home, null, "Same?"));
	log(home, "b", reply(home, "two", "Same?"), reply(home, null, "Same?"), reply(home, null, "Other?"));
	const entries = messages(query, { env: {}, home });
	expect(entries.flatMap((e) => (e.kind === "answer" ? [e.dialogId ?? e.question] : [])).sort()).toEqual([
		"Other?",
		"Same?",
		"one",
		"two",
	]);
});
