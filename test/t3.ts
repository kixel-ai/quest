import { DatabaseSync } from "node:sqlite";
/**
 * A T3 Code state holding the given user messages, each in a Claude Code run of a project at `root`, in a worktree at
 * `worktree` if given.
 */
export function t3State(
	path: string,
	root: string,
	rows: { id: string; at: string; payload: object }[],
	worktree?: string,
	driver = "claudeAgent",
	nativeId = "0d8d9084-40a0-48e2-921b-8ba0d67baa2f",
): void {
	const db = new DatabaseSync(path);
	db.exec(`
		CREATE TABLE orchestration_v2_projection_messages (message_id TEXT, thread_id TEXT, run_id TEXT, role TEXT, created_at TEXT, payload_json TEXT);
		CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, provider_thread_id TEXT);
		CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT, payload_json TEXT);
		CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, payload_json TEXT);
		CREATE TABLE orchestration_v2_projection_runtime_requests(runtime_request_id TEXT,thread_id TEXT,status TEXT,kind TEXT,created_at TEXT,resolved_at TEXT,payload_json TEXT);
		CREATE TABLE orchestration_v2_projection_turn_items(thread_id TEXT,run_id TEXT,type TEXT,payload_json TEXT);
		CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT);
		INSERT INTO orchestration_v2_projection_runs VALUES ('run', 'thread', 'pt');
	`);
	db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pt', ?)").run(
		JSON.stringify({ driver, nativeThreadRef: { driver, nativeId } }),
	);
	db.prepare("INSERT INTO projection_projects VALUES ('project', ?)").run(root);
	db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES ('thread', 'project', ?)").run(
		JSON.stringify(worktree === undefined ? {} : { worktreePath: worktree }),
	);
	const insert = db.prepare(
		"INSERT INTO orchestration_v2_projection_messages VALUES (?, 'thread', 'run', 'user', ?, ?)",
	);
	for (const row of rows) insert.run(row.id, row.at, JSON.stringify(row.payload));
	db.close();
}

/** One answered dialog with identical picks at distinct positions. */
export function dialog(path: string, call: string) {
	const db = new DatabaseSync(path);
	db.prepare(
		"INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, 'thread','resolved','user_input','2026-11-06T10:00:00.000Z','2026-11-06T10:01:00.000Z',?)",
	).run(
		call,
		JSON.stringify({ nativeRequestRef: { nativeId: "async:" + call }, answers: { a: "green", b: ["green"] } }),
	);
	db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES ('thread','run','user_input_request',?)").run(
		JSON.stringify({
			requestId: call,
			nativeItemRef: { nativeId: call },
			questions: ["a", "b"].map((id) => ({
				id,
				header: "Colour",
				question: "Private " + id,
				options: [
					{ label: id === "a" ? "Green (Recommended)" : "Green", value: "green" },
					{ label: id === "a" ? "Blue" : "Blue (Recommended)" },
				],
			})),
		}),
	);
	db.close();
}
