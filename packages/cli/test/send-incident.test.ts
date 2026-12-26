// `quest records incident`.

import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseUpload } from "@kixel-ai/quest-core/record";
import { parseInstant } from "../src/commands/arguments";
import { reportIncident } from "../src/telemetry/send";
import { checkout, home, sender } from "./send-fixture";

test("an incident is posted at once, open until reported again with its culprit, and fails loud", async () => {
	const env = home();
	const root = checkout();
	const { deps, uploads } = sender(env, 200, []);
	const report = (pull: number | null) =>
		reportIncident(
			{
				cwd: root,
				id: "https://alerts.example/1",
				found: "canary",
				pull,
				at: Date.parse("2026-11-06T12:00:00Z"),
			},
			deps,
		);
	expect((await report(null)).culprit).toBeNull();
	expect((await report(3)).culprit).toMatchObject({ number: 3, size: "M" });
	expect(uploads.map((u) => parseUpload(u.body))).toEqual([
		{
			repositoryId: 1001,
			records: [],
			breakages: [
				expect.objectContaining({
					incident: "https://alerts.example/1",
					culprit: null,
					fix: null,
					found: "canary",
					at: "2026-11-06T12:00:00.000Z",
				}),
			],
		},
		{
			repositoryId: 1001,
			records: [],
			breakages: [expect.objectContaining({ culprit: expect.objectContaining({ number: 3 }) })],
		},
	]);
	await expect(report(4)).rejects.toThrow("acme/proj has no PR #4");
	await expect(
		reportIncident({ cwd: root, id: "x", found: "person", pull: null, at: 0 }, sender(env, 403, []).deps),
	).rejects.toThrow("answered 403");
	await expect(
		reportIncident({ cwd: root, id: "x", found: "person", pull: null, at: 0 }, sender(home(null), 200, []).deps),
	).rejects.toThrow("QUEST_INGEST_URL and QUEST_INGEST_TOKEN");
});

test("an incident reported from a subdirectory as `.`, as with no --root, finds its checkout", async () => {
	const env = home();
	const root = checkout();
	mkdirSync(join(root, "sub"));
	const { deps } = sender(env, 200, []);
	const before = process.cwd();
	process.chdir(join(root, "sub"));
	try {
		const reported = await reportIncident({ cwd: ".", id: "x", found: "person", pull: null, at: 0 }, deps);
		expect(reported.repository).toBe("acme/proj");
	} finally {
		process.chdir(before);
	}
});

test("an incident's --at must be a date and time with a Z or offset, on a real calendar day", () => {
	expect(parseInstant("2026-11-06T10:00:00Z")).toBe(Date.parse("2026-11-06T10:00:00Z"));
	expect(parseInstant("2026-11-06T10:00+02:00")).toBe(Date.parse("2026-11-06T08:00:00Z"));
	expect(parseInstant("2024-02-29T10:00:00.5Z")).toBe(Date.parse("2024-02-29T10:00:00.500Z"));
	for (const text of [
		"2026-11-06",
		"2026-11-06T10:00:00",
		"2026-02-30T10:00:00Z",
		"2026-11-06T24:00:00Z",
		"2026-11-06T10:00:00+25:00",
		"Nov 6 2026 10:00 UTC",
	])
		expect(parseInstant(text), text).toBeNull();
});
