import { expect, test } from "bun:test";
import {
	PR_STATE,
	PR_STATE_REFS,
	type PrStateRequest,
	type PrStateResponse,
	parsePrStateRequest,
	parsePrStateResponse,
} from "@kixel-ai/quest-protocol/pr-state";

const pull = { repositoryId: 5, number: 7 };
const request: PrStateRequest = {
	holds: [
		{ ...pull, key: "LE_a" },
		{ ...pull, key: "LE_b" },
	],
	pulls: [pull],
	decisions: [{ ...pull, statuses: ["SC_1"] }],
};
const owner = { harness: "codex", session: "s", person: "ada", host: "desk" };
const response: PrStateResponse = {
	holds: [{ state: "ended", owner, goneAt: "2030-01-01T00:00:00Z" }, { state: "unrecorded" }],
	writers: [{ models: [{ model: "m", cost: 1.5 }], arm: "A", cohort: "c" }],
	progress: [
		{
			attempts: [
				{
					level: "M",
					seats: [
						{
							id: "codex:s:1",
							seat: "pick",
							score: 6,
							open: true,
							findings: [
								{
									turn: "codex:s:1",
									finding: 1,
									severity: "high",
									file: "",
									line: null,
									title: "",
									body: "",
									open: true,
									outcome: "superseded",
									reason: "again",
									carriedTo: "codex:s:2#1",
								},
							],
						},
					],
					handBack: false,
					snapshot: { round: 1, locked: false, remaining: 0, afkUnlocked: false, scores: { pick: 6 } },
					accepted: false,
				},
			],
			skipped: true,
		},
	],
	decisions: [
		[
			{
				number: 7,
				head: "a".repeat(40),
				status: "SC_1",
				decisions: [{ path: "a.ts", start: null, end: null, title: "Default", body: "Choose.", seats: ["pick"] }],
				coveredStatuses: [],
			},
		],
	],
};
const wire = (value: unknown) => JSON.parse(JSON.stringify(value));

test("a request and its response survive the wire", () => {
	expect(parsePrStateRequest(wire(request))).toEqual(request);
	expect(parsePrStateResponse(wire(response), request)).toEqual(response);
	const some = { pulls: [pull] };
	expect(parsePrStateRequest(some)).toEqual(some);
});

test("a request is bounded, strict, and names something", () => {
	const bad: [unknown, string][] = [
		[[], "it is not an object"],
		[{}, "names no PR"],
		[{ holds: [], pulls: [] }, "names no PR"],
		[{ ...request, viewer: "ada" }, "unknown field viewer"],
		[{ pulls: [{ ...pull, repository: "a/b" }] }, "unknown field repository"],
		[{ pulls: [{ ...pull, repositoryId: 0 }] }, "repositoryId"],
		[{ pulls: [{ ...pull, number: 2 ** 32 }] }, "number"],
		[{ pulls: Array(PR_STATE_REFS + 1).fill(pull) }, "pulls holds more than 100 items"],
		[{ holds: [{ ...pull, key: "a'b" }] }, "key"],
		[{ decisions: [pull] }, "statuses"],
		[{ decisions: [{ ...pull, statuses: Array(101).fill("a") }] }, "statuses holds more than 100 items"],
	];
	for (const [value, message] of bad) expect(() => parsePrStateRequest(value)).toThrow(message);
});

test("the largest request fits the body limit", () => {
	const id = "a".repeat(128);
	const big = { repositoryId: Number.MAX_SAFE_INTEGER, number: 0xffffffff };
	const largest = {
		holds: Array(PR_STATE_REFS).fill({ ...big, key: id }),
		pulls: Array(PR_STATE_REFS).fill(big),
		decisions: Array(PR_STATE_REFS).fill({ ...big, statuses: Array(100).fill(id) }),
	};
	expect(parsePrStateRequest(largest)).toEqual(largest);
	expect(JSON.stringify(largest).length).toBeLessThan(PR_STATE.limit);
});

test("a response must answer every ref and keep each hold's state unambiguous", () => {
	const parse = (fields: object) => () => parsePrStateResponse({ ...response, ...fields }, request);
	expect(parse({ holds: response.holds.slice(1) })).toThrow("holds does not answer each ref");
	expect(parse({ writers: [] })).toThrow("writers does not answer each ref");
	expect(parse({ holds: [{ state: "ended", owner }, { state: "unrecorded" }] })).toThrow("goneAt");
	expect(parse({ holds: [{ state: "unknown", owner, goneAt: "2030-01-01T00:00:00Z" }, response.holds[1]] })).toThrow(
		"unknown field goneAt",
	);
	expect(parse({ writers: [{ ...response.writers[0], arm: "C" }] })).toThrow("writers[0].arm is not one of");
});
