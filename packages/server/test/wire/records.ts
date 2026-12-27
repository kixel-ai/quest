import type { parse } from "../../src/endpoints/records";
import {
	bodies,
	type Canonical,
	GATE_COMMANDS,
	HOUR,
	iso,
	MINUTE,
	NOW,
	REPOSITORY,
	REPOSITORY_ID,
	ROLES,
	SIZES,
	seat,
	TIERS,
} from "./shared";

type Body = ReturnType<typeof parse>;

// The server accepts this field before CLI senders begin posting it.
type Unsent = "resumeLineage";

// quest reads no culprit's tier.
type Unemitted = `breakages.culprit.tier=${string}`;

export const canonical = [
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
] satisfies Canonical<Body, Unsent>;

const [records, unfound] = canonical;
const [record] = records.records;
const breaking: Body = { ...records, records: [{ ...record, role: "breaking", routing: null }] };
/** The first records body with its wait naming nothing that ended it, as only a pull or merge-queue wait does. */
const unended = { ...records, records: [{ ...record, waits: record.waits.map((w) => ({ ...w, until: null })) }] };

export const payloads = bodies<Body, Unsent, Unemitted>(canonical, {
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
});
