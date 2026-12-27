import type { parse } from "../../src/endpoints/reviews";
import { bodies, type Canonical, REPOSITORY, REPOSITORY_ID, SIZES, seat, sha, TIERS } from "./shared";

type Body = ReturnType<typeof parse>;

// quest classifies no risk tier, so no run carries one.
type Unsent = "risk";

// The parser refuses a note above low severity. quest classifies no risk tier, and does not emit orchestrator
// acceptances until the server that accepts them is deployed.
type Unemitted =
	| "runs.acceptedBy=orchestrator"
	| "runs.rounds.notes.severity=medium"
	| "runs.rounds.notes.severity=high"
	| `runs.risk.tier=${string}`
	| `runs.risk.classified=${string}`;

export const canonical = [
	{
		repositoryId: REPOSITORY_ID,
		runs: [
			{
				repository: REPOSITORY,
				number: 7,
				head: sha(1),
				base: { ref: "main", sha: sha(2) },
				outcome: "findings accepted",
				acceptedBy: "advisor",
				decisions: [
					{
						path: "a.ts",
						start: 1,
						end: 1,
						title: "Default",
						body: "Choose.",
						seats: ["pick", "second", "third", "shadow"],
					},
				],
				rounds: [
					{
						...seat,
						seat: "pick",
						session: "r1",
						round: 1,
						score: 8,
						rationale: "Ready.",
						findings: [{ path: "a.ts", start: 1, end: 2, severity: "high", title: "A bug", body: "Details." }],
						notes: [{ path: "b.ts", start: null, end: null, severity: "low", title: "A nit", body: "Nit." }],
					},
				],
				level: "M",
				askFirst: ["pivot"],
				disputes: [
					{
						roundId: "claude:r1:1",
						finding: 1,
						path: "a.ts",
						start: 1,
						end: 2,
						title: "A bug",
						body: "Details.",
						writer: { refutation: "Not a bug.", reviewerReply: "It is." },
						peer: { ...seat, session: "p1", refutation: "Agreed, not a bug." },
						ruling: {
							...seat,
							session: "t1",
							verdict: "uphold",
							irreversible: false,
							closed: false,
							reason: "Real.",
						},
					},
				],
				rulesVersion: "v0.37.0",
				diffDigest: "a".repeat(64),
				rulesDigest: "b".repeat(64),
				order: 42,
				authorAccess: "write",
				changedCodeowners: false,
				changedGithub: false,
				changedRules: true,
				checkpoint: {
					round: 3,
					locked: true,
					remaining: 0,
					afkUnlocked: false,
					answered: ["claude:prior:1"],
					scores: { pick: 8, second: 7, third: 6 },
				},
				unneeded: seat,
				status: "SC_kwDOA",
				coveredStatuses: ["SC_previous"],
			},
		],
		outcomes: [
			{
				repository: REPOSITORY,
				number: 7,
				harness: "claude",
				session: "previous",
				round: 1,
				finding: 1,
				outcome: "superseded",
				reason: "Still open.",
				carriedTo: { harness: "claude", session: "r1", round: 1, finding: 1 },
			},
		],
	},
	// An older quest's low run: only a run its tier marks low passes with no local reviewer.
	{
		repositoryId: REPOSITORY_ID,
		runs: [
			{
				repository: REPOSITORY,
				number: 8,
				head: sha(3),
				base: { ref: "main", sha: sha(2) },
				risk: { tier: "low", reason: "docs", classified: "low", classifier: null, riskFile: null },
				outcome: "passed with no local reviewer",
				rounds: [
					{
						...seat,
						seat: "shadow",
						session: "r2",
						round: 1,
						score: null,
						rationale: null,
						findings: [{ path: "a.ts", start: null, end: null, severity: "medium", title: "A gap" }],
					},
				],
			},
		],
		outcomes: [],
	},
	// Its own body, so the outcome variants, which reach every run in the first, never open a carried run's findings.
	{
		repositoryId: REPOSITORY_ID,
		runs: [
			{
				repository: REPOSITORY,
				number: 7,
				head: sha(4),
				base: { ref: "main", sha: sha(2) },
				outcome: "findings accepted",
				rounds: [],
				carried: { from: sha(1), reason: "a typo" },
				rulesVersion: "v0.37.0",
				order: 43,
				status: "SC_kwDOB",
			},
		],
		outcomes: [
			{
				repository: REPOSITORY,
				number: 7,
				harness: "claude",
				session: "r1",
				round: 1,
				finding: 1,
				outcome: "fixed",
				reason: "Fixed.",
			},
		],
	},
] satisfies Canonical<Body, Unsent>;

const [reviews, unreviewed, fixed] = canonical;
/** The first reviews body naming no acceptor, as only an accepted run may name one. */
const unaccepted = { ...reviews, runs: reviews.runs.map(({ acceptedBy: _, ...run }) => run) };
/** The first reviews body with its finding refuted, as a run passing on a gating round's finding needs. */
const refuted = { ...unaccepted, outcomes: fixed.outcomes.map((o) => ({ ...o, outcome: "refuted" as const })) };
/** The first reviews body with no reviewer left out, as a run whose second seat holds a round needs. */
const seated = { ...reviews, runs: reviews.runs.map(({ unneeded: _, ...run }) => run) };

export const payloads = bodies<Body, Unsent, Unemitted>(canonical, {
	"runs.level": SIZES,
	"runs.authorAccess": { write: null, read: null },
	// Exactly a run whose every round sat in the shadow seat passes with no local reviewer, and only at an older quest's low tier.
	"runs.outcome": {
		"findings accepted": null,
		"findings open": unaccepted,
		passed: refuted,
		"passed with no local reviewer": unreviewed,
	},
	"runs.acceptedBy": { advisor: null, maintainer: null },
	"runs.rounds.seat": { pick: null, second: seated, third: null, shadow: unreviewed },
	"runs.rounds.findings.severity": TIERS,
	"runs.rounds.notes.severity": { low: null },
	"runs.disputes.ruling.verdict": { dismiss: null, uphold: null },
	"outcomes.outcome": { deferred: refuted, fixed: refuted, refuted, superseded: null },
});
