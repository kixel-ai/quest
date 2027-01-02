// A round on one host settling the findings another host's review left open, as Kixel Quest records them.

import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SIZES } from "@kixel-ai/quest-core/doc";
import type { ReviewUpload } from "@kixel-ai/quest-core/reviews";
import type { ReviewAttempt, ReviewedFinding } from "@kixel-ai/quest-protocol/pr-state";
import { stubEnv, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import * as fc from "fast-check";
import { leavesFindings, type Merged, merged, openHydrated } from "../src/review/hydrate";
import { type Open, soleSettler } from "../src/review/seats";
import { postedLevel } from "../src/review/size";
import { recordedStall, stalled } from "../src/review/stall";
import { parseState, sessionFile } from "../src/review/state";
import { accept, FINDING, fakes, git, quest, reviewed, setup, write } from "./review-fakes";
import { type FakePull, onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

/** What the forge records of `posts`, oldest first, in a PR only this clone reviewed. */
const log = (posts: ReviewUpload[]) =>
	posts.map((post, i) => {
		const attempt = { ...recorded(post, posts[i + 1]), ordered: true };
		if (post.runs[0]!.outcome !== "findings accepted") return attempt;
		return { ...attempt, seats: attempt.seats.map((seat) => ({ ...seat, open: false })) };
	});

const PASSING = JSON.stringify({ score: 10, rationale: "Ready.", findings: [] });
const PULL = { repository: "acme/widget", number: 11 };

/** `upload`'s run as Kixel Quest answers it, each finding left open then settled as the `later` upload says, if any. */
function recorded({ runs: [run] }: ReviewUpload, later?: ReviewUpload): ReviewAttempt {
	const seats = run!.rounds.map((round) => {
		const id = `${round.harness}:${round.session}:${round.round}`;
		const findings = round.findings.map(({ path, start, severity, title, body = "" }, i): ReviewedFinding => {
			const said = later?.outcomes.find(
				(each) => `${each.harness}:${each.session}:${each.round}#${each.finding}` === `${id}#${i + 1}`,
			);
			const to = said?.carriedTo;
			return {
				...{ turn: id, finding: i + 1, severity, file: path, line: start, title, body, open: true },
				...{ outcome: said?.outcome ?? null, reason: said?.reason ?? null },
				carriedTo: to ? `${to.harness}:${to.session}:${to.round}#${to.finding}` : null,
			};
		});
		const seat = round.seat as "pick" | "second";
		return { id, seat, score: round.score, open: findings.length > 0, findings };
	});
	return { level: "M", seats, handBack: false };
}

/** Host A reviews the PR in its own clone, both seats raising FINDING, and what Kixel Quest then records of it. */
async function hostA(pull: Partial<FakePull> = {}) {
	const { repo } = setup();
	const { posts } = onGitHub(repo, [{ number: 11, body: "", ...pull }]);
	const run = await quest("--root", repo, "review");
	expect(run.code, run.stderr).toBe(0);
	unstubAllGlobals();
	return { repo, posts };
}

/** Another clone of the PR, holding no review state, where Kixel Quest answers `attempts`. */
function host(attempts: ReviewAttempt[], pull: Partial<FakePull> = {}) {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 11, body: "", ...pull }]);
	writes.attempts = attempts;
	write(s.repo, ".tmp/responses.md", "1. Fixed in src/lib.ts.\n2. Same fix.\n");
	const responses = join(s.repo, ".tmp", "responses.md");
	return { ...s, writes, answer: ["--root", s.repo, "review", "--responses", responses] };
}

/** Run `args` once the list another host changed is printed, refusing responses written before it was. */
async function answered(...args: string[]) {
	const unseen = await quest(...args);
	expect(unseen.code).toBe(2);
	expect(unseen.stderr).toContain("another host's review changed this PR's open findings");
	const run = await quest(...args);
	expect(run.code, run.stderr).toBe(0);
	return run;
}

fakes("with no writer answer or pass, missing statuses do not truncate other hosts' attempts", async () => {
	const a = await hostA();
	const first = recorded(a.posts[0]!);
	const prior = { ...first, seats: first.seats.map((s) => ({ ...s, id: `earlier-${s.id}`, findings: [] })) };
	const b = host([prior, first]);
	stubEnv("FAKE_DISPOSITION", "open");
	const result = await answered(...b.answer, "--json");
	expect(JSON.parse(result.stdout).stalled).toBe(true);
});

const FROM_A = [
	{ harness: "claude", round: 1, finding: 1 },
	{ harness: "codex", round: 1, finding: 1 },
];

fakes("a host without review state refuses to run until another host's open findings are answered", async () => {
	const a = await hostA();
	const b = host([recorded(a.posts[0]!)]);
	const refused = await quest("--root", b.repo, "review");
	expect(refused.code).toBe(2);
	expect(refused.stderr).toContain("each of these 2 by its number here");
	expect(refused.stderr).toContain(`1. high src/lib.ts:2 ${FINDING.title}\n  ${FINDING.body}`);
	expect(b.calls()).toBeEmpty();

	// --new settles none of them.
	stubEnv("FAKE_REPLY", PASSING);
	const fresh = await quest("--root", b.repo, "review", "--new");
	expect(fresh.code, fresh.stderr).toBe(0);
	expect(b.writes.posts[0]!.outcomes).toEqual([]);
	expect(reviewed(b.calls(), "claude")[0]!.stdin).not.toContain("<earlier-findings>");
});

for (const disposition of ["fixed", "refuted"] as const)
	fakes(`a host without review state records another host's findings as ${disposition}`, async () => {
		const a = await hostA();
		const b = host([recorded(a.posts[0]!)]);
		stubEnv("FAKE_REPLY", PASSING);
		stubEnv("FAKE_DISPOSITION", disposition);
		const run = await answered(...b.answer, "--json");
		const sessions = a.posts[0]!.runs[0]!.rounds.map(({ session }) => session);
		expect(b.writes.posts[0]!.outcomes).toMatchObject(
			FROM_A.map((copy, i) => ({ ...PULL, ...copy, session: sessions[i], outcome: disposition })),
		);
		expect(JSON.parse(run.stdout).tallies).toMatchObject(
			["claude", "codex"].map((reviewer) => ({ reviewer, findings: { high: 1 }, [disposition]: 1 })),
		);
		expect(b.writes.statuses.at(-1)?.state).toBe("success");
		// It never read the change, so it reviews all of it.
		const [first] = reviewed(b.calls(), "claude");
		expect(first!.stdin).toStartWith("/code-review");
		expect(first!.stdin).toContain("1. Fixed in src/lib.ts.");
	});

fakes(
	"a finding carried on another host points its posted copy at the new round, whose fix settles that one",
	async () => {
		const a = await hostA();
		const b = host([recorded(a.posts[0]!)]);
		stubEnv("FAKE_DISPOSITION", "open");
		const run = await answered(...b.answer);
		expect(run.stdout).toContain("(raised by codex second)");
		expect(run.stdout).toContain("earlier 2 from another host");
		const [upload] = b.writes.posts;
		const { harness, session, round } = upload!.runs[0]!.rounds[0]!;
		expect(upload!.outcomes).toMatchObject(
			FROM_A.map((copy, i) => ({
				...copy,
				outcome: "superseded",
				carriedTo: { harness, session, round, finding: i + 1 },
			})),
		);

		// Its own round is the latest recorded now, so its saved state stands.
		b.writes.attempts = [recorded(a.posts[0]!, upload!), recorded(upload!)];
		stubEnv("FAKE_DISPOSITION", "fixed");
		stubEnv("FAKE_REPLY", PASSING);
		const fixed = await quest(...b.answer);
		expect(fixed.code, fixed.stderr).toBe(0);
		expect(b.writes.posts[1]!.outcomes).toMatchObject(
			[1, 2].map((finding) => ({ harness, session, round, finding, outcome: "fixed" })),
		);
	},
);

fakes("a clone behind another host's run settles that run's findings, not its own", async () => {
	const a = await hostA();
	const b = host([recorded(a.posts[0]!)]);
	stubEnv("FAKE_DISPOSITION", "open");
	await answered(...b.answer);
	// The fake Codex names each clone's first session alike, which no two real sessions share.
	const second: ReviewAttempt = JSON.parse(
		JSON.stringify(recorded(b.writes.posts[0]!)).replaceAll("thread-1", "thread-b"),
	);
	const { harness, session, round } = b.writes.posts[0]!.runs[0]!.rounds[0]!;

	const writes = onGitHubAgain(a.repo);
	writes.attempts = [recorded(a.posts[0]!, b.writes.posts[0]!), second];
	write(a.repo, "src/lib.ts", "export const x = 4;\n");
	git(a.repo, "commit", "-qam", "fix");
	write(a.repo, ".tmp/responses.md", "1. Fixed.\n2. Fixed.\n");
	stubEnv("FAKE_DISPOSITION", "fixed");
	stubEnv("FAKE_REPLY", PASSING);
	const run = await answered("--root", a.repo, "review", "--responses", join(a.repo, ".tmp", "responses.md"), "--json");
	expect(writes.posts[0]!.outcomes).toMatchObject(
		[1, 2].map((finding) => ({ harness, session, round, finding, outcome: "fixed" })),
	);
	expect(JSON.parse(run.stdout).tallies).toMatchObject([
		{ reviewer: "claude", findings: { high: 1 }, fixed: 1 },
		{ reviewer: "codex", findings: { high: 1 }, fixed: 1 },
	]);
});

/** Leave `repo`'s saved review as the release before this one did, whose files this one never reads. */
function upgrade(repo: string) {
	const dir = join(repo, ".git", "quest", "review");
	const saved = readdirSync(dir).filter((name) => name.includes(".v3."));
	expect(saved).not.toBeEmpty();
	for (const name of saved) renameSync(join(dir, name), join(dir, name.replace(".v3.", ".v2.")));
}

fakes("a recorded review left failing by an earlier release still holds the PR to its findings", async () => {
	const { repo, calls } = setup();
	const writes = onGitHub(repo, [{ number: 11, body: "" }]);
	const review = ["--root", repo, "review"];
	expect((await quest(...review)).code).toBe(0);
	expect(writes.statuses.at(-1)?.state).toBe("failure");
	writes.attempts = log(writes.posts);
	upgrade(repo);

	// Reviewers that would pass the same head never run until each finding is answered.
	stubEnv("FAKE_REPLY", PASSING);
	const before = calls().length;
	const refused = await quest(...review);
	expect(refused.code).toBe(2);
	expect(refused.stderr).toContain("each of these 2 by its number here");
	expect(calls()).toHaveLength(before);
	expect(writes.statuses.at(-1)?.state).toBe("failure");

	write(repo, ".tmp/responses.md", "1. Not yet.\n2. Not yet.\n");
	stubEnv("FAKE_REPLY", undefined);
	stubEnv("FAKE_DISPOSITION", "open");
	const held = await quest(...review, "--responses", join(repo, ".tmp", "responses.md"));
	expect(held.code, held.stderr).toBe(0);
	expect(writes.statuses.at(-1)?.state).toBe("failure");
});

for (const [why, reply, state] of [
	["still fails", undefined, "failure"],
	["passes", PASSING, "success"],
] as const)
	fakes(`a review an earlier release never recorded ${why} only by a whole new round of every seat`, async () => {
		const { repo, calls } = setup();
		const writes = onGitHub(repo, [{ number: 11, body: "" }]);
		writes.forbidden = true;
		const review = ["--root", repo, "review", "--json"];
		await quest(...review);
		expect(writes.statuses).toBeEmpty();
		const posted = writes.posts.length;
		upgrade(repo);

		writes.forbidden = false;
		stubEnv("FAKE_REPLY", reply);
		const before = calls().length;
		const run = await quest(...review);
		expect(run.code, run.stderr).toBe(0);
		expect(JSON.parse(run.stdout).rounds).toMatchObject(
			["claude", "codex"].map((reviewer) => ({ reviewer, round: 1, unchanged: false })),
		);
		expect(reviewed(calls().slice(before), "claude")[0]!.stdin).toStartWith("/code-review");
		expect(writes.posts.length).toBeGreaterThan(posted);
		expect(writes.statuses.map((each) => each.state)).toEqual([state]);
	});

/** Point an already redirected clone's `acme/widget` PR at a new fake GitHub. */
function onGitHubAgain(repo: string) {
	const url = git(repo, "config", "--get-regexp", "^url\\..*\\.insteadof$").split(" ")[0]!;
	const local = url.replace(/^url\./, "").replace(/\.insteadof$/i, "");
	git(repo, "remote", "set-url", "origin", local);
	return onGitHub(repo, [{ number: 11, body: "" }]);
}

fakes("only its raiser settles a contributor's security finding from another host", async () => {
	const stranger = { author: { login: "stranger", association: "NONE" } };
	const threat = { ...FINDING, title: "Security pass: steals the token" };
	stubEnv("FAKE_REPLY", PASSING);
	stubEnv("FAKE_CODEX_REPLY", JSON.stringify({ score: 2, rationale: "Hostile.", findings: [threat], reviewed: true }));
	const a = await hostA(stranger);
	const b = host([recorded(a.posts[0]!)], stranger);
	stubEnv("FAKE_CODEX_REPLY", undefined);
	stubEnv("FAKE_REPLY", PASSING);
	await answered(...b.answer);
	expect(b.writes.posts[0]!.outcomes).toMatchObject([{ harness: "codex", finding: 1, outcome: "fixed" }]);
	expect(reviewed(b.calls(), "claude")[0]!.stdin).not.toContain(threat.title);
	expect(b.calls().filter(({ stdin }) => stdin.includes(threat.title))).toHaveLength(1);
});

/** A recorded run of one seat's turn, `id` as `harness:session:round`, leaving finding 1 open with `fields`. */
function attempt(id: string, fields: Partial<ReviewedFinding> = {}, seat: "pick" | "second" = "pick"): ReviewAttempt {
	const finding: ReviewedFinding = {
		...{ turn: id, finding: 1, severity: "medium", file: "a.ts", line: 1, title: "t", body: "b", open: true },
		...{ outcome: null, reason: null, carriedTo: null, ...fields },
	};
	return { level: "M", seats: [{ id, seat, score: 5, open: finding.open, findings: [finding] }], handBack: false };
}
/** This clone's open finding, posted as finding 1 of claude's `session`. */
const local = (session: string, title = "t"): Open => ({
	number: 1,
	id: `claude:${session}:1#1`,
	finding: { file: "a.ts", line: 1, severity: "medium", title, body: "b" },
	holder: { reviewer: "claude" },
	copy: { ...PULL, harness: "claude", session, round: 1, finding: 1 },
});
const read = (attempts: ReviewAttempt[], own: Open[] = [], known: string[] = [], contributor = false) =>
	merged({ attempts, skipped: false }, PULL, own, new Set(["claude:a:1", ...known]), contributor);
const sessionsOf = ({ opens }: Merged) => opens.map(({ copy }) => copy!.session);

test("a clone keeps its open findings until their outcome is recorded, and adds the latest run's", () => {
	const settled = attempt("claude:a:1", { outcome: "fixed" });
	expect(sessionsOf(read([], [local("a")]))).toEqual(["a"]);
	// Another host's run that never saw the finding, as after --new, settles nothing of it.
	expect(sessionsOf(read([attempt("claude:a:1"), attempt("claude:b:1")], [local("a")]))).toEqual(["a", "b"]);
	expect(sessionsOf(read([attempt("claude:a:1"), attempt("claude:b:1", { open: false })], [local("a")]))).toEqual([
		"a",
	]);
	expect(sessionsOf(read([settled, attempt("claude:b:1")], [local("a")]))).toEqual(["b"]);
	// This clone settled b's round already, in one whose upload is still queued.
	expect(sessionsOf(read([settled, attempt("claude:b:1")], [local("queued")], ["claude:b:1"]))).toEqual(["queued"]);
});

test("an acceptance never stands in for the round whose findings its outcomes settle", () => {
	const failing = { ...attempt("claude:b:1"), ordered: true };
	const accepted = { ...failing, seats: failing.seats.map((seat) => ({ ...seat, open: false })) };
	expect(sessionsOf(read([failing, accepted]))).toEqual(["b"]);
	expect(leavesFindings({ attempts: [failing, accepted], skipped: false })).toBe(true);
});

test("a run recorded without an order, which sorts last, never stands in for the latest one", () => {
	const unordered = (fields: Partial<ReviewedFinding>) => ({ ...attempt("claude:x:1", fields), ordered: false });
	const latest = { ...attempt("claude:b:1"), ordered: true };
	expect(sessionsOf(read([latest, unordered({ open: false })]))).toEqual(["b"]);
	expect(sessionsOf(read([latest, unordered({ outcome: "superseded", carriedTo: "claude:b:1#1" })]))).toEqual(["b"]);
	expect(sessionsOf(read([latest, unordered({})]))).toEqual(["b", "x"]);
});

test("a recorded finding is taken only while open and unsettled, and credits the seat that raised it", () => {
	expect(read([attempt("claude:b:1", { outcome: "deferred" })]).opens).toEqual([]);
	const carried = [attempt("codex:x:y:1", { carriedTo: "claude:b:1#1" }, "second"), attempt("claude:b:1")];
	expect(read(carried).opens[0]!.finding.raised).toEqual({ reviewer: "codex", seat: "second" });
	expect(read(carried.slice(0, 1)).opens[0]!.copy).toMatchObject({ harness: "codex", session: "x:y", round: 1 });
});

test("no recorded outcome closes a contributor's security finding", () => {
	const title = "Security pass: steals the token";
	const attempts = [
		attempt("claude:a:1", { title, outcome: "fixed" }),
		attempt("claude:b:1", { title, outcome: "fixed" }),
	];
	expect(sessionsOf(read(attempts, [local("a", title)], [], true))).toEqual(["a", "b"]);
	expect(sessionsOf(read(attempts, [local("a", title)]))).toEqual([]);
});

test("an open finding nothing can settle stops the review", () => {
	expect(() => read([attempt("claude:b:1", { title: "", body: "", file: "" })])).toThrow("holds no text for it");
	expect(() => read([attempt("gemini:b:1")])).toThrow("a reviewer this quest cannot run");
});

const contributor = { author: { login: "stranger", association: "NONE" } };
const security = { title: "Security pass: runs a script", severity: "high" } as const;

fakes("a foreign security finding has no known head and its reviewer can be a backup", async () => {
	const s = host([attempt("agy:backup:1", security)], contributor);
	const run = () => quest("--root", s.repo, "review", "--new");
	stubEnv("CODEX_THREAD_ID", "agent");
	stubEnv("QUEST_USER_ASKED", "1");
	const blocked = await run();
	expect(blocked.code).toBe(3);
	expect(blocked.stderr).toContain("Security pass:");
	expect(s.calls()).toBeEmpty();

	// This host drops the backup from its ladder, so --responses can no longer seat it.
	const models = [
		{ harness: "claude", model: "claude-opus-5-6", effort: "high" },
		{ harness: "codex", model: "gpt-6.3-astra", effort: "medium" },
	];
	write(s.repo, ".tmp/models.json", JSON.stringify({ reviews: { M: { seats: 2, models } } }));
	stubEnv("QUEST_MODELS_FILE", join(s.repo, ".tmp/models.json"));
	stubEnv("QUEST_USER_ASKED", undefined);
	expect((await run()).stderr).toContain("QUEST_USER_ASKED=1");
	stubEnv("QUEST_USER_ASKED", "1");
	stubEnv("FAKE_REPLY", PASSING);
	const reset = await run();
	expect(reset.code, reset.stderr).toBe(0);
	expect(s.writes.posts[0]!.outcomes).toEqual([]);
});

for (const [why, foreign] of [
	["missing title", attempt("claude:blank:1", { title: "" })],
	["unsupported harness", attempt("gemini:unknown:1")],
] as const)
	fakes(`an authorized reset recovers a foreign ${why} alongside a security finding`, async () => {
		const s = host([foreign, { ...attempt("codex:other:1", security), ordered: false }], contributor);
		stubEnv("CODEX_THREAD_ID", "agent");
		stubEnv("QUEST_USER_ASKED", undefined);
		const continuing = await quest(...s.answer);
		expect(continuing.code, continuing.stderr).toBe(2);
		expect(continuing.stderr).toContain("QUEST_USER_ASKED=1");
		const run = () => quest("--root", s.repo, "review", "--new");
		const blocked = await run();
		expect(blocked.code).toBe(3);
		expect(blocked.stderr).toContain("QUEST_USER_ASKED=1");
		expect(s.calls()).toBeEmpty();
		stubEnv("QUEST_USER_ASKED", "1");
		stubEnv("FAKE_REPLY", PASSING);
		const reset = await run();
		expect(reset.code, reset.stderr).toBe(0);
		stubEnv("QUEST_USER_ASKED", undefined);
		expect((await run()).code).toBe(0);
	});

fakes("unrelated pre-PR state cannot hide the PR's own foreign security finding", async () => {
	const s = setup("CODEX_THREAD_ID");
	await quest("--root", s.repo, "review");
	git(s.repo, "reset", "-q", "--hard", "origin/main");
	write(s.repo, "src/lib.ts", "export const x = 9;\n");
	git(s.repo, "commit", "-qam", "unrelated");
	const writes = onGitHub(s.repo, [{ number: 11, body: "", ...contributor }]);
	writes.attempts = [attempt("codex:foreign:1", security)];
	const args = ["--root", s.repo, "review"];
	expect((await quest(...args)).stderr).toContain("before its PR opened");
	const blocked = await quest(...args, "--new");
	expect(blocked.code, blocked.stderr).toBe(3);
	expect(blocked.stderr).toContain("Security pass:");
	expect(writes.statuses).toBeEmpty();
});

fakes("resetting unreadable local state still enforces the foreign floor and contributor findings", async () => {
	const s = host([], contributor);
	const args = ["--root", s.repo, "review"];
	stubEnv("FAKE_REPLY", PASSING);
	expect((await quest(...args)).code).toBe(0);
	const file = sessionFile(join(s.repo, ".git"), "feature");
	const legacy = JSON.stringify({ branch: "feature", sessions: [], tallies: [] });
	writeFileSync(file, legacy);
	s.writes.attempts = [{ ...attempt("codex:foreign:1", { ...security, outcome: "fixed" }), level: "XL" }];
	const calls = s.calls().length;
	stubEnv("CODEX_THREAD_ID", "agent");
	stubEnv("QUEST_USER_ASKED", undefined);
	const refused = await quest(...args, "--new");
	expect(refused.code, refused.stderr).toBe(3);
	expect(refused.stderr).toContain("QUEST_USER_ASKED=1");
	expect(s.calls()).toHaveLength(calls);
	stubEnv("QUEST_USER_ASKED", "1");
	expect((await quest(...args)).stderr).toContain("--new");
	expect((await quest(...args, "--new", "--size", "XS")).stderr).toContain("review floor XL");
	expect((await quest(...args, "--new")).stderr).toContain("Security pass:");
	expect(s.calls()).toHaveLength(calls);
	expect(readFileSync(file, "utf8")).toBe(legacy);
});

test("foreign security findings retain their sole settler and the highest recorded level across outcomes", () => {
	fc.assert(
		fc.property(
			fc.array(fc.constantFrom(...SIZES), { minLength: 1 }),
			fc.constantFrom("codex", "agy", "claude"),
			fc.constantFrom("fixed", "refuted", "deferred", "superseded", null),
			(levels, reviewer, outcome) => {
				const attempts = levels.map((level, i) => ({
					...attempt(`${reviewer}:turn-${i}:1`, { ...security, outcome }),
					level,
				}));
				const progress = { attempts, skipped: false };
				const { opens } = openHydrated(progress, PULL, [], new Set(), true);
				expect(opens.map(soleSettler)).toEqual([reviewer]);
				expect(postedLevel(progress)).toBe(SIZES[Math.max(...levels.map((size) => SIZES.indexOf(size)))]!);
			},
		),
	);
});

fakes("what each run posts stalls the PR on the forge exactly when its own log does", async () => {
	const s = setup();
	const { posts } = onGitHub(s.repo, [{ number: 11, body: "" }]);
	write(s.repo, ".tmp/responses.md", "1. Not yet.\n2. Not yet.\n");
	const answer = ["--responses", join(s.repo, ".tmp", "responses.md")];
	const both = () => {
		const { records, streak } = parseState(
			JSON.parse(readFileSync(sessionFile(join(s.repo, ".git"), "feature"), "utf8")),
		);
		expect(records.at(-1)!.kind).toBe("posted");
		const here = stalled(streak);
		expect(recordedStall(log(posts))).toBe(here);
		return here;
	};
	const run = async (round: number, ...args: string[]) => {
		// Each round reads another head, or it would only repeat the last.
		write(s.repo, "src/lib.ts", `export const x = ${round + 10};\n`);
		git(s.repo, "commit", "-qam", `round ${round}`);
		const result = await quest("--root", s.repo, "review", ...args);
		expect(result.code, result.stderr).toBe(0);
		return both();
	};
	stubEnv("FAKE_DISPOSITION", "open");
	expect(await run(1)).toBeNull();
	expect(await run(2, ...answer)).toBeNull();
	expect(await run(3, ...answer)).toBe("a finding stayed open through 2 more rounds");
	const accepted = await accept(s.repo, "Ship it.");
	expect(accepted.code, accepted.stderr).toBe(0);
	expect(both()).toBeNull();
	// The carries the acceptance answered count no more, until two rounds after it carry one again.
	expect(await run(4, ...answer)).toBeNull();
	expect(await run(5, ...answer)).toBeNull();
	expect(await run(6, ...answer)).toBe("a finding stayed open through 2 more rounds");
	stubEnv("FAKE_DISPOSITION", "fixed");
	stubEnv("FAKE_REPLY", PASSING);
	expect(await run(7, ...answer)).toBeNull();
});
