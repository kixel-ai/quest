import { applyD1Migrations, env } from "cloudflare:test";
import { parseWorkerReviews, REVIEW_MARK, type Status } from "@kixel-ai/quest-core/core";
import { GitHubReader, pullRequestStatus } from "@kixel-ai/quest-core/github";
import { expect, test } from "vitest";
import * as fanout from "../src/fanout";
import { localReviews } from "../src/review";
import {
	besidePosted,
	counted,
	defects,
	match,
	onGitHub,
	type ShownRound,
	storedStatus,
	withPosted,
} from "../src/rounds";
import cases from "./base-merges.json";
import { FakeGitHub } from "./fake-github";

const A = "a".repeat(40);
const B = "b".repeat(40);

const round = (over: Record<string, unknown> = {}) => ({
	harness: "codex",
	model: "gpt-6.1-sol",
	effort: "high",
	seat: "pick",
	session: "s1",
	round: 1,
	score: 8,
	rationale: "Lands once its finding is fixed.",
	findings: [{ path: "src/a.ts", start: 3, end: 5, severity: "medium", title: "Off by one" }],
	...over,
});

const run = (over: Record<string, unknown> = {}) => ({
	repository: "moq-dev/example",
	number: 1,
	head: A,
	base: { ref: "main", sha: B },
	risk: { tier: "medium", reason: "touches the queue", classified: "low", classifier: null },
	outcome: "findings open",
	rounds: [round()],
	...over,
});

// quest tests the post's shape; these pin only what this server relies on from the parser it imports.
test("the imported review parser keeps a run's risk file and refuses a harness that would collide round ids", () => {
	const named = { ...run().risk, riskFile: "0123456789ab" };
	expect(parseWorkerReviews({ runs: [run({ risk: named })], outcomes: [] }).runs[0]?.risk.riskFile).toBe(
		"0123456789ab",
	);
	expect(parseWorkerReviews({ runs: [run()], outcomes: [] }).runs[0]?.risk.riskFile).toBeNull();
	// `roundId` joins harness, session, and number with colons.
	expect(() => parseWorkerReviews({ runs: [run({ rounds: [round({ harness: "a:b" })] })], outcomes: [] })).toThrow(
		/colon/,
	);
});

test("an unrecorded status reads as stored only once a posted run names it", async () => {
	await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
	const db = fanout.index(env, 3);
	const record = (id: string, number: number, status: string | null, writer = 1, verified = 1) =>
		db
			.prepare(
				`INSERT INTO review_records (repository_id, number, id, head, base_ref, base, tier, reason, classified, outcome,
				sender, writer, push_verified, at, run) VALUES (3, ?, ?, ?, 'main', ?, 'medium', 'r', 'medium', 'passed', 1, ?, ?, 1, ?)`,
			)
			.bind(
				number,
				id,
				A,
				B,
				writer,
				verified,
				JSON.stringify({ repository: "moq-dev/example", rounds: [], ...(status && { status }) }),
			);
	const status = (unrecorded: Status["unrecorded"]) => ({ unrecorded }) as Status;
	const waiting = { oid: A, outcome: "passed", status: "SC_one", stored: null } as const;
	// Unrecorded statuses aside, the answer is untouched.
	expect(await storedStatus(db, 3, 1, status(null))).toEqual(status(null));
	expect((await storedStatus(db, 3, 1, status(waiting))).unrecorded?.stored).toBe(false);
	// A run naming another status, one on another PR, one naming none, and a post by anyone but a push-verified writer,
	// since anyone who reads the PR can name its status, store nothing for it.
	await db.batch([
		record("1:1:000000", 1, "SC_two"),
		record("1:1:000001", 2, "SC_one"),
		record("1:1:000002", 1, null),
		record("1:1:000003", 1, "SC_one", 0, 0),
		record("1:1:000004", 1, "SC_one", 1, 0),
	]);
	expect((await storedStatus(db, 3, 1, status(waiting))).unrecorded?.stored).toBe(false);
	await record("2:1:000000", 1, "SC_one").run();
	expect((await storedStatus(db, 3, 1, status(waiting))).unrecorded).toEqual({ ...waiting, stored: true });
});

test("the imported review parser keeps a run's unrecorded status ID", () => {
	expect(parseWorkerReviews({ runs: [run({ status: "SC_one" })], outcomes: [] }).runs[0]?.status).toBe("SC_one");
	expect(parseWorkerReviews({ runs: [run()], outcomes: [] }).runs[0]).not.toHaveProperty("status");
	expect(() => parseWorkerReviews({ runs: [run({ status: "" })], outcomes: [] })).toThrow();
});

test("a carried run on the head covers it as a reviewed run would", async () => {
	const carried = run({ outcome: "passed", rounds: [], carried: { from: B, reason: "fix a typo" } });
	expect(parseWorkerReviews({ runs: [carried], outcomes: [] }).runs[0]).toMatchObject({
		rounds: [],
		carried: { from: B, reason: "fix a typo" },
	});
	await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
	const C = "c".repeat(40);
	const db = fanout.index(env, 1);
	// The reviewed run on B, then the carry's on A, which holds no rounds, on PR 2: the file shares one database, and a
	// later test records PR 1's runs under the same IDs.
	const record = (id: string, head: string, rest: object) =>
		db
			.prepare(
				`INSERT INTO review_records (repository_id, number, id, head, base_ref, base, tier, reason, classified, outcome,
				sender, writer, push_verified, at, run) VALUES (1, 2, ?, ?, 'main', ?, 'medium', 'r', 'medium', 'passed', 1, 1, 1, 1, ?)`,
			)
			.bind(id, head, C, JSON.stringify({ repository: "moq-dev/example", ...rest }));
	await db.batch([
		record("1:1:000000", B, { rounds: [round({ findings: [] })] }),
		record("2:1:000000", A, { rounds: [], carried: { from: B, reason: "fix a typo" } }),
	]);
	const reader = {
		request: async () => Response.json({ merge_base_commit: { sha: C } }),
		digest: async (path: string) => (path.endsWith(A) ? "typo fixed" : "typo"),
	} as unknown as GitHubReader;
	const status = { head: A, reviewRecord: null, risk: null } as unknown as Status;
	const repo = { id: 1, owner: "moq-dev", name: "example" };
	const found = await counted(db, onGitHub(reader, repo), repo, { number: 2, base: "main" }, status);
	expect(found.status.reviewRecord).toEqual({ state: "current", head: A, localReview: true });
});

test("two seats' findings on the same lines naming the same defect count once as found by both", () => {
	const at = (seat: string, start: number, title: string, path = "rind-cpuid/src/main.rs") => ({
		seat,
		path,
		start,
		end: start,
		title,
	});
	// Two pairs from saved rounds: each names one defect in its own words.
	expect(
		match(
			at("a", 74, "Remove the trailing comma from aarch64 CPUID JSON"),
			at("b", 74, "aarch64 rind-cpuid output is invalid JSON"),
		),
	).toBe("both");
	expect(
		match(
			at("a", 45, "Handle overlong messages in the fuzz target"),
			at("b", 46, "OPRF fuzz target panics on over-long inputs instead of exercising the refusal"),
		),
	).toBe("both");
	const found = defects([
		at("codex", 74, "Remove the trailing comma from aarch64 CPUID JSON"),
		at("claude", 74, "aarch64 rind-cpuid output is invalid JSON"),
	]);
	expect(found.map((d) => d.seats)).toEqual([["codex", "claude"]]);
	expect(found[0]?.uncertain).toBe(false);
});

test("two different defects on nearby lines stay separate, as do findings in other files or far apart", () => {
	const at = (seat: string, start: number, title: string, path = "RISK.md") => ({
		seat,
		path,
		start,
		end: start,
		title,
	});
	// A pair from saved rounds: one line, two defects.
	const a = at(
		"claude",
		21,
		"High list omits src/queue.ts and src/review.ts, which perform and gate unattended merges",
	);
	const b = at("codex", 21, "Require High review for route-level access checks");
	expect(match(a, b)).toBe("separate");
	expect(defects([a, b]).map((d) => d.seats)).toEqual([["claude"], ["codex"]]);
	expect(match(at("a", 10, "Off by one in the loop"), at("b", 10, "Off by one in the loop", "other.md"))).toBe(
		"separate",
	);
	expect(match(at("a", 10, "Off by one in the loop"), at("b", 21, "Off by one in the loop"))).toBe("separate");
	// A range reaching the other's lines is no gap at all.
	expect(match({ ...at("a", 1, "Off by one in the loop"), end: 30 }, at("b", 25, "Off by one in the loop"))).toBe(
		"both",
	);
	// Close lines let a smaller share of the words decide, but findings naming no line show no closeness.
	const unlocated = (seat: string, title: string) => ({ ...at(seat, 1, title), start: null, end: null });
	expect(match(at("a", 10, "Cache drops entry"), at("b", 11, "Cache misses stale token"))).toBe("both");
	expect(match(unlocated("a", "Cache drops entry"), unlocated("b", "Cache misses stale token"))).toBe("uncertain");
	// One seat's own findings never merge, however alike.
	expect(defects([at("a", 10, "Off by one"), at("a", 11, "Off by one")])).toHaveLength(2);
});

test("a pairing the rule can't decide marks both its defects uncertain", () => {
	const at = (seat: string, start: number, title: string) => ({ seat, path: "src/q.ts", start, end: start, title });
	const a = at("a", 10, "Queue drops the entry on a refused merge");
	const b = at("b", 18, "A refused merge leaves the candidate built");
	expect(match(a, b)).toBe("uncertain");
	expect(defects([a, b]).map((d) => d.uncertain)).toEqual([true, true]);
});

test("a body record's reviewer in the latest round names its round and head", () => {
	const body = [
		"## Review",
		"",
		REVIEW_MARK,
		"",
		`- Head: ${A.slice(0, 12)}, named in full once no reviewer reports a finding`,
		"",
		"- Reviewer: Codex, gpt-6.1-sol, high effort",
		"- Session: `s1`, round 2",
		"- Score: 7/10, `Fix the loop.`",
		"- Rounds: 2; findings 1 (low 1): fixed 0, refuted 0, open 1",
		"",
		"- Reviewer: Claude Code, claude-opus-5-5, high effort",
		"- Session: `s3`",
		"- Rounds: 1; findings 0: fixed 0, refuted 0, open 0",
	].join("\n");
	const [latest, earlier] = localReviews(body);
	expect(latest).toMatchObject({ session: "s1", round: 2, head: A.slice(0, 12), score: 7 });
	expect(earlier?.round).toBeUndefined();
	expect(earlier?.head).toBeUndefined();
});

test("a posted round takes the body's score only for the same head, reviewer, and round", () => {
	const posted = (over: Partial<ShownRound>): ShownRound => ({
		harness: "codex",
		model: "gpt-6.1-sol",
		effort: "high",
		seat: "pick",
		session: "s1",
		round: 1,
		head: A,
		score: 6,
		rationale: "Needs work.",
		at: 1,
		findings: [],
		...over,
	});
	const body = {
		seat: "Codex, gpt-6.1-sol, high effort",
		shadow: false,
		findings: 0,
		fixed: 0,
		score: 9,
		rationale: "Lands.",
		session: "s1",
		round: 2,
		head: A.slice(0, 12),
	};
	// Round 1 posted, round 2 only in the body: both scores show, once each.
	expect(besidePosted([body], [posted({})])[0]?.score).toBe(9);
	// Round 2 posted too: the body's tally stays, its score goes to the posted round.
	expect(besidePosted([body], [posted({}), posted({ round: 2, score: 9 })])[0]).toMatchObject({
		score: null,
		rationale: null,
		findings: 0,
	});
	// Another head, session, seat, or role keeps it, as does a posted round with no score of its own.
	expect(besidePosted([body], [posted({ round: 2, head: B })])[0]?.score).toBe(9);
	expect(besidePosted([body], [posted({ round: 2, session: "s2" })])[0]?.score).toBe(9);
	expect(besidePosted([body], [posted({ round: 2, score: null, rationale: null })])[0]?.score).toBe(9);
	expect(besidePosted([body], [posted({ round: 2, effort: "medium" })])[0]?.score).toBe(9);
	expect(besidePosted([body], [posted({ round: 2, seat: "shadow" })])[0]?.score).toBe(9);
	// Round 1 from before posts, never scored and saved nowhere, beside a posted round 2: round 2's score, round 1 none.
	const unscored = { ...body, score: null, rationale: null, round: 1 };
	expect(besidePosted([unscored], [posted({ round: 2, score: 8 })])).toEqual([unscored]);
});

test("metrics count a seat only posted rounds name, beside the body record's own", () => {
	const finding = (outcome: string) => ({ path: "a", start: 1, severity: "low", title: "x", outcome });
	const shown = (over: Partial<ShownRound>): ShownRound => ({
		harness: "claude",
		model: "claude-opus-5-5",
		effort: "high",
		seat: "pick",
		session: "s1",
		round: 1,
		head: A,
		score: null,
		rationale: null,
		at: 1,
		findings: [],
		...over,
	});
	const recorded = { seat: "Codex, gpt-6.1-sol, high effort", shadow: false, findings: 2, fixed: 2, refuted: 0 };
	const posted = [
		shown({ findings: [finding("fixed"), finding("refuted"), finding("superseded")] }),
		shown({ round: 2, score: 9, rationale: "Lands.", findings: [finding("uncertain")] }),
		// Named by the record already, so counted once, there.
		shown({ harness: "codex", model: "gpt-6.1-sol" }),
	];
	// A round posted after the record's own of that seat, as by a host that upgraded, counts beside the record's tally.
	const covered = { ...recorded, rounds: 1, session: "s1", round: 1 };
	const later = shown({ harness: "codex", model: "gpt-6.1-sol", round: 2, score: 8, findings: [finding("fixed")] });
	expect(withPosted([covered], [shown({ harness: "codex", model: "gpt-6.1-sol" }), later])).toEqual([
		{ ...covered, rounds: 2, findings: 3, fixed: 3, score: 8, rationale: null },
	]);
	// Another session's round, as a backfill posts, adds its counts but leaves the record's latest score.
	const scored = { ...covered, score: 9, rationale: "Lands." };
	const backfilled = shown({ harness: "codex", model: "gpt-6.1-sol", session: "s0", score: 4, rationale: "Rework." });
	expect(withPosted([scored], [backfilled])).toEqual([{ ...scored, rounds: 2 }]);
	// A lower round of a seat's session, posted after a higher scored one, counts but keeps the higher round's score.
	const third = shown({ round: 3, score: 9, rationale: "Lands." });
	const second = shown({ round: 2, score: 4, rationale: "Rework.", findings: [finding("fixed")] });
	expect(withPosted([], [third, second])).toMatchObject([{ rounds: 2, fixed: 1, score: 9, rationale: "Lands." }]);
	expect(withPosted([], [third, { ...second, seat: "third" }])).toMatchObject([
		{ seat: "Claude Code, claude-opus-5-5, high effort", rounds: 1, score: 9 },
		{ seat: "Claude Code, claude-opus-5-5, high effort, third", rounds: 1, score: 4 },
	]);
	expect(withPosted([recorded], posted)).toEqual([
		recorded,
		{
			seat: "Claude Code, claude-opus-5-5, high effort",
			shadow: false,
			rounds: 2,
			findings: 3,
			fixed: 1,
			refuted: 1,
			score: 9,
			rationale: "Lands.",
		},
	]);
});

test("a merge base GitHub fails to read fails the lookup rather than passing over a newer run", async () => {
	await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
	const C = "c".repeat(40);
	const db = fanout.index(env, 1);
	const record = (id: string, head: string, outcome: string, at: number) =>
		db
			.prepare(
				`INSERT INTO review_records (repository_id, number, id, head, base_ref, base, tier, reason, classified, outcome,
				sender, writer, push_verified, at) VALUES (1, 1, ?, ?, 'main', ?, 'medium', 'r', 'medium', ?, 1, 1, 1, ?)`,
			)
			.bind(id, head, C, outcome, at);
	await db.batch([record("1:1:000000", A, "passed", 1), record("2:1:000000", B, "findings open", 2)]);
	const reader = {
		request: async (path: string) => {
			if (path.includes(`...${B}`)) throw new Error("GitHub answered 502");
			return Response.json({ merge_base_commit: { sha: C } });
		},
	} as unknown as GitHubReader;
	const status = { head: A, reviewRecord: null, risk: null } as unknown as Status;
	const repo = { id: 1, owner: "moq-dev", name: "example" };
	// Taken for a moved base, the newer `findings open` run on B would leave the older pass on A counting.
	await expect(
		counted(fanout.index(env, 1), onGitHub(reader, repo), repo, { number: 1, base: "main" }, status),
	).rejects.toThrow(/502/);
});

test("of a post's stale runs on a tapped diff, the later sent counts, whichever head the PR had last", async () => {
	await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
	const [T, U, H, M] = ["1", "2", "3", "4"].map((c) => c.repeat(40)) as [string, string, string, string];
	await env.DB.batch([
		env.DB.prepare("INSERT INTO installations (id, account, updated_at) VALUES (7, 'moq-dev', 0)"),
		env.DB.prepare(
			"INSERT INTO repositories (id, installation_id, owner, name, default_branch) VALUES (7, 7, 'moq-dev', 'tied', 'main')",
		),
	]);
	const index = fanout.index(env, 7);
	// The posted records, in the repository's own database beside its index.
	const record = (id: string, head: string, outcome: string) =>
		index
			.prepare(
				`INSERT INTO review_records (repository_id, number, id, head, base_ref, base, tier, reason, classified, outcome,
				sender, writer, push_verified, at) VALUES (7, 1, ?, ?, 'main', ?, 'medium', 'r', 'medium', ?, 1, 1, 1, 5)`,
			)
			.bind(id, head, M, outcome);
	await index.batch([
		record("5:1:000000", T, "passed"),
		record("5:1:000001", U, "findings open"),
		// The tapped head T was seen last, so head order puts its earlier pass first.
		index
			.prepare("INSERT INTO pull_heads (repository_id, head_sha, number, seen_at) VALUES (7, ?, 1, 2), (7, ?, 1, 1)")
			.bind(T, U),
		index
			.prepare(
				`INSERT INTO card_answers (repository_id, number, card_head, reviewed, head, links, answered_at)
				VALUES (7, 1, ?, ?, ?, '[]', 1)`,
			)
			.bind(T, T, H),
	]);
	const reader = {
		request: async () => Response.json({ merge_base_commit: { sha: M } }),
		digest: async (path: string) => (path.endsWith(H) ? "answers" : "same diff"),
	} as unknown as GitHubReader;
	const status = { head: H, reviewRecord: null, risk: null } as unknown as Status;
	const found = await counted(
		index,
		onGitHub(reader, { owner: "moq-dev", name: "tied" }),
		{ id: 7 },
		{ number: 1, base: "main" },
		status,
	);
	expect(found.status.reviewRecord).toBeNull();
	expect(found.source).toBe("post");
});

test("a run gone stale for its risk file lets an older run of the same diff count only if it names the base's", async () => {
	await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
	const [M, R, D] = ["4", "5", "6"].map((c) => c.repeat(40)) as [string, string, string];
	const index = fanout.index(env, 9);
	const record = (number: number, id: string, head: string, riskFile: string | null, at: number, outcome = "passed") =>
		index
			.prepare(
				`INSERT INTO review_records (repository_id, number, id, head, base_ref, base, tier, reason, classified, risk_file,
				outcome, sender, writer, push_verified, at) VALUES (9, ?, ?, ?, 'main', ?, 'low', 'r', 'low', ?, ?, 1, 1, 1, ?)`,
			)
			.bind(number, id, head, M, riskFile, outcome, at);
	// On A, an older quest's run, or one naming the base's risk file as it is again after a revert; then one on B, whose
	// diff is the same, naming a risk file the base has since changed.
	await index.batch([
		record(1, "1:1:000000", A, null, 1),
		record(1, "2:1:000000", B, "0".repeat(12), 2),
		record(2, "1:1:000000", A, R.slice(0, 12), 1),
		record(2, "2:1:000000", B, "0".repeat(12), 2),
		// Findings stand whichever risk file set the tier, so they still withdraw the older pass.
		record(3, "1:1:000000", A, R.slice(0, 12), 1),
		record(3, "2:1:000000", B, "0".repeat(12), 2, "findings open"),
		// Findings on another diff, posted after B passed under the base's risk file, withdraw nothing.
		record(4, "1:1:000000", B, R.slice(0, 12), 1),
		record(4, "2:1:000000", D, "0".repeat(12), 2, "findings open"),
	]);
	const reader = {
		request: async (path: string) =>
			path.includes("/git/trees/refs/heads/main")
				? Response.json({ tree: [{ path: "RISK.md", sha: R }] })
				: Response.json({ merge_base_commit: { sha: M } }),
		digest: async (path: string) => (path.endsWith(D) ? "other diff" : "same diff"),
	} as unknown as GitHubReader;
	const repo = { id: 9, owner: "moq-dev", name: "example" };
	const look = (state: string, number = 1) =>
		counted(fanout.index(env, repo.id), onGitHub(reader, repo), repo, { number, base: "main" }, {
			state,
			head: B,
			reviewRecord: null,
			risk: null,
		} as unknown as Status);
	expect((await look("open")).status.reviewRecord).toEqual({ state: "stale", head: B, localReview: true });
	// A closed PR cannot land, so its risk file is not compared.
	expect((await look("closed")).status.reviewRecord).toEqual({ state: "current", head: B, localReview: true });
	expect((await look("open", 2)).status.reviewRecord).toEqual({ state: "diff-identical", head: A, localReview: true });
	expect((await look("open", 3)).status.reviewRecord).toBeNull();
	expect((await look("open", 4)).status.reviewRecord).toEqual({ state: "current", head: B, localReview: true });
});

/** The files `to` sets that `from` lacks or holds otherwise, as one commit on `from` changes them. */
const changed = (from: Record<string, string>, to: Record<string, string>) =>
	Object.fromEntries(Object.entries(to).filter(([path, text]) => from[path] !== text));

/**
 * Fixture case `c` of scripts/base-merges.ts on a fake GitHub as repository `id`: pull request 1 at the merge, a writer's
 * posted pass of the reviewed commit, and the `quest review` status the same run set on it.
 */
async function merged(id: number, c: (typeof cases)[number]) {
	const name = `merges-${id}`;
	const github = new FakeGitHub();
	await github.createRepo(id, "moq-dev", name, c.base);
	github.installations.set(id, { account: "moq-dev", repositories: new Set([id]), suspended: false });
	const base = github.repos.get(id)?.commit ?? "";
	const reviewed = await github.commitTree(id, [base], c.reviewed, "pull request");
	const main = await github.push(id, changed(c.base, c.main));
	github.setPull(id, { number: 1, head: "feature", sha: await github.commitTree(id, [reviewed, main], c.merged) });
	const index = fanout.index(env, id);
	await index
		.prepare(
			`INSERT INTO review_records (repository_id, number, id, head, base_ref, base, tier, reason, classified, risk_file,
				outcome, sender, writer, push_verified, at)
				VALUES (?, 1, '1:1:000000', ?, 'main', ?, 'low', 'r', 'low', 'none', 'passed', 1, 1, 1, 1)`,
		)
		.bind(id, reviewed, base)
		.run();
	github.reviewStatuses.set(reviewed, {
		state: "SUCCESS",
		description: "Risk low, risk file none: passed",
		targetUrl: `https://github.com/moq-dev/${name}/compare/${base}...${reviewed}`,
		createdAt: new Date(2).toISOString(),
		creator: "alice",
	});
	const deps = {
		fetch: ((input, init) => github.fetch(input, init)) as typeof fetch,
		now: () => Date.now(),
		sleep: async () => {},
		readToken: github.installationToken(id),
		warn: () => {},
		quota: "fail" as const,
	};
	const status = await pullRequestStatus({ owner: "moq-dev", repo: name, number: 1 }, deps);
	const look = () =>
		counted(
			index,
			onGitHub(new GitHubReader(deps), { owner: "moq-dev", name }),
			{ id },
			{ number: 1, base: "main" },
			status,
		);
	return { github, status, look };
}

test("a review carries across exactly the merges of the base git made unaided, as quest's own status counts them", async () => {
	await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
	// scripts/base-merges.ts made each merge with real `git merge`, and says which it left as git made it.
	expect(cases.map((c) => [c.name, c.clean])).toEqual([
		["clean", true],
		["line merge", true],
		["resolved conflict", false],
		["evil merge", false],
	]);
	for (const [i, c] of cases.entries()) {
		// The fake's diffs name their head, so only a carry across the merge keeps the review.
		const { status, look } = await merged(40 + i, c);
		const found = await look();
		const state = c.clean ? "diff-identical" : "stale";
		expect([c.name, found.status.reviewRecord?.state, found.carried]).toEqual([c.name, state, c.clean]);
		expect([c.name, status.reviewRecord?.state]).toEqual([c.name, state]);
		expect(found.unread).toBeNull();
	}
});

test("a merge of the base whose history GitHub fails to serve leaves the review stale, saying why", async () => {
	await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
	// The line merge, which only a walk of the history carries.
	const { github, look } = await merged(50, cases[1] as (typeof cases)[number]);
	github.down = "/git/commits/";
	const found = await look();
	expect(found.status.reviewRecord?.state).toBe("stale");
	expect(found.carried).toBe(false);
	expect(found.unread?.read).toBe("history");
	expect(found.unread?.why).toMatch(/^cannot check whether [0-9a-f]{40} only merged the base since [0-9a-f]{40}: /);

	// The walk passing, a status read that fails, here who set the status, leaves it as stale as its diff says too.
	github.down = "/collaborators/";
	const gated = await look();
	expect([gated.status.reviewRecord?.state, gated.carried]).toEqual(["stale", false]);
	expect(gated.unread?.read).toBe("status");
	expect(gated.unread?.why).toMatch(/^cannot read the quest review status that counts for [0-9a-f]{40}: /);
});
