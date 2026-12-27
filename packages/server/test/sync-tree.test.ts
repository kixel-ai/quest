// The initial seed of newly admitted repositories: which ones the App's sweeps and membership deliveries sync, and
// what a complete or failed sync records.

import { beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { ObjectValue } from "@kixel-ai/quest-github/client";
import { type Connection, insert, rows } from "../src/shared/clickhouse";
import type { GitHub } from "../src/shared/github";
import { issueEvent } from "../src/shared/issues";
import { type Listing, type Sync, tracker } from "../src/shared/repositories";
import { syncTree } from "../src/shared/sync-tree";
import { handleWebhook } from "../src/shared/webhook";
import { sharedClickHouse } from "./clickhouse";
import { sha } from "./seed";

let db: Connection;
beforeAll(async () => {
	({ db } = await sharedClickHouse());
});

/** What the App lists under its one installation. */
const admitted = new Map<number, ObjectValue>();
const listing: Listing = {
	installations: async () => [{ id: 1, account: { login: "kq" }, suspended_at: null }],
	repositories: async () => [{ at: Date.now(), rows: [...admitted.values()] }],
};
beforeEach(() => admitted.clear());

const repository = (id: number, size = 1) => ({
	id,
	full_name: `kq/r${id}`,
	created_at: "2026-01-01T00:00:00Z",
	pushed_at: "2026-01-02T00:00:00Z",
	default_branch: "main",
	size,
});

const unexpected = async () => {
	throw new Error("unexpected GitHub read");
};

/** GitHub serving `admitted` with one commit and no PRs, releases or claims, overridden per test. */
const gitHub = (overrides: Partial<GitHub> = {}): GitHub => ({
	fetchTree: unexpected,
	app: unexpected,
	canPush: unexpected,
	invalidateGrants: () => {},
	pull: unexpected,
	resolve: unexpected,
	tagCommit: unexpected,
	tip: unexpected,
	listing: { installations: unexpected, repositories: unexpected },
	token: async (_, fresh) => {
		expect(fresh).toBe(true);
		return "t";
	},
	claimToken: async () => "t",
	readToken: unexpected,
	latestRelease: async () => null,
	queued: async () => new Set(),
	list: async () => [],
	openIssues: async () => [],
	get: async (path) => {
		const [, id, rest] = /^\/repositories\/(\d+)(.*)$/.exec(path)!;
		return rest === "" ? admitted.get(Number(id))! : { object: { sha: sha(Number(id)) } };
	},
	...overrides,
});

/** The tracker over `sync`, and a wait for each sync it starts. */
function harness(sync: Sync) {
	const started: number[] = [];
	const repositories = tracker(db, listing, ["kq"], Date.now, (id, installation) => {
		expect(installation).toBe(1);
		started.push(id);
		return sync(id, installation);
	});
	return { started, repositories };
}

const count = async (table: string, id: number) =>
	(await rows<{ n: number }>(db, `SELECT toUInt32(count()) AS n FROM ${table} FINAL WHERE repository_id = ${id}`))[0]!
		.n;

/** A sentinel repository listed after the rest, whose sync proves the run reached its end. */
function sentinel(id: number) {
	const { promise, resolve } = Promise.withResolvers<void>();
	admitted.set(id, repository(id));
	return { reached: promise, resolve };
}

test("a sweep syncs an unseeded repository once, and retries one that failed midway without starving the rest", async () => {
	admitted.set(1, repository(1));
	admitted.set(2, repository(2));
	let broken = true;
	const gh = gitHub();
	const errors = spyOn(console, "error").mockImplementation(() => {});
	try {
		let end = sentinel(90);
		const { started, repositories } = harness(async (id, installation) => {
			// The sentinel stays unseeded, so every run ends with it.
			if (id === 90) return end.resolve();
			await syncTree(db, gh, id, installation, async () => {
				if (id === 1 && broken) throw new Error("fetch failed");
				return new Map([["quest/m0/a.md", "# [S] A\n\n## Goal\n\nDone.\n"]]);
			});
		});
		await repositories.seed();
		await end.reached;
		expect(started).toEqual([1, 2, 90]);
		expect(await count("issue_seeds", 1)).toBe(0);
		expect(await count("quest_trees", 1)).toBe(0);
		expect(await count("issue_seeds", 2)).toBe(1);
		expect(await count("quest_trees", 2)).toBe(1);
		expect(errors).toHaveBeenCalledTimes(1);

		broken = false;
		end = sentinel(90);
		await repositories.seed();
		await end.reached;
		expect(started).toEqual([1, 2, 90, 1, 90]);
		expect(await count("issue_seeds", 1)).toBe(1);
		expect(await count("quest_trees", 1)).toBe(1);

		end = sentinel(90);
		await repositories.seed();
		await end.reached;
		expect(started).toEqual([1, 2, 90, 1, 90, 90]);
	} finally {
		errors.mockRestore();
	}
});

test("an empty repository is seeded with its issues alone", async () => {
	admitted.set(3, repository(3, 0));
	const gh = gitHub({ openIssues: async () => [{ number: 1, title: "First", labels: [] }] });
	await syncTree(db, gh, 3, 1, unexpected);
	expect(await rows(db, "SELECT number, title FROM ui_open_issues WHERE repository_id = 3")).toEqual([
		{ number: 1, title: "First" },
	]);
});

test("a membership delivery answers while the sync it starts still runs, and one admitted meanwhile syncs next", async () => {
	const first = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const second = Promise.withResolvers<void>();
	const { started, repositories } = harness(async (id) => {
		if (id === 4) {
			first.resolve();
			await release.promise;
			await insert(db, "issue_seeds", [{ repository_id: 4, began: new Date().toISOString(), issues: [] }]);
		} else second.resolve();
	});
	const deliver = async () => {
		const body = JSON.stringify({ installation: { account: { login: "kq" } } });
		const signature = createHmac("sha256", "secret").update(body).digest("hex");
		const response = await handleWebhook(
			new Request("http://localhost/webhooks/github", {
				method: "POST",
				body,
				headers: { "x-github-event": "installation_repositories", "x-hub-signature-256": `sha256=${signature}` },
			}),
			{
				db,
				secret: "secret",
				owners: ["kq"],
				admitted: repositories.admitted,
				seed: repositories.seed,
				resolve: unexpected,
				tagCommit: unexpected,
				onRef: unexpected,
				culprits: () => {},
				breakages: () => {},
			},
		);
		expect(response.status).toBe(204);
	};
	admitted.set(4, repository(4));
	await deliver();
	await first.promise;
	admitted.set(5, repository(5));
	await deliver();
	expect(started).toEqual([4]);
	release.resolve();
	await second.promise;
	expect(started).toEqual([4, 5]);
});

test("seeds asked for while one runs share a single run after it, and each updates which repositories are admitted", async () => {
	const release = Promise.withResolvers<void>();
	const listed = Promise.withResolvers<void>();
	let listings = 0;
	const slow: Listing = {
		installations: listing.installations,
		repositories: async () => {
			listings++;
			const shown = [...admitted.values()];
			if (listings === 1) {
				listed.resolve();
				await release.promise;
			}
			return [{ at: Date.now(), rows: shown }];
		},
	};
	const repositories = tracker(db, slow, ["kq"], Date.now, async () => {});
	admitted.set(7, repository(7));
	const first = repositories.seed();
	await listed.promise;
	admitted.clear();
	admitted.set(8, repository(8));
	const rest = Array.from({ length: 50 }, () => repositories.seed());
	expect(repositories.admitted(7)).toBe(false);
	release.resolve();
	await first;
	expect([7, 8].map(repositories.admitted)).toEqual([true, false]);
	await Promise.all(rest);
	expect(listings).toBe(2);
	expect([7, 8].map(repositories.admitted)).toEqual([false, true]);
	// A restarted server knows them before its first seed.
	const restarted = tracker(db, slow, ["kq"], Date.now, async () => {});
	await restarted.load();
	expect([7, 8].map(restarted.admitted)).toEqual([false, true]);
	await repositories.stop();
});

test("an issue changed while the listing is read keeps its delivery's state", async () => {
	admitted.set(6, repository(6, 0));
	const gh = gitHub({
		openIssues: async () => {
			await issueEvent(db, {
				action: "closed",
				repository: admitted.get(6),
				issue: { number: 1, title: "Stale", state: "closed", labels: [], updated_at: new Date().toISOString() },
			});
			return [
				{ number: 1, title: "Stale", labels: [] },
				{ number: 2, title: "Open", labels: [] },
			];
		},
	});
	await syncTree(db, gh, 6, 1, unexpected);
	expect(await rows(db, "SELECT number FROM ui_open_issues WHERE repository_id = 6")).toEqual([{ number: 2 }]);
});
