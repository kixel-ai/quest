import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as landing from "@kixel-ai/quest-cli/pr/landing-gates";
import * as files from "@kixel-ai/quest-github/files";
import * as trust from "@kixel-ai/quest-github/review-trust";
import { headGates } from "../src/land-gates";

afterEach(() => {
	// Restore the shared module spies before another land suite runs in this worker.
	mock.restore();
});

test("headGates fails closed when a capped tree cannot be enumerated", async () => {
	spyOn(files, "headFiles").mockResolvedValue(null);
	spyOn(files, "headTreePaths").mockResolvedValue(null);
	spyOn(trust, "contributorClearance").mockResolvedValue({ trusted: true });
	spyOn(landing, "readGates").mockImplementation(async (_github, _pr, head) => ({
		decisions: null,
		askFirst: null,
		orchestratorDecisions: false,
		exempt: false,
		exemption: "not_exempt",
		destructiveMigration: head.destructiveMigration ?? null,
	}));
	const gates = await headGates(
		{} as never,
		{ owner: "o", repo: "r", number: 1, base: "main" } as never,
		"a".repeat(40),
		"main",
		"",
		"",
	);
	expect(gates.destructiveMigration).toContain("cannot be verified");
});
