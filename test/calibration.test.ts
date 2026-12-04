import { describe, expect, test } from "bun:test";

import {
	type AuditRecord,
	type DecisionRecord,
	type FindingOutcome,
	type PostedFinding,
	LEVELS,
	ROLES,
	type ReviewRun,
	type ReviewUpload,
	auditKey,
	decisionKey,
	parseAudits,
	parseDecisions,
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
	risk: { tier: "high", reason: "Auth.", classified: "high", classifier: null, riskFile: "none" },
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
	refutation: "It does not.",
	reviewerReply: "It does.",
};

const calibrated: Partial<ReviewRun> = {
	level: "L",
	disputes: [dispute],
	rulesVersion: "abc123",
	escalation: { cohort: "levels-2026-11", arm: "A", startingLevel: "M", escalatedLevel: "L" },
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
		for (const escalation of [
			{ cohort: "c", arm: "B", startingLevel: "XXS", escalatedLevel: null },
			{ cohort: "c", arm: "A", startingLevel: "XL", escalatedLevel: "XXL" },
		] as const) {
			const post = upload([run({ escalation })]);
			expect(parseReviews(post)).toEqual(post);
		}
	});

	test("Arm A steps up exactly one level from any start below the ceiling, across all seven", () => {
		for (const [i, startingLevel] of LEVELS.slice(0, -1).entries()) {
			const escalation = { cohort: "c", arm: "A", startingLevel, escalatedLevel: LEVELS[i + 1]! } as const;
			expect(parseReviews(upload([run({ escalation })])).runs[0]!.escalation).toEqual(escalation);
			const skipped = { ...escalation, escalatedLevel: LEVELS[i + 2] ?? startingLevel };
			expect(() => parseReviews(upload([run({ escalation: skipped })]))).toThrow("does not follow its arm");
		}
		expect(LEVELS).toEqual(["XXS", "XS", "S", "M", "L", "XL", "XXL"]);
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
		["dispute with an empty refutation", { disputes: [{ ...dispute, refutation: "" }] }],
		["dispute whose lines are not a range", { disputes: [{ ...dispute, start: 5, end: 4 }] }],
		["dispute with a missing reply", { disputes: [{ ...dispute, reviewerReply: undefined } as never] }],
		[
			"escalation with an unknown arm",
			{ escalation: { cohort: "c", arm: "C" as never, startingLevel: "XS", escalatedLevel: "S" } },
		],
		[
			"escalation that steps down",
			{ escalation: { cohort: "c", arm: "A", startingLevel: "M", escalatedLevel: "M" } },
		],
		[
			"Arm A escalation that jumps levels",
			{ escalation: { cohort: "c", arm: "A", startingLevel: "XS", escalatedLevel: "M" } },
		],
		[
			"Arm A escalation that never stepped up",
			{ escalation: { cohort: "c", arm: "A", startingLevel: "XS", escalatedLevel: null } },
		],
		[
			"Arm B escalation that stepped up",
			{ escalation: { cohort: "c", arm: "B", startingLevel: "XS", escalatedLevel: "S" } },
		],
		[
			"escalation from the ceiling",
			{ escalation: { cohort: "c", arm: "B", startingLevel: "XXL", escalatedLevel: null } },
		],
		[
			"escalation past the ladder",
			{ escalation: { cohort: "c", arm: "A", startingLevel: "XXL", escalatedLevel: "XXXL" as never } },
		],
		[
			"escalation with an extra field",
			{ escalation: { cohort: "c", arm: "A", startingLevel: "XS", escalatedLevel: "S", x: 1 } as never },
		],
		[
			"escalation without a cohort",
			{ escalation: { cohort: "", arm: "A", startingLevel: "XS", escalatedLevel: "S" } },
		],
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

const audit = (extra: Partial<AuditRecord> = {}): AuditRecord => ({
	repository: "acme/widget",
	number: 7,
	mergeSha: A,
	at: "2026-11-28T12:00:00.000Z",
	auditor: seat,
	session: "a1",
	fellBack: false,
	evidenceComplete: true,
	bundle: {
		blinded: true,
		labels: [
			{ label: "Seat A", harness: "claude", model: "claude-opus-5-5", effort: "xhigh", arm: null, cohort: null },
			{
				label: "Writer",
				harness: "claude",
				model: "claude-sonnet-5-5",
				effort: "high",
				arm: "B",
				cohort: "advisor-2026-11",
			},
		],
	},
	rulesVersion: "abc123",
	auditPromptVersion: "v1",
	plan: 8,
	decisions: [
		{
			title: "Split the schema",
			actor: { role: "implementing", ...seat, arm: null, cohort: null },
			score: 9,
			surfaced: false,
			pressured: false,
			shouldHaveAsked: true,
		},
	],
	findings: [{ roundId: "codex:s1:1", finding: 1, seat, level: "S", score: 7, severity: "noise" }],
	missedFindings: [
		{ path: "src/a.ts", start: null, end: null, severity: "medium", title: "Leak", body: "It leaks." },
	],
	recommendations: [{ path: null, title: "Split it", body: "Smaller." }],
	overall: 8,
	flagForCalibration: false,
	...extra,
});

describe("parseAudits", () => {
	test("keeps valid audits, with and without a plan or evidence", () => {
		const post = {
			audits: [
				audit(),
				audit({
					auditor: { ...seat, effort: "medium" },
					plan: null,
					evidenceComplete: false,
					decisions: [],
					findings: [],
					missedFindings: [],
					recommendations: [],
					overall: 0,
					flagForCalibration: true,
				}),
			],
		};
		expect(parseAudits(post)).toEqual(post);
		expect(new Set(post.audits.map(auditKey)).size).toBe(2);
	});

	const bad: [string, unknown][] = [
		["a plan score of 11", audit({ plan: 11 })],
		["a fractional plan score", audit({ plan: 7.5 })],
		["a negative overall score", audit({ overall: -1 })],
		["a missing evidenceComplete", { ...audit(), evidenceComplete: undefined }],
		["a non-boolean evidenceComplete", { ...audit(), evidenceComplete: "yes" }],
		["an extra field", { ...audit(), extra: 1 }],
		["a short merge SHA", audit({ mergeSha: "abc" })],
		["an uppercase merge SHA", audit({ mergeSha: "A".repeat(40) })],
		["an empty prompt version", audit({ auditPromptVersion: "" })],
		["a decision score of 11", audit({ decisions: [{ ...audit().decisions[0]!, score: 11 }] })],
		[
			"a decision with an unknown role",
			audit({
				decisions: [
					{ ...audit().decisions[0]!, actor: { ...audit().decisions[0]!.actor, role: "x" as never } },
				],
			}),
		],
		["a finding score of 11", audit({ findings: [{ ...audit().findings[0]!, score: 11 }] })],
		[
			"a finding severity of critical",
			audit({ findings: [{ ...audit().findings[0]!, severity: "critical" as never }] }),
		],
		["a finding level of 7", audit({ findings: [{ ...audit().findings[0]!, level: 7 as never }] })],
		["a finding with a malformed round", audit({ findings: [{ ...audit().findings[0]!, roundId: "x" }] })],
		["a finding rated twice", audit({ findings: [audit().findings[0]!, audit().findings[0]!] })],
		[
			"a missed finding of severity noise",
			audit({ missedFindings: [{ ...audit().missedFindings[0]!, severity: "noise" as never }] }),
		],
		["a missed finding without a body", audit({ missedFindings: [{ ...audit().missedFindings[0]!, body: "" }] })],
		[
			"a missed finding with one line bound",
			audit({ missedFindings: [{ ...audit().missedFindings[0]!, start: 4 }] }),
		],
		[
			"a recommendation with an extra field",
			audit({ recommendations: [{ ...audit().recommendations[0]!, x: 1 } as never] }),
		],
		[
			"a bundle labelling twice",
			audit({ bundle: { blinded: true, labels: [audit().bundle.labels[0]!, audit().bundle.labels[0]!] } }),
		],
		["an unblinded flag that is not a boolean", audit({ bundle: { blinded: 1 as never, labels: [] } })],
		["decisions that are not a list", audit({ decisions: {} as never })],
	];
	test.each(bad)("rejects %s", (_, record) => {
		expect(() => parseAudits({ audits: [record] })).toThrow(/malformed audit post/);
	});

	test("rejects the same auditor twice on one merge, but not another auditor or effort", () => {
		expect(() => parseAudits({ audits: [audit(), audit({ session: "a2" })] })).toThrow("twice");
		expect(
			parseAudits({ audits: [audit(), audit({ auditor: { ...seat, model: "gemini-4-neon" } })] }).audits,
		).toHaveLength(2);
		expect(() => parseAudits({ audits: {} })).toThrow("no audit list");
	});
});
