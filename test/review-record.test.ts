import { join } from "node:path";
import { afterEach, expect } from "bun:test";
import { FINDING, fakes, quest, setup, write } from "./review-fakes";
import { onGitHub } from "./review-shared";
import { stubEnv, unstubAllEnvs, unstubAllGlobals } from "./stubs";

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

fakes("the review post separates notes and ties writer disputes to the original round", async () => {
	const { repo } = setup();
	const { posts } = onGitHub(repo, [{ number: 7, body: "" }]);
	const note = { ...FINDING, severity: "low", line: null, title: "Naming", body: "Use a clearer name." };
	const run = (...args: string[]) => quest("--root", repo, "review", "--harness", "codex", ...args);
	stubEnv(
		"FAKE_REPLY",
		JSON.stringify({ score: 7, rationale: "Fix.", findings: [FINDING, note, { ...FINDING, title: "Other" }] }),
	);
	const first = await run();
	expect(first.code, first.stderr).toBe(0);
	expect(posts[0]!.runs[0]!.rounds[0]).toMatchObject({
		findings: [{ body: FINDING.body }, { title: "Other" }],
		notes: [{ path: note.file, start: null, end: null, title: note.title, body: note.body, severity: "low" }],
	});
	write(repo, ".tmp/responses.md", "1. Fixed.\n2. Refuted.\nSee the test.\n");
	stubEnv(
		"FAKE_REPLY",
		JSON.stringify({
			score: 8,
			rationale: "New issue.",
			findings: [{ ...FINDING, title: "New" }],
			earlier: [
				{ finding: 1, disposition: "fixed", reason: "Fixed." },
				{ finding: 2, disposition: "refuted", reason: "Confirmed." },
			],
		}),
	);
	const second = await run("--responses", join(repo, ".tmp/responses.md"));
	expect(second.code, second.stderr).toBe(0);
	expect(posts[1]!.runs[0]).toMatchObject({
		disputes: [
			{
				roundId: "codex:thread-1:1",
				finding: 2,
				title: "Other",
				body: FINDING.body,
				writer: { refutation: "Refuted.\nSee the test.", reviewerReply: "Confirmed." },
				peer: null,
				ruling: null,
			},
		],
	});
});
