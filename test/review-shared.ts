// Helpers the review test files share; test/review.test.ts and review-*.test.ts are one suite split so
// `bun test --parallel` runs it on every core.

import { join } from "node:path";
import { expect } from "bun:test";

import { type ReviewUpload, parseReviews } from "../src/core";
import { KIXEL, type Call, git } from "./review-fakes";
import { stubEnv, stubGlobal } from "./stubs";

// Codex prints its reset in the local time zone, which this process shares.
export const codexReset = new Date(2026, 10, 5, 15, 15).toISOString().replace(".000Z", "Z");

/**
 * Point the fixture's origin at `acme/widget` on GitHub, still fetched from its local copy, and answer the
 * API with `pulls` as the open PRs from `acme:<branch>` into main. With `fork`, `acme/widget` is a fork of
 * `upstream/widget`, whose root holds the quest tree, and the PRs are upstream's. Returns the PR bodies
 * each PATCH wrote.
 */
/** What a run on GitHub alone prints, since `onGitHub` keeps the reads of a repository Kixel Quest serves there. */
export const OVERRIDDEN = `quest: QUEST_FORGE=github spends your GitHub quota on reads Kixel Quest (${KIXEL}) may serve; set it only to rerun a command Kixel Quest failed\n`;

/** An open PR from `feature` into `main`, from `acme/widget` unless `head` names another repository. */
export type FakePull = {
	number: number;
	body: string | null;
	head?: string;
	sha?: string;
	/** Its author, an owner of `acme/widget` named acme by default. */
	author?: { login: string; association: string };
};

export function onGitHub(
	repo: string,
	pulls: FakePull[],
	fork = false,
): { body: string }[] & {
	statuses: { sha: string; state: string; context: string; description: string; target_url: string }[];
	posts: ReviewUpload[];
} {
	const local = git(repo, "remote", "get-url", "origin");
	git(repo, "remote", "set-url", "origin", "https://github.com/acme/widget.git");
	git(repo, "config", `url.${local}.insteadOf`, "https://github.com/acme/widget.git");
	const owner = fork ? "upstream" : "acme";
	const writes = Object.assign([] as { body: string }[], {
		statuses: [] as { sha: string; state: string; context: string; description: string; target_url: string }[],
		posts: [] as ReviewUpload[],
	});
	const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
	const info = (login: string, parent: string | null) => ({
		owner: { login },
		name: "widget",
		fork: parent !== null,
		...(parent === null ? {} : { parent: { owner: { login: parent }, name: "widget" } }),
		default_branch: "main",
		clone_url: `https://github.com/${login}/widget.git`,
		ssh_url: `git@github.com:${login}/widget.git`,
	});
	stubEnv("GH_TOKEN", "token");
	stubEnv("QUEST_FORGE", "github");
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		const url = new URL(input);
		if (url.origin === KIXEL) {
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
			// It serves the repository, whose reads QUEST_FORGE keeps on GitHub.
			if (url.pathname === "/forge") return json({ login: "agent", repositories: [`${owner}/widget`] });
			if (url.pathname === "/reviews" && init?.method === "POST") {
				const upload = parseReviews(JSON.parse(String(init.body)));
				writes.posts.push(upload);
				return json({ runs: upload.runs.length, outcomes: upload.outcomes.length });
			}
		}
		if (url.pathname === "/repos/acme/widget") return json(info("acme", fork ? "upstream" : null));
		if (url.pathname === "/repos/upstream/widget") return json(info("upstream", null));
		if (url.pathname.startsWith("/repos/upstream/widget/contents/"))
			return url.pathname.endsWith("/contents/quest/README.md") ? json({}) : json({}, 404);
		if (url.pathname === `/repos/${owner}/widget/pulls`) {
			expect(url.searchParams.get("state")).toBe("open");
			const row = ({ head, sha, author: _, ...p }: FakePull, ref: string, base: string) => ({
				...p,
				html_url: `https://github.com/${owner}/widget/pull/${p.number}`,
				head: { ref, repo: { full_name: head ?? "acme/widget" }, ...(sha === undefined ? {} : { sha }) },
				base: { ref: base },
				draft: false,
				created_at: "2026-10-01T00:00:00Z",
				updated_at: "2026-10-01T00:00:00Z",
			});
			// The record's PR among others: one from another branch, and one from the same branch into another base.
			return json([
				...pulls.map((p) => row(p, "feature", "main")),
				row({ number: 90, body: "other" }, "other", "main"),
				row({ number: 91, body: "other" }, "feature", "release"),
			]);
		}
		const patched = new RegExp(`^/repos/${owner}/widget/pulls/(\\d+)$`).exec(url.pathname);
		if (patched && init?.method === "PATCH") {
			const { body } = JSON.parse(String(init.body)) as { body: string };
			writes.push({ body });
			pulls.find((p) => p.number === Number(patched[1]))!.body = body;
			return json({});
		}
		const attested = new RegExp(`^/repos/${owner}/widget/statuses/([0-9a-f]{40})$`).exec(url.pathname);
		if (attested && init?.method === "POST") {
			writes.statuses.push({ sha: attested[1]!, ...JSON.parse(String(init.body)) });
			return json({}, 201);
		}
		if (patched && (init?.method ?? "GET") === "GET") {
			const pull = pulls.find((p) => p.number === Number(patched[1]))!;
			return json({
				body: pull.body,
				user: { login: pull.author?.login ?? "acme", type: "User" },
				author_association: pull.author?.association ?? "OWNER",
			});
		}
		throw new Error(`unexpected ${init?.method ?? "GET"} ${url.pathname}`);
	});
	return writes;
}

/** A risk file whose `## High` list holds `high`, after a line of prose the classifier reads. */
export const riskFile = (high: string[]) =>
	[
		"# Risk",
		"",
		"CUSTOMER-PROSE: the averaging library ships to paying customers.",
		"",
		"## High",
		"",
		...high,
		"",
	].join("\n");

/** The turns that ran the classifier, Haiku, rather than a reviewer. */
export const classifying = (calls: Call[]) => calls.filter((call) => call.argv.includes("claude-haiku-5-5"));

export const reviewersOf = (out: string) => out.split("\n").filter((line) => line.startsWith("reviewer "));

/** Push a commit that `change` makes to origin's main, returning its SHA. */
export function moveBase(repo: string, change: (dir: string) => void): string {
	const base = join(repo, "..", "base");
	git(repo, "worktree", "add", "-q", base, "origin/main");
	change(base);
	git(base, "add", "-A");
	git(base, "commit", "-qm", "move the base");
	git(base, "push", "-q", "origin", "HEAD:main");
	return git(base, "rev-parse", "HEAD");
}
