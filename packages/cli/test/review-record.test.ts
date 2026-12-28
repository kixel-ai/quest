import { afterEach, expect, spyOn } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Status } from "@kixel-ai/quest-core/forge";
import * as status from "@kixel-ai/quest-github/status";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { FINDING, fakes, git, quest, setup, write } from "./review-fakes";
import { onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

fakes("the review post counts both sides of renames", async () => {
	const { repo } = setup();
	git(repo, "mv", "src/AGENTS.md", "docs/CODEOWNERS");
	write(repo, ".github/workflows/check.yml", "name: check");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "move instructions");
	const { posts } = onGitHub(repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Fix.", findings: [FINDING] }));
	const result = await quest("--root", repo, "review", "--harness", "codex");
	expect(result.code, result.stderr).toBe(0);
	for (const absent of ["decisions", "disputes", "checkpoint"]) expect(posts[0]?.runs[0]).not.toHaveProperty(absent);
	expect(posts[0]?.runs[0]).toMatchObject({
		authorAccess: "write",
		changedRules: true,
		changedCodeowners: true,
		changedGithub: true,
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

fakes("the review post separates notes from findings", async () => {
	const { repo } = setup();
	const { posts } = onGitHub(repo, [{ number: 7, body: "" }]);
	const note = { ...FINDING, severity: "low", line: null, title: "Naming", body: "Use a clearer name." };
	stubEnv(
		"FAKE_REPLY",
		JSON.stringify({ score: 7, rationale: "Fix.", findings: [FINDING, note, { ...FINDING, title: "Other" }] }),
	);
	const run = await quest("--root", repo, "review", "--harness", "codex");
	expect(run.code, run.stderr).toBe(0);
	expect(posts[0]!.runs[0]!.rounds[0]).toMatchObject({
		findings: [{ body: FINDING.body }, { title: "Other" }],
		notes: [{ path: note.file, start: null, end: null, title: note.title, body: note.body, severity: "low" }],
	});
});

fakes("each run posts under its own key, which a replay keeps", async () => {
	const { repo } = setup();
	const { posts } = onGitHub(repo, [{ number: 7, body: "" }]);
	const clean = JSON.stringify({ reviewed: true, score: 8, rationale: "Clean.", findings: [] });
	const run = async (...args: string[]) => {
		const result = await quest("--root", repo, "review", "--size", "S", ...args);
		expect(result.code, result.stderr).toBe(0);
	};
	stubEnv("FAKE_CODEX_REPLY", clean);
	await run();
	write(repo, ".tmp/responses.md", "The test covers this.");
	const responses = ["--responses", join(repo, ".tmp/responses.md")];
	stubEnv("FAKE_DISPOSITION", "open");
	await run(...responses);
	stubEnv("FAKE_DISPOSITION", "fixed");
	stubEnv("FAKE_REPLY", clean);
	await run(...responses);
	await run();
	// Ingest keys each run by its first turn. A replay must keep the latest key.
	const keys = posts.map(({ runs }) => {
		const run = runs[0]!;
		if ("carried" in run) throw new Error("unexpected carry");
		const first = run.rounds[0]!;
		return `${first.harness}:${first.session}:${first.round}`;
	});
	expect(keys).toHaveLength(4);
	expect(new Set(keys.slice(0, 3)).size).toBe(3);
	expect(keys[3]).toBe(keys[2]!);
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

fakes("--if-needed replaces a clean stored writer round that attested no gates", async () => {
	const { repo } = setup();
	const { statuses } = onGitHub(repo, [{ number: 7, body: "" }]);
	const head = git(repo, "rev-parse", "HEAD");
	const clean = { score: 9, rationale: "Lands.", findings: [] };
	stubEnv("FAKE_REPLY", JSON.stringify(clean));
	const first = await quest("--root", repo, "review");
	expect(first.code, first.stderr).toBe(0);
	expect(statuses.at(-1)?.description).toBe("Review: passed");
	const read = spyOn(status, "pullRequestStatuses").mockResolvedValue([
		{
			head,
			author: { login: "acme", access: "write" },
			landingStopped: null,
			reviewRecord: { state: "current", head, localReview: true, askFirst: null },
			checks: { failing: [] },
			decisions: "clear",
		} as unknown as Status,
	]);
	try {
		stubEnv("FAKE_REPLY", JSON.stringify({ ...clean, askFirst: [] }));
		const next = await quest("--root", repo, "review", "--if-needed");
		expect(next.code, next.stderr).toBe(0);
		expect(statuses.at(-1)?.description).toBe("Review: passed, asks none");
	} finally {
		read.mockRestore();
	}
});

fakes("a passing status attests the Ask first gates every reviewer judged, and keeps one tripped earlier", async () => {
	const { repo } = setup();
	const { statuses, permissions } = onGitHub(repo, [{ number: 7, body: "" }]);
	permissions.acme = "write";
	const review = async (askFirst?: string[]) => {
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Lands.", findings: [], askFirst }));
		const result = await quest("--root", repo, "review");
		expect(result.code, result.stderr).toBe(0);
		return { stdout: result.stdout, description: statuses.at(-1)?.description };
	};
	const next = (text: string) => {
		write(repo, "src/lib.ts", text);
		git(repo, "commit", "-qam", "change");
	};
	// A reply that judged none of them attests nothing rather than failing the review.
	expect((await review()).description).toBe("Review: passed");
	next("export const x = 5;\n");
	const clean = await review([]);
	expect(clean.description).toBe("Review: passed, asks none");
	expect(clean.stdout).toContain("\nask-first none\n");
	next("export const x = 6;\n");
	expect((await review(["pivot"])).description).toBe("Review: passed, asks pivot");
	// A later round reads less, so its silence does not clear the gate.
	next("export const x = 7;\n");
	expect((await review([])).description).toBe("Review: passed, asks pivot");
	next("export const x = 8;\n");
	const unknown = JSON.stringify({ score: 9, rationale: "Lands.", findings: [], askFirst: ["vibes"] });
	stubEnv("FAKE_REPLY", unknown);
	expect((await quest("--root", repo, "review")).code).not.toBe(0);
});
