import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as fanout from "../src/fanout";
import * as store from "../src/store";

const NOW = Date.parse("2030-03-04T12:00:00Z");
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
let next = 4000;

/** A repository D1 knows, with the index rows a Worker from before the move left there. */
async function seeded(): Promise<number> {
	const id = ++next;
	await env.DB.batch([
		env.DB.prepare("INSERT INTO installations (id, account, updated_at) VALUES (?, 'moq-dev', 0)").bind(id),
		env.DB.prepare(
			"INSERT INTO repositories (id, installation_id, owner, name, default_branch) VALUES (?, ?, 'moq-dev', ?, 'main')",
		).bind(id, id, `r${id}`),
		env.DB.prepare(
			`INSERT INTO quests (repository_id, path, kind, state, requires, waits)
			VALUES (?, 'quest/m0/a.md', 'quest', 'ready', '[]', '[]')`,
		).bind(id),
		env.DB.prepare(
			`INSERT INTO prompts (repository_id, quest, message, options, dependents, ready, position, present)
			VALUES (?, 'quest/m0/a.md', 'ship it?', '[]', 0, 1, 0, 1)`,
		).bind(id),
		env.DB.prepare("INSERT INTO card_skips (repository_id, number, skipped_at) VALUES (?, 1, ?)").bind(
			id,
			NOW - MINUTE,
		),
		env.DB.prepare(
			"INSERT INTO taps (repository_id, number, action, head, github_id, at) VALUES (?, 1, 'merge', 'h1', 1, ?)",
		).bind(id, NOW - MINUTE),
		env.DB.prepare("INSERT OR IGNORE INTO people (github_id, login, admin, added_at) VALUES (1, 'alice', 0, 0)"),
		env.DB.prepare(
			"INSERT INTO prompt_defers (prompt, person, until) SELECT id, 1, ? FROM prompts WHERE repository_id = ?",
		).bind(NOW + DAY, id),
	]);
	return id;
}

/** Each of repository `id`'s rows of `query`, read in its object. */
async function rows(id: number, query: string): Promise<unknown[]> {
	return (await fanout.index(env, id).prepare(query).all()).results;
}

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});

afterEach(() => {
	vi.useRealTimers();
});

test("an object first opened copies its repository's index from D1, and only its own", async () => {
	const id = await seeded();
	const other = await seeded();
	expect(await rows(id, "SELECT repository_id, path, state FROM quests")).toEqual([
		{ repository_id: id, path: "quest/m0/a.md", state: "ready" },
	]);
	expect(await rows(id, "SELECT message, answer FROM prompts")).toEqual([{ message: "ship it?", answer: null }]);
	expect(await rows(id, "SELECT number FROM card_skips")).toEqual([{ number: 1 }]);
	expect(await rows(id, "SELECT number, action FROM taps")).toEqual([{ number: 1, action: "merge" }]);
	// A deferral comes with its prompt, which keeps its id, and only the repository's own.
	expect(
		await rows(id, "SELECT p.message, d.person, d.until FROM prompt_defers d JOIN prompts p ON p.id = d.prompt"),
	).toEqual([{ message: "ship it?", person: 1, until: NOW + DAY }]);
	// And goes with its prompt there, as D1's reference dropped it.
	await fanout.index(env, id).prepare("DELETE FROM prompts").run();
	expect(await rows(id, "SELECT prompt FROM prompt_defers")).toEqual([]);
	// A row D1 gains later, outside the deploy window's catch-up, is not the object's.
	await env.DB.prepare(
		`INSERT INTO quests (repository_id, path, kind, state, requires, waits)
		VALUES (?, 'quest/m0/b.md', 'quest', 'ready', '[]', '[]')`,
	)
		.bind(id)
		.run();
	expect(await rows(id, "SELECT path FROM quests")).toEqual([{ path: "quest/m0/a.md" }]);
	expect(await rows(other, "SELECT repository_id FROM quests")).toEqual([{ repository_id: other }]);
});

test("what a Worker from before the move writes to D1 in the deploy window reaches the object once it closes", async () => {
	const id = await seeded();
	// A quest's answer claimed just before the copy, on a decision pull request already open; and a prompt the
	// copy takes unanswered, which a tap that began earlier then claims.
	await env.DB.batch([
		env.DB.prepare(
			`INSERT INTO prompts (repository_id, quest, message, options, dependents, ready, position, present, answer,
				answered_by, answered_at)
			VALUES (?, 'quest/m0/a.md', 'pick a size', '[]', 0, 1, 1, 1, '"L"', 1, ?)`,
		).bind(id, NOW - 5 * MINUTE),
		env.DB.prepare(
			`INSERT INTO prompts (repository_id, quest, message, options, dependents, ready, position, present)
			VALUES (?, 'quest/m0/a.md', 'pick a color', '[]', 0, 1, 2, 1)`,
		).bind(id),
		env.DB.prepare(
			"INSERT INTO own_pulls (repository_id, number, head, kind, created_at) VALUES (?, 6, 'd6', 'decision', ?)",
		).bind(id, NOW - 20 * MINUTE),
	]);
	// The copy, as the object first opens.
	expect(await rows(id, "SELECT number FROM card_skips")).toEqual([{ number: 1 }]);
	// The old Worker, still finishing requests, skips, taps, and answers in D1.
	vi.setSystemTime(NOW + MINUTE);
	await env.DB.batch([
		env.DB.prepare("INSERT INTO card_skips (repository_id, number, skipped_at) VALUES (?, 2, ?)").bind(
			id,
			NOW + MINUTE,
		),
		env.DB.prepare(
			"INSERT INTO taps (repository_id, number, action, head, github_id, at) VALUES (?, 2, 'delete', 'h2', 1, ?)",
		).bind(id, NOW + MINUTE),
		// A quest's answer, on the decision pull request it opened.
		env.DB.prepare(
			"UPDATE prompts SET answer = '\"yes\"', answered_at = ?, decision = 7 WHERE repository_id = ? AND message = 'ship it?'",
		).bind(NOW + MINUTE, id),
		// The answer claimed before the copy, then tied to the decision pull request it joined, moving its head.
		env.DB.prepare("UPDATE prompts SET decision = 6 WHERE repository_id = ? AND message = 'pick a size'").bind(id),
		env.DB.prepare(
			`UPDATE prompts SET answer = '"blue"', answered_by = 1, answered_at = ?, decision = 7
			WHERE repository_id = ? AND message = 'pick a color'`,
		).bind(NOW - 5 * MINUTE, id),
		env.DB.prepare("UPDATE own_pulls SET head = 'd6b' WHERE repository_id = ? AND number = 6").bind(id),
		// Opened by a tap that began before the copy.
		env.DB.prepare(
			"INSERT INTO own_pulls (repository_id, number, head, kind, created_at) VALUES (?, 7, 'd7', 'decision', ?)",
		).bind(id, NOW - 5 * MINUTE),
	]);
	expect(await rows(id, "SELECT number FROM card_skips ORDER BY number")).toEqual([{ number: 1 }]);
	// Once the window has passed, the next statement first takes them, each once.
	vi.setSystemTime(NOW + 11 * MINUTE);
	expect(await rows(id, "SELECT number FROM card_skips ORDER BY number")).toEqual([{ number: 1 }, { number: 2 }]);
	expect(await rows(id, "SELECT number, action FROM taps ORDER BY number")).toEqual([
		{ number: 1, action: "merge" },
		{ number: 2, action: "delete" },
	]);
	expect(await rows(id, "SELECT message, answer, answered_at, decision FROM prompts ORDER BY id")).toEqual([
		{ message: "ship it?", answer: '"yes"', answered_at: NOW + MINUTE, decision: 7 },
		{ message: "pick a size", answer: '"L"', answered_at: NOW - 5 * MINUTE, decision: 6 },
		{ message: "pick a color", answer: '"blue"', answered_at: NOW - 5 * MINUTE, decision: 7 },
	]);
	expect(await rows(id, "SELECT number, head FROM own_pulls ORDER BY number")).toEqual([
		{ number: 6, head: "d6b" },
		{ number: 7, head: "d7" },
	]);
	// It catches up once: a later row in D1 is not the object's.
	await env.DB.prepare("INSERT INTO card_skips (repository_id, number, skipped_at) VALUES (?, 3, ?)")
		.bind(id, NOW + 11 * MINUTE)
		.run();
	expect(await rows(id, "SELECT number FROM card_skips ORDER BY number")).toEqual([{ number: 1 }, { number: 2 }]);
});

test("the catch-up ties a late decision only to the prompt the copy took, while the object holds it as copied", async () => {
	const id = await seeded();
	// Answered before the copy, one untied, half a minute before so within the catch-up's look back, and one already on
	// decision pull 5.
	await env.DB.batch([
		env.DB.prepare(
			`INSERT INTO prompts (repository_id, quest, message, options, dependents, ready, position, present, answer,
				answered_by, answered_at)
			VALUES (?, 'quest/m0/a.md', 'pick a size', '[]', 0, 1, 1, 1, '"L"', 1, ?)`,
		).bind(id, NOW - 30_000),
		env.DB.prepare(
			`INSERT INTO prompts (repository_id, quest, message, options, dependents, ready, position, present, answer,
				answered_by, answered_at, decision)
			VALUES (?, 'quest/m0/a.md', 'pick a color', '[]', 0, 1, 2, 1, '"blue"', 1, ?, 5)`,
		).bind(id, NOW - 5 * MINUTE),
	]);
	const index = fanout.index(env, id);
	// The copy, then the object asks the first anew, as when its item left and came back, and unties the second, as
	// when its decision pull request was dropped.
	await index.batch([
		index.prepare("DELETE FROM prompts WHERE message = 'pick a size'"),
		index
			.prepare(
				`INSERT INTO prompts (repository_id, quest, message, options, dependents, ready, position, present)
			VALUES (?, 'quest/m0/a.md', 'pick a size', '[]', 0, 1, 1, 1)`,
			)
			.bind(id),
		index.prepare("UPDATE prompts SET decision = NULL WHERE message = 'pick a color'"),
	]);
	// The old Worker ties the first to decision pull 6 after the copy.
	await env.DB.prepare("UPDATE prompts SET decision = 6 WHERE repository_id = ? AND message = 'pick a size'")
		.bind(id)
		.run();
	vi.setSystemTime(NOW + 11 * MINUTE);
	expect(
		await rows(id, "SELECT message, answer, decision FROM prompts WHERE message LIKE 'pick %' ORDER BY message"),
	).toEqual([
		{ message: "pick a color", answer: '"blue"', decision: null },
		{ message: "pick a size", answer: null, decision: null },
	]);
});

test("the catch-up takes again no row the copy took, so what the object did with it since stands", async () => {
	const id = await seeded();
	// Answered half a minute before the copy, within the catch-up's look back for a lagging clock.
	await env.DB.prepare("UPDATE prompts SET answer = '\"yes\"', answered_at = ? WHERE repository_id = ?")
		.bind(NOW - 30_000, id)
		.run();
	expect(await rows(id, "SELECT answer FROM prompts")).toEqual([{ answer: '"yes"' }]);
	// The object returns the answer, and lifts the skip, during the window.
	await fanout
		.index(env, id)
		.batch([
			fanout.index(env, id).prepare("UPDATE prompts SET answer = NULL, answered_at = NULL, returned = 'changed'"),
			fanout.index(env, id).prepare("DELETE FROM card_skips"),
		]);
	vi.setSystemTime(NOW + 11 * MINUTE);
	expect(await rows(id, "SELECT answer, returned FROM prompts")).toEqual([{ answer: null, returned: "changed" }]);
	expect(await rows(id, "SELECT number FROM card_skips")).toEqual([]);
});

test("a late answer in D1 reaches only its own item, and only while the object has not returned it", async () => {
	const id = await seeded();
	const db = fanout.index(env, id);
	// The object asks a new item, which takes the next id its own sequence gives.
	await db
		.prepare(
			`INSERT INTO prompts (repository_id, quest, message, options, dependents, ready, position, present)
			VALUES (?, 'quest/m0/a.md', 'mine?', '[]', 0, 1, 1, 1)`,
		)
		.bind(id)
		.run();
	const [mine] = (await rows(id, "SELECT id FROM prompts WHERE message = 'mine?'")) as { id: number }[];
	// The old Worker answers the copied item in D1, and asks and answers another under the same id the object used.
	vi.setSystemTime(NOW + MINUTE);
	await env.DB.batch([
		env.DB.prepare("UPDATE prompts SET answer = '\"yes\"', answered_at = ? WHERE repository_id = ?").bind(
			NOW + MINUTE,
			id,
		),
		env.DB.prepare(
			`INSERT INTO prompts (id, repository_id, quest, message, options, dependents, ready, position, present,
				answer, answered_at)
			VALUES (?, ?, 'quest/m0/a.md', 'theirs?', '[]', 0, 1, 2, 1, '"no"', ?)`,
		).bind(mine?.id, id, NOW + MINUTE),
	]);
	// The object answers the copied item and returns it, which takes the answer back on purpose.
	await db.prepare("UPDATE prompts SET returned = 'changed' WHERE message = 'ship it?'").run();
	vi.setSystemTime(NOW + 11 * MINUTE);
	expect(await rows(id, "SELECT message, answer, returned FROM prompts ORDER BY message")).toEqual([
		{ message: "mine?", answer: null, returned: null },
		{ message: "ship it?", answer: null, returned: "changed" },
	]);
});

test("an object made before the measurements moved drops the retired tables and keeps its completion markers", async () => {
	const id = await seeded();
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id)));
	const names = () =>
		runInDurableObject(object, (_, state) =>
			state.storage.sql
				.exec("SELECT name FROM sqlite_master WHERE name IN ('metrics_moved', 'filings', 'metric_judging')")
				.toArray(),
		);
	expect(await names()).toEqual([]);
	await runInDurableObject(object, (_, state) => {
		state.storage.sql.exec("CREATE TABLE metrics_moved (copied_at INTEGER NOT NULL, caught_up INTEGER NOT NULL)");
		state.storage.sql.exec("CREATE TABLE filings (repository_id INTEGER NOT NULL)");
		state.storage.sql.exec("CREATE TABLE metric_judging (repository_id INTEGER NOT NULL)");
		state.storage.sql.exec("INSERT INTO judged_runs (repository_id, id, attempt) VALUES (?, 1, 1)", id);
		expect(store.open(state.storage)).toBe(false);
	});
	expect(await names()).toEqual([]);
	expect(await rows(id, "SELECT id FROM judged_runs")).toEqual([{ id: 1 }]);
});

test("an object made while merge cards answered follow-ups drops their answers and the follow-ups each PR read", async () => {
	const id = await seeded();
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id)));
	const left = () =>
		runInDurableObject(object, (_, state) => [
			...state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'card_answers'").toArray(),
			...state.storage.sql.exec("SELECT name FROM pragma_table_info('pulls') WHERE name = 'follow_ups'").toArray(),
		]);
	expect(await left()).toEqual([]);
	await runInDurableObject(object, (_, state) => {
		state.storage.sql.exec("CREATE TABLE card_answers (repository_id INTEGER NOT NULL, head TEXT NOT NULL)");
		state.storage.sql.exec("ALTER TABLE pulls ADD COLUMN follow_ups TEXT");
		expect(store.open(state.storage)).toBe(false);
	});
	expect(await left()).toEqual([]);
});

test("removing a repository drops the index rows D1 dropped with its row, and only once D1 did", async () => {
	const id = await seeded();
	expect(await rows(id, "SELECT path FROM quests")).toEqual([{ path: "quest/m0/a.md" }]);
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id)));
	// Another installation's cleanup, whose delete matches no row, leaves it whole.
	await object.remove(id, id + 1);
	expect(await rows(id, "SELECT path FROM quests")).toEqual([{ path: "quest/m0/a.md" }]);
	await object.remove(id, id);
	expect(await rows(id, "SELECT path FROM quests")).toEqual([]);
	expect(await rows(id, "SELECT message FROM prompts")).toEqual([]);
	// The taps GitHub cannot give again outlive it, as they did in D1.
	expect(await rows(id, "SELECT number, action FROM taps")).toEqual([{ number: 1, action: "merge" }]);
});

test("removing a repository keeps its daily workflow snapshots, which no log holds, and drops its PRs' points", async () => {
	const id = await seeded();
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id)));
	const points = () =>
		runInDurableObject(object, (_, state) =>
			state.storage.sql
				.exec("SELECT s.axis, p.subject, p.pull FROM workflow_points p JOIN workflow_series s ON s.id = p.series_id")
				.toArray(),
		);
	await runInDurableObject(object, (_, state) => {
		for (const [axis, pull] of [
			["ship", null],
			["ship", 7],
			["bugs", null],
		] as const) {
			state.storage.sql.exec(
				`INSERT INTO workflow_series (repository_id, axis, measure, unit, grouping) VALUES (?, ?, 'open', 'n', '')
				ON CONFLICT DO NOTHING`,
				id,
				axis,
			);
			state.storage.sql.exec(
				`INSERT INTO workflow_points (series_id, repository_id, subject, pull, at, value)
				SELECT id, ?1, ifnull(?2, 'day'), ?2, 0, 1 FROM workflow_series WHERE repository_id = ?1 AND axis = ?3`,
				id,
				pull,
				axis,
			);
		}
	});
	expect(await points()).toHaveLength(3);
	await object.remove(id, id);
	expect(await points()).toEqual([{ axis: "ship", subject: "day", pull: null }]);
});

test("a repository indexed anew drops what its object kept from a removal that never reached it", async () => {
	const id = await seeded();
	expect(await rows(id, "SELECT path FROM quests")).toEqual([{ path: "quest/m0/a.md" }]);
	// The installation's drop deleted D1's row without the object's removal, as for one a delivery indexed meanwhile.
	await env.DB.prepare("DELETE FROM repositories WHERE id = ?").bind(id).run();
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id)));
	const info = {
		id,
		installationId: id,
		owner: "moq-dev",
		name: `r${id}`,
		defaultBranch: "main",
		private: false,
	};
	await object.track(info);
	expect(await rows(id, "SELECT path FROM quests")).toEqual([]);
	expect(await rows(id, "SELECT message FROM prompts")).toEqual([]);
	expect(await rows(id, "SELECT number, action FROM taps")).toEqual([{ number: 1, action: "merge" }]);
	// Tracked again while D1 holds its row, it keeps what it has.
	await fanout
		.index(env, id)
		.prepare("INSERT INTO card_skips (repository_id, number, skipped_at) VALUES (?, 5, 0)")
		.bind(id)
		.run();
	await object.track(info);
	expect(await rows(id, "SELECT number FROM card_skips")).toEqual([{ number: 5 }]);
});

test("an old queue object hands a poke or its alarm to its repository's object", async () => {
	const id = await seeded();
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id)));
	const due = () => runInDurableObject(object, (_, state) => state.storage.get("due:queue:release"));
	expect(await rows(id, "SELECT base FROM queues")).toEqual([]);
	const old = env.QUEUE.get(env.QUEUE.idFromName(`${id}:release`));
	await old.poke({ repositoryId: id, base: "release" });
	expect(await due()).toBe(NOW);

	await runInDurableObject(object, (_, state) => state.storage.delete("due:queue:release"));
	await runInDurableObject(old, async (instance, state) => {
		await state.storage.put("target", { repositoryId: id, base: "release" });
		await instance.alarm();
		expect([...(await state.storage.list()).keys()]).toEqual([]);
	});
	expect(await due()).toBe(NOW);
});

test("an object made before the review views gained their calibration columns gains them, keeping its rows", async () => {
	const id = await seeded();
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id)));
	const columns = (state: DurableObjectState, table: string) =>
		state.storage.sql
			.exec<{ name: string }>("SELECT name FROM pragma_table_info(?)", table)
			.toArray()
			.map((row) => row.name);
	const added = {
		review_records: ["run", "push_verified"],
		review_rounds: ["notes"],
		review_findings: ["body"],
	};
	await runInDurableObject(object, (_, state) => {
		for (const [table, names] of Object.entries(added))
			for (const name of names) state.storage.sql.exec(`ALTER TABLE ${table} DROP COLUMN ${name}`);
		state.storage.sql.exec(
			`INSERT INTO review_findings (repository_id, number, id, origin, round_id, outcome) VALUES (?, 1, 'f', 'post', 'r', 'fixed')`,
			id,
		);
		store.open(state.storage);
		for (const [table, names] of Object.entries(added))
			expect(columns(state, table)).toEqual(expect.arrayContaining(names));
		expect(state.storage.sql.exec("SELECT id, body FROM review_findings").toArray()).toEqual([{ id: "f", body: null }]);
		// Opening again adds nothing twice.
		store.open(state.storage);
	});
});

test("an object made before closed PRs recorded plan additions marks those whose paths name no plan as adding none", async () => {
	const id = await seeded();
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id)));
	await runInDurableObject(object, (_, state) => {
		state.storage.sql.exec("ALTER TABLE closed_pulls DROP COLUMN plans_added");
		const rows: [number, string[] | null][] = [
			[1, ["docs/a.md"]],
			// A plans-like name outside the plans directory names no plan.
			[2, ["questions/b.md", "src/quest/c.ts"]],
			// A plan on either side of a rename, which only its full read tells apart from a removal.
			[3, ["quest/m0/d.md", "docs/d.md"]],
			[4, ["docs/e.md", "quest/m0/e.md"]],
			// Unread, or cut short by GitHub.
			[5, null],
		];
		for (const [number, paths] of rows)
			state.storage.sql.exec(
				`INSERT INTO closed_pulls (repository_id, number, title, url, base, head_ref, head_sha, created_at, closed_at,
					reviews, queued_ms, reverts, reverted_commits, paths)
				VALUES (?, ?, 't', 'u', 'main', 'b', 'h', 0, 0, '[]', 0, '[]', '[]', ?)`,
				id,
				number,
				paths && JSON.stringify(paths),
			);
		store.open(state.storage);
		expect(state.storage.sql.exec("SELECT number, plans_added FROM closed_pulls ORDER BY number").toArray()).toEqual([
			{ number: 1, plans_added: 0 },
			{ number: 2, plans_added: 0 },
			{ number: 3, plans_added: null },
			{ number: 4, plans_added: null },
			{ number: 5, plans_added: null },
		]);
	});
});

test("a new repository opens its queue after D1 drops the old queue tables", async () => {
	const id = await seeded();
	await env.DB.batch(
		["queues", "queue_entries", "queue_candidates", "queue_drops", "own_stretches"].map((table) =>
			env.DB.prepare(`DROP TABLE ${table}`),
		),
	);
	const db = fanout.index(env, id);
	expect((await db.prepare("SELECT base FROM queues").all()).results).toEqual([]);
	const [, marks] = await db.batch([
		db
			.prepare(
				`INSERT INTO queue_drops (repository_id, base, number, head, reason, at)
				VALUES (?, 'main', 1, 'h1', 'merge_conflict', ?)`,
			)
			.bind(id, NOW),
		db.prepare("SELECT number FROM workflow_marks WHERE repository_id = ?").bind(id),
	]);
	expect(marks?.results).toContainEqual({ number: 1 });
});

test("an object made before a decision's key held whether it was asked rekeys it, keeping its rows and their ids", async () => {
	const id = await seeded();
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id)));
	const declared = (state: DurableObjectState) =>
		state.storage.sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = 'decision_records'").one().sql;
	await runInDurableObject(object, (_, state) => {
		// The table as it was declared before, less the columns this leaves at their defaults.
		state.storage.sql.exec("DROP INDEX decision_records_pull");
		state.storage.sql.exec("DROP TABLE decision_records");
		state.storage.sql.exec(`CREATE TABLE decision_records (id INTEGER PRIMARY KEY, repository_id INTEGER NOT NULL,
			harness TEXT NOT NULL, session TEXT NOT NULL, idx INTEGER NOT NULL, number INTEGER, at INTEGER NOT NULL,
			title TEXT NOT NULL, role TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL, arm TEXT, cohort TEXT,
			category TEXT NOT NULL, surfaced INTEGER NOT NULL, recommended TEXT, picked TEXT, answer TEXT, outcome TEXT,
			prompts INTEGER NOT NULL, waiting INTEGER NOT NULL, answer_ms INTEGER, rules_version TEXT NOT NULL,
			sender INTEGER NOT NULL, received_at INTEGER NOT NULL, UNIQUE (repository_id, harness, session, idx))`);
		state.storage.sql.exec("CREATE INDEX decision_records_pull ON decision_records (repository_id, number)");
		const insert = (rowId: number, surfaced: number) =>
			state.storage.sql.exec(
				`INSERT INTO decision_records (id, repository_id, harness, session, idx, at, title, role, model, effort,
					category, surfaced, prompts, waiting, rules_version, sender, received_at)
				VALUES (?, ?, 'claude', 's-1', 1, 0, 't', 'implementing', 'm', 'high', 'plan', ?, 0, 0, 'r', 1, 0)`,
				rowId,
				id,
				surfaced,
			);
		insert(7, 1);
		expect(() => insert(8, 0)).toThrow(/UNIQUE/);
		store.open(state.storage);
		expect(declared(state)).toContain("UNIQUE (repository_id, harness, session, surfaced, idx)");
		insert(8, 0);
		expect(state.storage.sql.exec("SELECT id, surfaced FROM decision_records ORDER BY id").toArray()).toEqual([
			{ id: 7, surfaced: 1 },
			{ id: 8, surfaced: 0 },
		]);
		expect(
			state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'decision_records_pull'").toArray(),
		).toHaveLength(1);
		// Opening again rebuilds nothing.
		store.open(state.storage);
		expect(state.storage.sql.exec("SELECT count(*) AS n FROM decision_records").one().n).toBe(2);
	});
});
