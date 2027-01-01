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
	spyOn(files, "headChanges").mockResolvedValue(null);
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
		"feature",
	);
	expect(gates.destructiveMigration).toContain("cannot be verified");
});

test("landing protects extracted policy paths and ignores routine callers", async () => {
	const policy = (files: Record<string, unknown>[]) =>
		landing.readLandingFacts(
			{} as never,
			{ owner: "o", repo: "r" },
			{ base: "main", baseSha: "a", sha: "b", branch: "quest/m0/a" },
			{ files },
		);
	const row = (filename: string, patch: string) => ({ filename, status: "modified", additions: 1, patch });
	expect((await policy([row("packages/core/src/manifest-decisions.ts", "+export const x = 1")])).agentRules).toContain(
		"steers agents",
	);
	expect((await policy([row("packages/core/src/manifest-parse.ts", "+export const x = 1")])).agentRules).toBeNull();
});

test("landing uses recovered changes when GitHub caps the file list", async () => {
	const changes = [{ path: "packages/core/src/manifest-parse.ts", previous: null, change: "added" as const }];
	spyOn(files, "headChanges").mockResolvedValue({ changes, paths: changes.map((c) => c.path) });
	const policy = await landing.readLandingFacts(
		{} as never,
		{ owner: "o", repo: "r" },
		{ base: "main", baseSha: "a", sha: "b", branch: "quest/m0/a" },
		{ files: null },
	);
	expect(policy.agentRules).toBeNull();
});
