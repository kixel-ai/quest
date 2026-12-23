import { afterEach, expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { FINDING, fakes, git, quest, setup, write } from "./review-fakes";
import { onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

fakes("the review post counts both sides of renames and the reviewed checkpoint", async () => {
	const { repo } = setup();
	git(repo, "mv", "src/AGENTS.md", "docs/CODEOWNERS");
	write(repo, ".github/workflows/check.yml", "name: check");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "move instructions");
	const { posts } = onGitHub(repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Fix.", findings: [FINDING] }));
	const result = await quest("--root", repo, "review", "--harness", "codex");
	expect(result.code, result.stderr).toBe(0);
	expect(posts[0]?.runs[0]).not.toHaveProperty("decisions");
	expect(posts[0]?.runs[0]).toMatchObject({
		authorAccess: "write",
		changedRules: true,
		changedCodeowners: true,
		changedGithub: true,
		checkpoint: { round: 1, locked: false, remaining: 0, afkUnlocked: false, scores: { pick: 7 } },
	});
});

fakes("nested Claude settings count as changed instructions", async () => {
	const { repo } = setup();
	write(repo, "src/.claude/settings.local.json", "{}");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "change settings");
	const { posts } = onGitHub(repo, [{ number: 7, body: "" }]);
	const result = await quest("--root", repo, "review", "--harness", "codex");
	expect(result.code, result.stderr).toBe(0);
	expect(posts[0]?.runs[0]?.changedRules).toBe(true);
});

fakes("the rules Quest ships count as changed instructions", async () => {
	const { repo } = setup();
	const shipped = "packages/cli/assets/CONTEXT.md";
	expect(existsSync(join(import.meta.dirname, "../../..", shipped))).toBe(true);
	write(repo, shipped, "# Context");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "change the shipped context");
	const { posts } = onGitHub(repo, [{ number: 7, body: "" }]);
	const result = await quest("--root", repo, "review", "--harness", "codex");
	expect(result.code, result.stderr).toBe(0);
	expect(posts[0]?.runs[0]?.changedRules).toBe(true);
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
	write(repo, ".tmp/responses.md", "#1: Fixed.\n#2: Refuted.\nSee the test.\n");
	stubEnv(
		"FAKE_REPLY",
		JSON.stringify({
			score: 8,
			rationale: "New issue.",
			findings: [FINDING],
			earlier: [
				{ finding: 1, disposition: "open", refutation: null, reason: "Still broken." },
				{ finding: 2, disposition: "refuted", refutation: "Refuted.\nSee the test.", reason: "Confirmed." },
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

fakes("each run posts only its own disputes under its own key", async () => {
	const { repo } = setup();
	const { posts } = onGitHub(repo, [{ number: 7, body: "" }]);
	const clean = JSON.stringify({
		reviewed: true,
		score: 10,
		rationale: "Clean.",
		recommendation: null,
		findings: [],
	});
	stubEnv("FAKE_CODEX_REPLY", clean);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Needs work.", findings: [FINDING] }));
	const run = (...args: string[]) => quest("--root", repo, "review", "--size", "S", ...args);
	const first = await run();
	expect(first.code, first.stderr).toBe(0);
	stubEnv("FAKE_REPLY", undefined);
	stubEnv("FAKE_CODEX_REPLY", JSON.stringify({ reviewed: true, score: 7, rationale: "Needs work.", findings: [] }));
	const respond = () => run("--responses", join(repo, ".tmp/responses.md"));
	write(repo, ".tmp/responses.md", "The test covers this.");
	stubEnv("FAKE_DISPOSITION", "open");
	stubEnv("FAKE_REFUTATIONS", JSON.stringify({ 1: "The test covers this." }));
	const second = await respond();
	expect(second.code, second.stderr).toBe(0);
	const dispute = {
		roundId: `claude:${posts[0]!.runs[0]!.rounds[1]!.session}:1`,
		writer: { refutation: "The test covers this." },
	};
	expect(posts[1]!.runs[0]).toMatchObject({ disputes: [dispute] });
	write(repo, ".tmp/responses.md", "Fixed.");
	stubEnv("FAKE_REPLY", clean);
	stubEnv("FAKE_CODEX_REPLY", clean);
	stubEnv("FAKE_REFUTATIONS", undefined);
	stubEnv("FAKE_DISPOSITION", "fixed");
	const third = await respond();
	expect(third.code, third.stderr).toBe(0);
	expect(posts[2]!.runs[0]).toMatchObject({ outcome: "passed", disputes: [] });
	const repeat = await run();
	expect(repeat.code, repeat.stderr).toBe(0);
	// Ingest keys each run by its first turn. A replay must keep the latest key.
	const checkpoints = new Map(
		posts.map(({ runs }) => {
			const run = runs[0]!;
			if ("carried" in run) throw new Error("unexpected carry");
			const first = run.rounds[0]!;
			return [`${first.harness}:${first.session}:${first.round}`, run.checkpoint?.round];
		}),
	);
	expect([...checkpoints.values()]).toEqual([1, 2, 3]);
});

fakes("quest review only needs REST for the status writes on an uncontested head", async () => {
	const { repo } = setup();
	const writes = onGitHub(repo, [{ number: 7, body: "" }]);
	const github = globalThis.fetch;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		const url = new URL(input);
		if (url.host === "api.github.com" && url.pathname !== "/graphql" && init?.method !== "POST")
			return new Response("core quota exhausted", { status: 403 });
		return github(input, init);
	});
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Ready.", findings: [] }));
	const run = await quest("--root", repo, "review");
	expect(run.code, run.stderr).toBe(0);
	expect(writes.statuses.map((row) => row.state)).toEqual(["success"]);
});
