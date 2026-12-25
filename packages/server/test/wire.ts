// Canonical bodies for every endpoint src/wire.ts covers, as their senders post them: the first of each fills every
// optional field its senders post, so a field a sender gains fails tsc here until a payload carries it to the
// server-skew check; the rest leave optional fields out. A payload names only what its tree's core exports, so the
// check can load a merge base's copy beside this one. Beside them, one variant per value of each enum field varies that
// field alone, so a value one tree emits and the other's parser refuses fails the check too.

import type { SubscriptionSeat } from "@kixel-ai/quest-core";

import type { Body, Endpoint } from "../src/wire";

/**
 * The optional fields, by name at any depth, that an endpoint's parser takes but no sender posts: a field a server
 * accepts before its senders switch to it, and one every sender stopped posting before the server drops it. A
 * payload must leave these out, so listing a field is the claim the skew check rests on: drop it from here in the PR
 * whose sender starts posting it, and add it in the one whose senders stop.
 */
// quest classifies no risk tier, so no run carries one, and names no replay digests until the server that takes them is
// deployed.
type Unsent = {
	queue: "commit";
	reviews: "risk" | "diffDigest" | "rulesDigest" | "askFirst";
};

/**
 * The enum values, as `path=value` (a dotted path from the body, array elements unnamed), that an endpoint's body type
 * holds but no sender emits: a value a server accepts before its senders emit it, one every sender stopped emitting
 * before the server drops it, and one a parser rule refuses in every body (a value only some bodies refuse gets another
 * base body in its variant instead). A variant must leave these out, so as with `Unsent`, drop a value from here in
 * the PR whose sender starts emitting it, and add it in the one whose senders stop.
 */
type Unemitted = {
	// The breaker emits sessions only, never decisions.
	// quest reads no culprit's tier.
	records: `breakages.culprit.tier=${string}`;
	// The parser refuses a note above low severity. quest classifies no risk tier, and posts no `Ask first` gates yet.
	reviews:
		| "runs.rounds.notes.severity=medium"
		| "runs.rounds.notes.severity=high"
		| `runs.risk.tier=${string}`
		| `runs.risk.classified=${string}`
		| `runs.askFirst=${string}`;
	decisions: "decisions.actor.role=breaking";
	// quest names no Antigravity caller until the server that accepts one is deployed.
	"host-metrics": "gateRuns.harness=agy" | "admitWaits.harness=agy";
};

/**
 * Endpoints a server serves before any sender posts to them, whose payload lists stay empty until the PR whose sender
 * starts posting, so a server-first endpoint passes the skew check against a base that lacks it.
 */
type Unposted = "alerts";

/** `T` with every optional field present at every depth, except those named `Unsent`, which are absent. */
type Complete<T, Omitted extends PropertyKey = never> = T extends readonly (infer U)[]
	? Complete<U, Omitted>[]
	: T extends object
		? { [K in keyof T as K extends Omitted ? never : K]-?: Complete<Exclude<T[K], undefined>, Omitted> } & {
				[K in keyof T as K extends Omitted ? K : never]?: never;
			}
		: T;

/** An endpoint's first payload: every field its senders post. */
type Full<K extends Endpoint> = Complete<Body<K>, K extends keyof Unsent ? Unsent[K] : never>;

type Present<V> = Exclude<V, null | undefined>;

/** Each value of each enum field `T` holds at any depth, as `path=value`. */
type Enums<T, P extends string = ""> = T extends readonly (infer U)[]
	? Enums<U, P>
	: T extends object
		? { [K in keyof T & string]-?: Enum<Present<T[K]>, `${P}${K}`> }[keyof T & string]
		: never;
type Enum<V, P extends string> = [V] extends [string] ? (string extends V ? never : `${P}=${V}`) : Enums<V, `${P}.`>;

/** The enum values an endpoint's senders emit, and those listed under `Unemitted`. */
type Withheld<K extends Endpoint> = Extract<Enums<Body<K>>, K extends keyof Unemitted ? Unemitted[K] : never>;
type Emitted<K extends Endpoint> = Exclude<Enums<Body<K>>, Withheld<K>>;
type FieldOf<E> = E extends `${infer F}=${string}` ? F : never;
type ValueOf<E, F extends string> = E extends `${F}=${infer V}` ? V : never;

/**
 * An endpoint's variants: each emitted value of each enum field, mapped to the body whose field at every depth it
 * replaces, or null for the endpoint's first canonical body (another where a cross-field rule refuses it there).
 */
export type Variants<K extends Endpoint> = {
	[F in FieldOf<Emitted<K>>]: { [V in ValueOf<Emitted<K>, F>]: Body<K> | null } & {
		[V in ValueOf<Withheld<K>, F>]?: never;
	};
};

const GATE_COMMANDS = ["bun", "lake build", "lake env", "nix develop ?", "nix shell ?", "nix-shell ?"];

/** The receipt time the payloads are dated against, epoch ms. */
export const NOW = Date.parse("2030-03-04T12:30:00Z");

/** The GitHub ID the payloads' repository carries. */
export const REPOSITORY_ID = 7;

const REPOSITORY = "kixel-ai/quest";
const iso = (ms: number) => new Date(ms).toISOString();
const sha = (n: number) => String(n).padStart(40, "0");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The last whole UTC hour before {@link NOW}. */
const HOUR_START = Math.floor(NOW / HOUR) * HOUR - HOUR;
const SESSION = "0d8f2c1e-5b6a-4c3d-9e8f-1a2b3c4d5e6f";
const seat = { harness: "claude", model: "claude-opus-5-5", effort: "high" };

type QuotaSample = Body<"subscription-quota">["samples"][number];
/** A seven-day sample; the quota variants start from it with one seat field replaced. */
const quotaSample = {
	at: iso(NOW - MINUTE),
	provider: "claude",
	pool: "claude",
	account: "personal",
	window: "seven_day",
	used_percent: 10,
	resets_at: iso(NOW + HOUR),
	monthly_usd: 100,
	share_of_weekly: null,
	grant_claim: null,
} satisfies QuotaSample;

const usage = {
	cpuMs: 1,
	memMeanBytes: 2,
	memMaxBytes: 3,
	ioReadBytes: 4,
	ioWriteBytes: 5,
	psiCpuSomeMs: 6,
	psiCpuFullMs: 7,
	psiMemSomeMs: 8,
	psiMemFullMs: 9,
	psiIoSomeMs: 10,
	psiIoFullMs: 11,
};

const command = {
	cpuMs: 1,
	peakMemBytes: 2,
	ioReadBytes: 3,
	ioWriteBytes: 4,
	cpuUserMs: 5,
	cpuSystemMs: 6,
	cpuThrottledMs: 7,
	peakSwapBytes: 8,
	oomKills: 0,
	memHighEvents: 0,
	ioReadOps: 9,
	ioWriteOps: 10,
	psiCpuMs: 11,
	psiMemMs: 12,
	psiIoMs: 13,
};

/** A job posting reports alone, also used for missing-data coverage. */
export const legacyCi = {
	run: {
		repository: REPOSITORY,
		runId: 1,
		attempt: 1,
		workflow: "ci",
		job: "test",
		event: "push",
		branch: "main",
		commit: sha(1),
		number: 7,
		status: "success",
		startedAt: iso(NOW - 10 * MINUTE),
		endedAt: iso(NOW - MINUTE),
	},
	benchmarks: [{ benchmark: "b", measure: "m", unit: "ns", value: 1.5, lower: 1, upper: 2 }],
} satisfies Body<"ci">;

/** A landing, which carries no failing jobs; the queue variants a drop's failures refuse start from it. */
const landing = {
	repositoryId: REPOSITORY_ID,
	events: [
		{
			repository: REPOSITORY,
			base: "main",
			number: 7,
			candidate: sha(1),
			state: "landed",
			at: iso(NOW - MINUTE),
			durationMs: 5000,
			reason: null,
		},
	],
} satisfies Body<"queue">;

/** Each endpoint's canonical bodies: one with every optional field, then any without them. */
export const CANONICAL = {
	records: [
		{
			repositoryId: REPOSITORY_ID,
			records: [
				{
					harness: "claude",
					session: "s1",
					parent: "s0",
					repository: REPOSITORY,
					branch: "quest/m0/a",
					quest: "quest/m0/a.md",
					pulls: [7],
					role: "implementing",
					breakerVerdict: null,
					models: [
						{
							model: seat.model,
							effort: seat.effort,
							input: 10,
							cacheWrite: 20,
							cacheRead: 30,
							output: 40,
							cost: 1.25,
							complete: false,
							unpricedCodes: ["missing_catalog_rate"],
						},
					],
					catalogRevision: "0123456789abcdef",
					cost: 1.25,
					complete: false,
					start: iso(NOW - HOUR),
					end: iso(NOW - MINUTE),
					waits: [
						{
							kind: "pull",
							start: iso(NOW - 10 * MINUTE),
							end: iso(NOW - 5 * MINUTE),
							until: "checks:passed",
						},
					],
					emptyPolls: { turns: 1, tokens: 1 },
					turns: [{ start: iso(NOW - HOUR), end: iso(NOW - 30 * MINUTE) }],
					gated: GATE_COMMANDS.map((name) => ({
						command: name,
						start: iso(NOW - 20 * MINUTE),
						admitted: iso(NOW - 19 * MINUTE),
						end: iso(NOW - 18 * MINUTE),
						cpu: 500,
					})),
					shell: [
						{
							calls: [{ command: "git", start: iso(NOW - 15 * MINUTE), end: iso(NOW - 14 * MINUTE), exit: 0 }],
							cpu: 250,
							shared: false,
							groupId: "a".repeat(64),
						},
					],
					split: null,
					routing: {
						size: "M",
						picked: seat,
						arm: "A",
						cohort: "m-writer-effort",
						experiments: { "m-writer-effort": "A" },
						planAdvice: true,
						passed: [{ harness: "codex", model: "gpt-6.2-astra", effort: "high", reason: "limited" }],
					},
					rulesVersion: "v0.37.0",
				},
			],
			breakages: [
				{
					repository: REPOSITORY,
					culprit: {
						number: 5,
						merged: iso(NOW - 2 * HOUR),
						tier: "medium",
						size: "S",
						writers: [seat],
						reviewers: [seat],
					},
					// Only a merged fix's own `## Caused by` line names its fix, so a host's post never does.
					fix: null,
					incident: "https://alerts.example/2",
					found: "reviewer",
					at: iso(NOW - HOUR),
					reviewer: "claude",
					severity: "high",
					replaces: null,
				},
			],
		},
		{
			repositoryId: REPOSITORY_ID,
			records: [
				{
					harness: "codex",
					session: "s2",
					parent: null,
					repository: REPOSITORY,
					branch: null,
					quest: null,
					pulls: [],
					role: "planning",
					models: [],
					cost: 0,
					complete: false,
					start: iso(NOW - HOUR),
					end: iso(NOW - MINUTE),
					waits: null,
					gated: null,
					shell: [
						{
							calls: [{ command: "ls", start: iso(NOW - 3 * MINUTE), end: iso(NOW - 2 * MINUTE) }],
							cpu: null,
							shared: true,
						},
					],
					split: null,
					routing: null,
					rulesVersion: "unknown",
				},
			],
			breakages: [
				{
					repository: REPOSITORY,
					culprit: null,
					fix: null,
					incident: "https://alerts.example/1",
					found: "canary",
					at: iso(NOW - HOUR),
				},
			],
		},
	],
	reviews: [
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
	],
	decisions: [
		{
			decisions: [
				{
					repository: REPOSITORY,
					number: 7,
					session: "s1",
					index: 1,
					at: iso(NOW - HOUR),
					title: "Pick the wire table",
					actor: { role: "implementing", ...seat, arm: "A", cohort: "m-writer-effort" },
					category: "scope",
					surfaced: true,
					dialogId: "call_1",
					recommended: "Keep it",
					picked: "Keep it",
					answer: "agreed",
					load: { prompts: 1, waiting: 0, answerMs: 1000 },
					rulesVersion: "v0.37.0",
				},
			],
		},
		{
			decisions: [
				{
					repository: REPOSITORY,
					number: null,
					session: "s2",
					index: 1,
					at: iso(NOW - HOUR),
					title: "Name the module",
					actor: { role: "planning", ...seat, arm: null, cohort: null },
					category: "local-choice",
					surfaced: false,
					recommended: null,
					picked: null,
					answer: null,
					load: { prompts: 0, waiting: 0, answerMs: null },
					rulesVersion: "unknown",
				},
			],
		},
	],
	quota: [
		{
			host: "laptop",
			at: Math.floor((NOW - MINUTE) / 1000),
			samples: [{ resource: "core", limit: 5000, used: 10, reset: Math.floor(NOW / 1000) + 3600 }],
			requests: 12,
			partial: true,
		},
		{
			host: "laptop",
			at: Math.floor((NOW - MINUTE) / 1000),
			samples: [{ resource: "graphql", limit: 5000, used: 0, reset: Math.floor(NOW / 1000) + 3600 }],
		},
	],
	heartbeats: [{ ended: [{ repository: REPOSITORY, harness: "claude", session: "s1" }] }],
	holds: [
		{
			repositoryId: REPOSITORY_ID,
			holds: [
				{ number: 7, key: "LE_1", harness: "claude", session: "s1", at: iso(NOW), goneAt: null },
				{ number: 8, key: "a".repeat(40), harness: "codex", session: "s2", at: iso(NOW), goneAt: iso(NOW) },
			],
		},
	],
	ci: [
		{
			...legacyCi,
			run: {
				...legacyCi.run,
				cpuMs: 1.5,
				peakMemoryBytes: 100,
				ioReadBytes: 3,
				ioWriteBytes: 4,
				psiCpuMs: 5,
				psiMemoryMs: 6,
				psiIoMs: 7,
				nixBuiltPaths: 0,
				nixSubstitutedPaths: 1,
				nixDownloadedBytes: 50,
			},
			stages: [{ name: "build", status: "success", wallMs: 10, cpuMs: 1.5, peakMemoryBytes: 100, nixBuiltPaths: 0 }],
		},
	],
	queue: [
		{
			repositoryId: REPOSITORY_ID,
			snapshot: {
				repository: REPOSITORY,
				base: "main",
				at: iso(NOW),
				entries: [{ number: 8, state: "queued", enqueuedAt: iso(NOW - MINUTE) }],
			},
			events: [
				{
					repository: REPOSITORY,
					base: "main",
					number: 6,
					candidate: sha(2),
					state: "dropped",
					at: iso(NOW - MINUTE),
					durationMs: 5000,
					reason: "FAILED_CHECKS",
					failures: [{ workflow: "Queue build", job: "Build", step: "just gate", units: ["test:packages/land"] }],
				},
			],
		},
		landing,
	],
	"host-metrics": [
		{
			host: "laptop",
			at: iso(NOW - MINUTE),
			spec: {
				host: "laptop",
				os: "linux",
				arch: "x64",
				cpuModel: "A CPU",
				physicalCores: 8,
				logicalCores: 16,
				memTotalBytes: 32e9,
				diskTotalBytes: 1e12,
				isBattery: false,
			},
			rollups: [
				{
					start: iso(HOUR_START),
					end: iso(HOUR_START + HOUR),
					samples: 60,
					cpu: {
						userMs: 1,
						systemMs: 2,
						iowaitMs: 3,
						idleMs: 4,
						stealMs: 5,
						load1mMean: 0.5,
						load1mMax: 1.5,
						groups: {
							gated: usage,
							worktree: usage,
							nix: usage,
							sender: usage,
							agents: usage,
							ci: usage,
							land: usage,
							other: usage,
						},
					},
					memory: {
						usedMeanBytes: 1,
						usedP95Bytes: 2,
						usedMaxBytes: 3,
						availMinBytes: 4,
						swapUsedMaxBytes: 5,
						majorFaults: 6,
						oomKills: 0,
					},
					psi: { cpuSome: 1, cpuFull: 2, memSome: 3, memFull: 4, ioSome: 5, ioFull: 6 },
					disk: {
						freeMinBytes: 1,
						totalBytes: 2,
						readBytes: 3,
						writeBytes: 4,
						ioTimeMs: 5,
						caches: { questTasksBytes: 6, nixStoreBytes: 7 },
					},
					network: {
						overlayRxBytes: 1,
						overlayTxBytes: 2,
						physicalRxBytes: 3,
						physicalTxBytes: 4,
						rxDrops: 0,
						txDrops: 0,
					},
					slots: { activeAgentsMax: 1, activeGatesMax: 2, queuedGatesMax: 3 },
				},
			],
			gateRuns: GATE_COMMANDS.map((name) => ({
				kind: "gate",
				context: "agent",
				repository: REPOSITORY,
				command: name,
				recipe: "test",
				task: "test",
				crate: "quest-cli",
				start: iso(NOW - 20 * MINUTE),
				admitted: iso(NOW - 19 * MINUTE),
				end: iso(NOW - 18 * MINUTE),
				waitReason: "load",
				waited: { load: 10000, memory: 20000, queue: 30000 },
				exit: 0,
				cancelled: false,
				...command,
				harness: "claude",
				session: SESSION,
			})),
			admitWaits: [
				{
					kind: "agent-admit",
					start: iso(NOW - 30 * MINUTE),
					end: iso(NOW - 29 * MINUTE),
					waitReason: "memory",
					harness: "codex",
					session: SESSION,
				},
			],
			cacheSavings: [
				{
					kind: "run",
					at: iso(NOW - 20 * MINUTE),
					repository: REPOSITORY,
					tier: "gate",
					devShellEvalMs: 100,
					devShellCaptureMs: 200,
					nix: { substituters: { "cache.nixos.org": { paths: 1, downloadBytes: 2 } }, builds: 1 },
					units: [
						{
							unit: "test:quest-cli",
							task: "test",
							crate: "quest-cli",
							outcome: "hit-remote",
							digest: "a".repeat(64),
							lookedUpAt: iso(NOW - 19 * MINUTE),
							passed: null,
							finishedAt: null,
							baselineProvenance: "remote",
							seconds: 1,
							cpuMs: 2,
							peakMemBytes: 3,
							savedSeconds: 4,
							savedCpuMs: 5,
							savedPeakMemBytes: 6,
							remoteLatencyMs: 7,
							reportBytes: 8,
						},
					],
					cargoBaselines: [{ task: "test", seconds: 1, cpuMs: 2 }],
				},
			],
			cacheScrapes: [
				{
					kind: "scrape",
					source: "mbx",
					start: iso(NOW - HOUR),
					end: iso(NOW - MINUTE),
					counters: { hits: 3, misses: null },
				},
			],
		},
		{
			host: "laptop",
			at: iso(NOW - MINUTE),
			spec: {
				host: "laptop",
				os: "darwin",
				arch: "arm64",
				cpuModel: null,
				physicalCores: null,
				logicalCores: 8,
				memTotalBytes: 16e9,
				diskTotalBytes: null,
				isBattery: null,
			},
			rollups: [],
			gateRuns: [
				{
					kind: "gate",
					context: "manual",
					repository: null,
					command: "bun",
					recipe: null,
					task: null,
					crate: null,
					start: iso(NOW - 20 * MINUTE),
					admitted: null,
					end: iso(NOW - 18 * MINUTE),
					waitReason: null,
					exit: 1,
					cancelled: true,
					...command,
				},
			],
			admitWaits: [
				{
					kind: "agent-admit",
					start: iso(NOW - 30 * MINUTE),
					end: iso(NOW - 29 * MINUTE),
					waitReason: "queue",
				},
			],
			cacheSavings: [
				{
					kind: "run",
					at: iso(NOW - 20 * MINUTE),
					repository: null,
					tier: "pr",
					devShellEvalMs: null,
					devShellCaptureMs: null,
					nix: null,
					units: [],
				},
			],
			cacheScrapes: [],
		},
	],
	"task-cache": [
		{
			repository: REPOSITORY,
			authenticated: true,
			units: [
				{ task: "test", seconds: 12 },
				{ task: "tsc", seconds: null },
			],
		},
	],
	merges: [
		{
			repositoryId: REPOSITORY_ID,
			picks: [
				{
					repository: REPOSITORY,
					number: 7,
					head: sha(1),
					mode: "manual",
					at: iso(NOW - MINUTE),
					rulesVersion: "dev",
				},
			],
		},
	],
	"subscription-quota": [
		{
			samples: [
				{
					at: iso(NOW - MINUTE),
					provider: "claude",
					pool: "claude",
					account: "personal",
					window: "fable",
					used_percent: 42.5,
					resets_at: iso(NOW + 2 * HOUR),
					monthly_usd: 200,
					share_of_weekly: 0.25,
					grant_claim: { grant: "weekly-reset", result: "claimed", at: iso(NOW - 2 * MINUTE) },
				},
			],
		},
		// A sample leaving `grant_claim` out, as senders do and the parser reads as null, which its output type always
		// names (so the cast); one with no reset or price. skew.test.ts's round trip expects that null.
		{
			samples: [
				{ ...quotaSample, window: "five_hour", grant_claim: undefined } as unknown as QuotaSample,
				{ ...quotaSample, resets_at: null, monthly_usd: null },
			],
		},
	],
	// The receiver that posts these is outside this repository.
	alerts: [],
	"pr-state": [
		{
			holds: [{ repositoryId: REPOSITORY_ID, number: 7, key: "LE_1" }],
			pulls: [{ repositoryId: REPOSITORY_ID, number: 7 }],
		},
		// A review asks of its PR alone, and a hold lookup of holds alone.
		{ pulls: [{ repositoryId: REPOSITORY_ID, number: 7 }] },
		{ holds: [{ repositoryId: REPOSITORY_ID, number: 7, key: sha(9) }] },
	],
} satisfies { [K in Endpoint]: K extends Unposted ? [] : [Full<K>, ...Body<K>[]] };

const [records, unfound] = CANONICAL.records;
const [record] = records.records;
const breaking: Body<"records"> = { ...records, records: [{ ...record, role: "breaking", routing: null }] };
/** The first records body with its wait naming nothing that ended it, as only a pull or merge-queue wait does. */
const unended = { ...records, records: [{ ...record, waits: record.waits.map((w) => ({ ...w, until: null })) }] };
const [metrics] = CANONICAL["host-metrics"];
const ran = {
	...metrics,
	cacheSavings: metrics.cacheSavings.map((run) => ({
		...run,
		units: run.units.map((unit) => ({ ...unit, passed: true, finishedAt: iso(NOW - 18 * MINUTE) })),
	})),
};
const [reviews, unreviewed, fixed] = CANONICAL.reviews;
/** The first reviews body naming no acceptor, as only an accepted run may name one. */
const unaccepted = { ...reviews, runs: reviews.runs.map(({ acceptedBy: _, ...run }) => run) };
/** The first reviews body with its finding refuted, as a run passing on a gating round's finding needs. */
const refuted = { ...unaccepted, outcomes: fixed.outcomes.map((o) => ({ ...o, outcome: "refuted" as const })) };
/** The first reviews body with no reviewer left out, as a run whose second seat holds a round needs. */
const seated = { ...reviews, runs: reviews.runs.map(({ unneeded: _, ...run }) => run) };
const SIZES = { XS: null, S: null, M: null, L: null, XL: null } as const;
const TIERS = { low: null, medium: null, high: null } as const;
const ROLES = {
	advising: null,
	auditing: null,
	classifying: null,
	coordinating: null,
	implementing: null,
	interactive: null,
	iterating: null,
	merging: null,
	planning: null,
	reviewing: null,
} as const;
const WAIT_REASONS = { load: null, memory: null, queue: null } as const;
const HARNESSES = { claude: null, codex: null } as const;

const quota = (seat: SubscriptionSeat): Body<"subscription-quota"> => ({
	samples: [{ ...quotaSample, ...seat }],
});
const claude = quota({ provider: "claude", pool: "claude" });
const codex = quota({ provider: "codex", pool: "codex" });
// Antigravity's pools both come from one seat, so a pool variant keeps its provider.
const gemini = quota({ provider: "antigravity", pool: "gemini" });

/** Each endpoint's variants; tsc fails here until each enum value a sender emits has one. */
const ENUMS = {
	records: {
		"records.role": { ...ROLES, breaking: null },
		"records.breakerVerdict": { clean: breaking, reproduced: breaking, outage: breaking },
		"records.routing.arm": { A: null, B: null },
		"records.routing.passed.reason": { limited: null, "logged-out": null, missing: null },
		"records.routing.size": SIZES,
		"records.waits.kind": {
			"gate-queue": unended,
			"gate-run": unended,
			"merge-queue": null,
			person: unended,
			pull: null,
		},
		"breakages.culprit.size": SIZES,
		// Only a reviewer finder names its reviewer, as the first does.
		"breakages.found": {
			canary: unfound,
			check: unfound,
			customer: unfound,
			person: unfound,
			queue: unfound,
			reviewer: null,
		},
		"breakages.severity": TIERS,
	},
	reviews: {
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
	},
	decisions: {
		"decisions.actor.role": ROLES,
		"decisions.answer": { agreed: null, "other-option": null, override: null },
		"decisions.category": {
			architecture: null,
			"follow-up": null,
			"local-choice": null,
			"merge-pick": null,
			import: null,
			"maintainer-action": null,
			plan: null,
			"pr-close": null,
			"pr-decision": null,
			"public-api": null,
			"quest-drop": null,
			"quest-waiting": null,
			"review-accept": null,
			scope: null,
			takeover: null,
		},
	},
	quota: { "samples.resource": { core: null, graphql: null } },
	heartbeats: {},
	holds: {},
	ci: {
		"stages.status": { cancelled: null, failure: null, skipped: null, success: null },
		"run.status": { cancelled: null, failure: null, skipped: null, success: null },
	},
	queue: {
		"snapshot.entries.state": {
			queued: null,
			testing: {
				repositoryId: REPOSITORY_ID,
				events: [],
				snapshot: {
					repository: REPOSITORY,
					base: "main",
					at: iso(NOW),
					entries: [{ number: 8, state: "testing", enqueuedAt: iso(NOW - MINUTE), testingSince: iso(NOW) }],
				},
			},
		},
		"events.state": { dropped: null, landed: landing, queued: landing, testing: landing },
	},
	"host-metrics": {
		"gateRuns.kind": { gate: null },
		"gateRuns.context": { agent: null, ci: null, land: null, manual: null },
		"gateRuns.harness": HARNESSES,
		"gateRuns.waitReason": WAIT_REASONS,
		"admitWaits.kind": { "agent-admit": null },
		"admitWaits.harness": HARNESSES,
		"admitWaits.waitReason": WAIT_REASONS,
		"cacheSavings.kind": { run: null },
		"cacheSavings.tier": { gate: null, nightly: null, pr: null, "release-gate": null, weekly: null },
		"cacheSavings.units.baselineProvenance": { local: null, remote: null },
		"cacheSavings.units.outcome": { "hit-local": null, "hit-remote": null, ran, "skipped-diff": null },
		"cacheScrapes.kind": { scrape: null },
		"cacheScrapes.source": { mbx: null, nix: null },
	},
	"task-cache": {},
	merges: { "picks.mode": { auto_merge: null, manual: null } },
	// A pool belongs to one provider, so each value starts from a body of its own provider.
	"subscription-quota": {
		"samples.provider": { claude, codex, antigravity: gemini },
		"samples.pool": {
			claude,
			codex,
			gemini,
			antigravity_claude_gpt: gemini,
		},
		// Only a fable sample may carry a share, so the window variants start from a body that has none.
		"samples.window": { five_hour: claude, seven_day: claude, fable: claude },
	},
	alerts: {},
	"pr-state": {},
} satisfies { [K in Endpoint]: K extends Unposted ? Record<never, never> : Variants<K> };

/** `body` with its `path` field set to `value` in every element holding one; fails when none does. */
function vary<T>(body: T, path: string, value: string): T {
	let found = false;
	const walk = (node: unknown, [key, ...rest]: string[]): unknown => {
		if (Array.isArray(node)) return node.map((n) => walk(n, [key!, ...rest]));
		if (typeof node !== "object" || node === null || !(key! in node)) return node;
		const field = (node as Record<string, unknown>)[key!];
		if (rest.length === 0) found = true;
		return { ...node, [key!]: rest.length === 0 ? value : walk(field, rest) };
	};
	const varied = walk(body, path.split(".")) as T;
	if (!found) throw new Error(`no ${path} field to set to ${value}`);
	return varied;
}

/**
 * Each endpoint's bodies the skew check posts: the canonical ones, then one per emitted enum value, varying that field
 * alone so the variants grow with the values rather than their product.
 */
export const PAYLOADS = Object.fromEntries(
	Object.entries(CANONICAL).map(([endpoint, bodies]) => [
		endpoint,
		[
			...bodies,
			...Object.entries(ENUMS[endpoint as Endpoint] as Record<string, Record<string, unknown>>).flatMap(
				([path, values]) => Object.entries(values).map(([value, base]) => vary(base ?? bodies[0], path, value)),
			),
		],
	]),
) as { [K in Endpoint]: Body<K>[] };
