import { describe, expect, test } from "bun:test";

import {
	type DecisionRecord,
	type FindingOutcome,
	type PostedDispute,
	type PostedFinding,
	ROLES,
	type ReviewRun,
	type ReviewUpload,
	decisionKey,
	parseDecisions,
	parseForgeAnswer,
	parseReviews,
	parseWorkerReviews,
} from "../packages/core/src/core";

const A = "a".repeat(40);

const finding: PostedFinding = { path: "src/a.ts", start: 3, end: 4, severity: "high", title: "Leaks" };

const run = (extra: Partial<ReviewRun> = {}, findings = [finding]): ReviewRun => ({
	repository: "acme/widget",
	number: 1,
	head: A,
	base: { ref: "main", sha: "b".repeat(40) },
	outcome: "findings open",
	rounds: [
		{
			harness: "codex",
			model: "gpt-6.2-sol",
			effort: "xhigh",
			seat: "pick",
			session: "s1",
			round: 1,
			score: 6,
			rationale: "Leaks.",
			findings,
		},
	],
	...extra,
});

const refuted = (extra: Partial<FindingOutcome> = {}): FindingOutcome => ({
	repository: "acme/widget",
	number: 1,
	harness: "codex",
	session: "s1",
	round: 1,
	finding: 1,
	outcome: "refuted",
	reason: "Binding ruling.",
	...extra,
});

const dispute = {
	roundId: "codex:s1:1",
	finding: 1,
	path: "src/a.ts",
	start: 3,
	end: 4,
	title: "Leaks",
	body: "It leaks.",
	writer: { refutation: "It does not.", reviewerReply: "It does." },
	peer: { harness: "claude", model: "claude-opus-5-5", effort: "high", session: "c1", refutation: "It is freed." },
	ruling: {
		harness: "claude",
		model: "claude-fable-5-2",
		effort: "high",
		session: "t1",
		verdict: "uphold",
		irreversible: true,
		reason: "Nothing frees it on the error path.",
	},
} satisfies PostedDispute;

const calibrated: Partial<ReviewRun> = {
	level: "L",
	disputes: [dispute],
	rulesVersion: "abc123",
};

const upload = (runs: ReviewRun[], outcomes: FindingOutcome[] = []): ReviewUpload => ({
	repositoryId: 7,
	runs,
	outcomes,
});

test("a review post carries one repository's ID for all its runs, which the legacy Worker's body omits", () => {
	const { repositoryId: _, ...worker } = upload([run()]);
	expect(() => parseReviews(worker)).toThrow(/repository ID/);
	expect(parseWorkerReviews(worker)).toEqual(worker);
	expect(() => parseWorkerReviews(upload([run()]))).toThrow(/unknown field repositoryId/);
	expect(() => parseReviews(upload([run(), { ...run(), repository: "acme/other" }]))).toThrow(
		/more than one repository/,
	);
});

describe("parseReviews calibration fields", () => {
	test("a run without them parses as it was posted, never gaining keys", () => {
		const post = upload([run()]);
		const parsed = parseReviews(post);
		expect(parsed).toEqual(post);
		expect(Object.keys(parsed.runs[0]!)).not.toContain("level");
		expect(parsed.runs[0]).not.toHaveProperty("checkpoint");
		expect(Object.keys(parsed.runs[0]!.rounds[0]!)).not.toContain("notes");
		expect(Object.keys(parsed.runs[0]!.rounds[0]!.findings[0]!)).not.toContain("body");
	});

	test("a run with every one keeps them", () => {
		const post = upload([
			{
				...run(calibrated, [{ ...finding, body: "Full text." }]),
				rounds: [
					{
						...run().rounds[0]!,
						findings: [{ ...finding, body: "Full text." }],
						notes: [{ ...finding, severity: "low" }],
					},
				],
			},
		]);
		expect(parseReviews(post)).toEqual(post);
	});

	test("a dispute holds a writer's or a peer's refutation, or both, and a ruling only on a peer's", () => {
		const { writer, peer, ruling } = dispute;
		for (const each of [
			{ ...dispute, peer: null, ruling: null },
			{ ...dispute, writer: null },
			{ ...dispute, writer: null, ruling: null },
			{ ...dispute, peer: { ...peer, session: null }, ruling: { ...ruling, verdict: "dismiss" as const } },
		]) {
			const post = upload([run({ disputes: [each] })]);
			expect(parseReviews(post)).toEqual(post);
		}
		expect(() =>
			parseReviews(upload([run({ disputes: [{ ...dispute, writer: null, peer: null, ruling: null }] })])),
		).toThrow("names no refutation");
		expect(() => parseReviews(upload([run({ disputes: [{ ...dispute, writer, peer: null }] })]))).toThrow(
			"no peer refutation",
		);
	});

	test("a run refuses an escalation field", () => {
		const escalation = { cohort: "c", arm: "B", startingLevel: "XS", escalatedLevel: null };
		expect(() => parseReviews(upload([run({ escalation } as never)]))).toThrow("unknown field escalation");
	});

	const bad: [string, Partial<ReviewRun>][] = [
		["level above the ladder", { level: "XXXL" as never }],
		["lowercase level", { level: "xs" as never }],
		["numeric level", { level: 3 as never }],
		["null level", { level: null as never }],
		["empty rules version", { rulesVersion: "" }],
		["null rules version", { rulesVersion: null as never }],
		["disputes not a list", { disputes: {} as never }],
		["dispute with an extra field", { disputes: [{ ...dispute, extra: 1 } as never] }],
		["dispute with a malformed round id", { disputes: [{ ...dispute, roundId: "codex:s1" }] }],
		["dispute with a round id lacking a round number", { disputes: [{ ...dispute, roundId: "codex:s1:0" }] }],
		[
			"dispute with an empty writer refutation",
			{ disputes: [{ ...dispute, writer: { ...dispute.writer, refutation: "" } }] },
		],
		["dispute whose lines are not a range", { disputes: [{ ...dispute, start: 5, end: 4 }] }],
		["dispute with a missing reply", { disputes: [{ ...dispute, writer: { refutation: "No." } } as never] }],
		["dispute missing its peer", { disputes: [{ ...dispute, peer: undefined } as never] }],
		[
			"dispute with an empty peer refutation",
			{ disputes: [{ ...dispute, peer: { ...dispute.peer, refutation: "" } }] },
		],
		[
			"dispute whose peer harness holds a colon",
			{ disputes: [{ ...dispute, peer: { ...dispute.peer, harness: "a:b" } }] },
		],
		["dispute with an extra peer field", { disputes: [{ ...dispute, peer: { ...dispute.peer, x: 1 } } as never] }],
		[
			"ruling with an unknown verdict",
			{ disputes: [{ ...dispute, ruling: { ...dispute.ruling, verdict: "agree" as never } }] },
		],
		[
			"ruling whose irreversibility is not a flag",
			{ disputes: [{ ...dispute, ruling: { ...dispute.ruling, irreversible: "no" as never } }] },
		],
		[
			"ruling without its tiebreaker's session",
			{ disputes: [{ ...dispute, ruling: { ...dispute.ruling, session: null as never } }] },
		],
		["ruling without a reason", { disputes: [{ ...dispute, ruling: { ...dispute.ruling, reason: "" } }] }],
	];
	test.each(bad)("rejects a %s", (_, extra) => {
		expect(() => parseReviews(upload([run(extra)]))).toThrow(/malformed review post/);
	});

	test("rejects an empty finding body, and notes that are not findings", () => {
		const round = run().rounds[0]!;
		expect(() =>
			parseReviews(upload([run({ rounds: [{ ...round, findings: [{ ...finding, body: "" }] }] })])),
		).toThrow("body");
		expect(() => parseReviews(upload([run({ rounds: [{ ...round, notes: {} as never }] })]))).toThrow("notes");
		expect(() => parseReviews(upload([run({ rounds: [{ ...round, notes: [finding] }] })]))).toThrow(
			"not low severity",
		);
		expect(() =>
			parseReviews(upload([run({ rounds: [{ ...round, notes: [{ ...finding, x: 1 } as never] }] })])),
		).toThrow("unknown field");
	});
});

describe("parseReviews passed runs", () => {
	const passed = (findings = [finding], extra: Partial<ReviewRun> = {}) =>
		run({ outcome: "passed", ...extra }, findings);

	test("keep a gating finding only when the same post refutes it", () => {
		expect(() => parseReviews(upload([passed()]))).toThrow("a run with findings did not pass");
		expect(parseReviews(upload([passed()], [refuted()])).runs[0]!.rounds[0]!.findings).toEqual([finding]);
	});

	test("need every gating finding refuted, matched to its place in its round", () => {
		const two = [finding, { ...finding, title: "Also leaks" }];
		expect(() => parseReviews(upload([passed(two)], [refuted()]))).toThrow("did not pass");
		expect(() => parseReviews(upload([passed(two)], [refuted({ finding: 2 })]))).toThrow("did not pass");
		expect(parseReviews(upload([passed(two)], [refuted(), refuted({ finding: 2 })]))).toBeTruthy();
	});

	test("are not satisfied by another finding's, round's, PR's, or kind of outcome", () => {
		for (const other of [
			refuted({ outcome: "fixed" }),
			refuted({ outcome: "deferred" }),
			refuted({ round: 2 }),
			refuted({ session: "s2" }),
			refuted({ harness: "claude" }),
			refuted({ number: 2 }),
			refuted({ repository: "acme/other" }),
		])
			expect(() => parseReviews(upload([passed()], [other]))).toThrow("did not pass");
	});

	test("ignore a shadow seat's findings and a round's notes", () => {
		const round = run().rounds[0]!;
		const rounds = [
			{
				...round,
				score: 10,
				rationale: "Clean.",
				findings: [],
				notes: [{ ...finding, severity: "low" as const }],
			},
			{ ...round, seat: "shadow" as const, session: "s2" },
		];
		expect(parseReviews(upload([passed([], { rounds })]))).toBeTruthy();
	});

	test("leave other outcomes free to hold findings", () => {
		expect(parseReviews(upload([run()]))).toBeTruthy();
		expect(parseReviews(upload([run({ outcome: "findings accepted" })]))).toBeTruthy();
	});
});

test("auditing is a session role", () => {
	expect(ROLES).toContain("auditing");
});

const seat = { harness: "codex", model: "gpt-6.2-astra", effort: "high" };

const decision = (extra: Partial<DecisionRecord> = {}): DecisionRecord => ({
	repository: "acme/widget",
	number: 7,
	session: "s1",
	index: 1,
	at: "2026-11-28T10:00:00.000Z",
	title: "Split the schema",
	actor: { role: "implementing", ...seat, arm: "B", cohort: "advisor-2026-11" },
	category: "scope",
	surfaced: true,
	recommended: "Split",
	picked: "Split",
	answer: "agreed",
	outcome: "reworked",
	load: { prompts: 2, waiting: 1, answerMs: 4000 },
	disputes: [],
	rulesVersion: "abc123",
	...extra,
});

const ruling = {
	roundId: "codex:s1:2",
	finding: 3,
	reviewer: { harness: "claude", model: "claude-opus-5-5", effort: "xhigh" },
	writer: seat,
	ruledBy: "level",
	sidedWith: "writer",
} as const;

describe("parseDecisions", () => {
	test("keeps valid decisions, asked, unasked, and disputed", () => {
		const post = {
			decisions: [
				decision(),
				decision({
					index: 2,
					actor: { role: "coordinating", ...seat, arm: null, cohort: null },
					surfaced: false,
					recommended: null,
					picked: null,
					answer: null,
					outcome: null,
					load: { prompts: 0, waiting: 0, answerMs: null },
				}),
				decision({ index: 3, category: "review-dispute", disputes: [ruling], outcome: "reworked" }),
			],
		};
		expect(parseDecisions(post)).toEqual(post);
		expect(new Set(post.decisions.map(decisionKey)).size).toBe(3);
	});

	test("keys an asked and an unasked decision of one index apart, and takes one without outcome or disputes", () => {
		const { outcome: _, disputes: __, ...asked } = decision();
		const unasked = {
			...asked,
			surfaced: false,
			recommended: null,
			picked: null,
			answer: null,
			load: { prompts: 0, waiting: 0, answerMs: null },
		};
		const post = { decisions: [asked, unasked] };
		expect(parseDecisions(post)).toEqual(post);
		expect(new Set(post.decisions.map(decisionKey)).size).toBe(2);
		expect(() => parseDecisions({ decisions: [asked, { ...asked, outcome: null }] })).toThrow(/twice/);
	});

	const bad: [string, unknown][] = [
		["an unknown category", decision({ category: "vibes" as never })],
		["an unknown outcome", decision({ outcome: "shrugged" as never })],
		["an unknown answer", decision({ answer: "shrugged" as never })],
		["an answer kept as the outcome", decision({ outcome: "agreed" as never })],
		["an unknown role", decision({ actor: { ...decision().actor, role: "babysitting" as never } })],
		["an extra field", { ...decision(), extra: 1 }],
		["a missing rules version", { ...decision(), rulesVersion: undefined }],
		["an empty rules version", decision({ rulesVersion: "" })],
		["a malformed repository", decision({ repository: "Acme/Widget" })],
		["an index of zero", decision({ index: 0 })],
		["a fractional prompt count", decision({ load: { prompts: 1.5, waiting: 0, answerMs: 1 } })],
		["a negative answer time", decision({ load: { prompts: 1, waiting: 0, answerMs: -1 } })],
		["a malformed instant", decision({ at: "yesterday" })],
		[
			"an unasked decision with an answer time",
			decision({ surfaced: false, recommended: null, picked: null, answer: null }),
		],
		[
			"an unasked decision a person agreed with",
			decision({
				surfaced: false,
				recommended: null,
				picked: null,
				outcome: null,
				load: { prompts: 0, waiting: 0, answerMs: null },
			}),
		],
		["a dispute category with no ruling", decision({ category: "review-dispute" })],
		["a ruling on another category", decision({ disputes: [ruling] })],
		[
			"a ruling by nobody",
			decision({ category: "review-dispute", disputes: [{ ...ruling, ruledBy: "coin" } as never] }),
		],
		[
			"a ruling for neither side",
			decision({ category: "review-dispute", disputes: [{ ...ruling, sidedWith: "both" } as never] }),
		],
		[
			"a ruling with a malformed round",
			decision({ category: "review-dispute", disputes: [{ ...ruling, roundId: "s2" }] }),
		],
	];
	test.each(bad)("rejects %s", (_, record) => {
		expect(() => parseDecisions({ decisions: [record] })).toThrow(/malformed decision post/);
	});

	test("rejects a decision sent twice, or a post that is not a list of them", () => {
		expect(() => parseDecisions({ decisions: [decision(), decision({ title: "Again" })] })).toThrow("twice");
		expect(() => parseDecisions({ decisions: {} })).toThrow("no decision list");
		expect(() => parseDecisions({ decisions: [], extra: 1 })).toThrow("unknown field");
		expect(parseDecisions({ decisions: [] })).toEqual({ decisions: [] });
	});
});

test("both receivers and forge reads preserve review checkpoints", () => {
	const checkpoint = {
		round: 3,
		locked: false,
		remaining: 1,
		afkUnlocked: true,
		scores: { pick: 6 },
		answered: ["codex:s:1", "claude:a:b:65535"],
	};
	const post = upload([run({ checkpoint })]);
	const { runs, outcomes } = post;
	const worker = { runs, outcomes };
	expect(parseWorkerReviews(worker)).toEqual(worker);
	const answer = { asOf: null, value: { pulls: [{ number: 1, ...worker }], next: null } };
	expect(parseForgeAnswer("reviews", answer)).toEqual(answer);
	expect(parseReviews(post)).toEqual(post);
	const forge = (runs: unknown[]) =>
		parseForgeAnswer("reviews", { asOf: null, value: { pulls: [{ number: 1, runs, outcomes }], next: null } });
	const rejectUpload = (runs: unknown[]) => {
		expect(() => parseReviews({ ...post, runs })).toThrow("checkpoint");
		expect(() => parseWorkerReviews({ runs, outcomes })).toThrow("checkpoint");
	};
	for (const extra of [
		{ round: 0 },
		{ round: Number.MAX_SAFE_INTEGER - 1 },
		{ remaining: 3 },
		{ answered: null },
		{ answered: "codex:s:1" },
		{ answered: [42] },
		{ answered: ["codex:s:1", "codex:s:1"] },
		{ answered: ["codex::1"] },
		{ answered: ["s:1"] },
		{ answered: ["codex:s:0"] },
		{ answered: ["codex:s x:1"] },
		{ answered: ["codex:s\0x:1"] },
		{ answered: ["codex:s:65536"] },
		{ locked: true },
		{ afkUnlocked: 1 },
		{ scores: { pick: 11 } },
		{ scores: { third: -1 } },
	]) {
		const invalid = [{ ...run(), checkpoint: { ...checkpoint, ...extra } }];
		expect(() => forge(invalid)).toThrow("checkpoint");
		rejectUpload(invalid);
	}
	for (const extra of [{ scores: { ...checkpoint.scores, future: 5 } }, { unknown: 1 }]) {
		const extended = [{ ...run(), checkpoint: { ...checkpoint, ...extra } }];
		expect(forge(extended)).toEqual(answer);
		rejectUpload(extended);
	}
});

test("moved acceptance shares the interim status and only the reviewed head holds a checkpoint", () => {
	const checkpoint = {
		round: 1,
		locked: true,
		remaining: 0,
		afkUnlocked: false,
		scores: { pick: 6 },
	};
	const status = "SC_moved";
	const reviewed = run({ checkpoint, status, outcome: "findings accepted" });
	const carry: ReviewRun = {
		repository: reviewed.repository,
		number: reviewed.number,
		head: "c".repeat(40),
		base: { ref: "main", sha: "d".repeat(40) },
		outcome: "findings accepted",
		status,
		rounds: [],
		carried: { from: reviewed.head, reason: "trivial change" },
	};
	const post = upload([reviewed, carry]);
	const worker = { runs: post.runs, outcomes: post.outcomes };
	expect(parseReviews(post)).toEqual(post);
	expect(parseWorkerReviews(worker)).toEqual(worker);
	for (const runs of [
		[run({ checkpoint: { ...checkpoint, answered: ["codex:s:1"] }, outcome: "findings accepted" }), carry],
		[{ ...reviewed, status: "" }, carry],
		[
			{
				...reviewed,
				checkpoint: {
					...checkpoint,
					answered: reviewed.rounds.map((r) => `${r.harness}:${r.session}:${r.round}`),
				},
			},
			carry,
		],
		[reviewed, { ...carry, checkpoint }],
	]) {
		expect(() => parseReviews({ ...post, runs })).toThrow(/status|checkpoint/);
		expect(() => parseWorkerReviews({ ...worker, runs })).toThrow(/status|checkpoint/);
	}
});
