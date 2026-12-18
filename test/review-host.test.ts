// `quest review --head` reviewing a commit range offline, as a reviewer host does, and `--reviewers`.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { afterEach, expect } from "bun:test";

import { REVIEW_HARNESSES } from "../packages/cli/src/harness";
import { REVIEWS } from "../packages/cli/src/models";
import { exportHead } from "../packages/cli/src/review";
import { SIZES } from "../packages/core/src/core";
import { FINDING, type Setup, fakes, git, only, quest, setup, write } from "./review-fakes";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "./stubs";

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

/** Every file under `dir` but the fakes' call log, by path, with a digest of its content. */
function files(dir: string, root = dir): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return entry.name === "calls" && dir === root ? [] : files(path, root);
		return [`${relative(root, path)} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`];
	});
}

/**
 * A bare repository holding the fixture's base and change commits, with no remote, beside a temporary directory and
 * a Kixel Quest sign-in the run must not use, with only `names`' fake CLIs found and every fetch refused.
 */
function mirror(...names: string[]): { s: Setup; bare: string; home: string; fetched: string[] } {
	const s = setup();
	const home = dirname(s.repo);
	const bare = join(home, "mirror.git");
	git(home, "init", "-q", "--bare", "-b", "main", bare);
	// The push would start Git's background maintenance there, whose lock file comes and goes while the test lists files.
	git(bare, "config", "receive.autogc", "false");
	git(s.repo, "push", "-q", bare, "main", "feature");
	stubEnv("XDG_RUNTIME_DIR", join(home, "run"));
	only(s, ...names);
	const fetched: string[] = [];
	stubGlobal("fetch", (input: string | URL | Request) => {
		fetched.push(String(input instanceof Request ? input.url : input));
		throw new Error("the network is denied");
	});
	return { s, bare, home, fetched };
}

const REVIEWER = ["--harness", "claude", "--model", "claude-opus-5-5", "--effort", "medium"];

fakes("a named reviewer reviews a bare repository's commit range offline, leaving nothing behind", async () => {
	const { s, bare, home, fetched } = mirror("claude");
	const before = files(home);
	const base = git(bare, "rev-parse", "main");
	const head = git(bare, "rev-parse", "feature");

	const run = await quest("--root", bare, "review", "--head", "feature", "--base", "main", ...REVIEWER, "--json");
	expect(run.stderr).toBe("");
	expect(run.code).toBe(0);
	const reviewed = JSON.parse(run.stdout);
	expect(reviewed).toMatchObject({
		reviewer: { harness: "claude", model: "claude-opus-5-5", effort: "medium" },
		base,
		mergeBase: base,
		head,
		score: 8,
		findings: [FINDING],
		notes: [],
	});

	// The review turn, then the findings turn, each in the head's checkout with the base's instructions and the diff.
	const calls = s.calls().filter((call) => call.argv[0] !== "auth");
	expect(calls.map((call) => call.stdin.split(" ").slice(0, 3).join(" "))).toEqual([
		`/code-review medium ${base}...HEAD`,
		expect.stringContaining("Report your review"),
	]);
	expect(calls.map((call) => call.lib)).toEqual(["export const x = 2;\n", "export const x = 2;\n"]);
	expect(calls[0]!.instructions).toContain("BASE-ROOT rule");
	expect(calls[0]!.stdin).toContain("BASE-REVIEW rule");
	expect(Object.values(calls[0]!.readable!)).toEqual([expect.stringContaining("+export const x = 2;")]);

	// No network, and no session, record, worktree, or workspace left behind.
	expect(fetched).toEqual([]);
	expect(files(home)).toEqual(before);
	expect(git(bare, "worktree", "list", "--porcelain")).toBe(`worktree ${bare}\nbare`);
});

fakes(
	"a range review fails loudly on a commit the repository lacks, an empty range, and a reviewer it does not name",
	async () => {
		const { s, bare, home } = mirror("claude");
		const before = files(home);

		const missing = await quest("--root", bare, "review", "--head", "nope", "--base", "main", ...REVIEWER);
		expect(missing.code).toBe(2);
		expect(missing.stderr).toBe(
			`error: --head nope names no commit in ${bare}; fetch it first, since the review reads no remote\n`,
		);

		const head = git(bare, "rev-parse", "feature");
		const nothing = await quest("--root", bare, "review", "--head", "main", "--base", "feature", ...REVIEWER);
		expect(nothing.code).toBe(2);
		expect(nothing.stderr).toBe(
			`error: ${head} already holds ${git(bare, "rev-parse", "main")}, so the range has no change\n`,
		);
		expect(s.calls()).toEqual([]);

		const unnamed = await quest(
			"--root",
			bare,
			"review",
			"--head",
			"feature",
			"--base",
			"main",
			"--harness",
			"claude",
		);
		expect(unnamed.code).toBe(2);
		expect(unnamed.stderr).toContain(
			"--head needs --base naming the base commit, and --harness, --model, and --effort",
		);

		const extra = await quest(
			"--root",
			bare,
			"review",
			"--head",
			"feature",
			"--base",
			"main",
			...REVIEWER,
			"--new",
		);
		expect(extra.code).toBe(2);
		expect(extra.stderr).toContain("so it takes only --base, --harness, --model, --effort, and --json");
		expect(files(home)).toEqual(before);
	},
);

fakes("a declined offline review is an incomplete verdict, not a harness outage", async () => {
	const { bare } = mirror("claude");
	stubEnv("FAKE_REPLY", JSON.stringify({ reviewed: false, rationale: "Declined." }));
	const run = await quest("--root", bare, "review", "--head", "feature", "--base", "main", ...REVIEWER, "--json");
	expect(run.code).toBe(1);
	expect(run.stdout).toBe("");
	expect(run.stderr).toContain("reviewed=false");
});

fakes("a range reviewer at its usage limit prints its reset as a field", async () => {
	const { bare, home } = mirror("claude");
	const before = files(home);
	stubEnv("FAKE_LIMITED", "1");

	const run = await quest("--root", bare, "review", "--head", "feature", "--base", "main", ...REVIEWER, "--json");
	expect(run.code).toBe(3);
	expect(run.stderr).toBe("error: claude hit its usage limit; resets 2030-03-17T17:46:40Z\n");
	expect(JSON.parse(run.stdout)).toEqual({
		unavailable: {
			harness: "claude",
			state: "limited",
			model: "claude-opus-5-5",
			resets: "2030-03-17T17:46:40Z",
			error: "claude hit its usage limit; resets 2030-03-17T17:46:40Z",
		},
	});
	expect(files(home)).toEqual(before);
});

fakes("--reviewers lists every level's reviewers and whether each harness can run, with no model call", async () => {
	const { s, fetched } = mirror("claude");
	const run = await quest("--root", s.repo, "review", "--reviewers", "--json");
	expect(run.stderr).toBe("");
	expect(run.code).toBe(0);
	const { reviewers, harnesses } = JSON.parse(run.stdout);
	const named = SIZES.flatMap((level) => REVIEWS[level].models.map((e) => `${e.harness} ${e.model} ${e.effort}`));
	expect(
		reviewers.map((e: { harness: string; model: string; effort: string }) => `${e.harness} ${e.model} ${e.effort}`),
	).toEqual([...new Set([...named, "claude claude-opus-5-5 xhigh"])]);
	expect(harnesses.map((h: { harness: string }) => h.harness)).toEqual([...REVIEW_HARNESSES]);
	expect(harnesses).toEqual([
		{ harness: "claude", state: "ready" },
		{ harness: "codex", state: "missing", error: expect.stringContaining("codex") },
		{ harness: "agy", state: "missing", error: expect.stringContaining("agy") },
	]);
	// Only the login check ran.
	expect(s.calls().map((call) => call.argv.slice(0, 2))).toEqual([["auth", "status"]]);
	expect(fetched).toEqual([]);

	stubEnv("FAKE_LOGGED_OUT", "1");
	const out = await quest("--root", s.repo, "review", "--reviewers");
	expect(out.code).toBe(0);
	expect(out.stdout).toContain(
		"harness claude logged-out claude is not logged in to its default profile (CLAUDE_CONFIG_DIR is unset); run `claude auth login`\n",
	);

	const extra = await quest("--root", s.repo, "review", "--reviewers", "--harness", "claude");
	expect(extra.code).toBe(2);
	expect(extra.stderr).toBe("error: --reviewers runs no reviewer, so it takes only --json\n");
});

fakes("a range review runs no hook or filter the repository's or user's Git configuration names", async () => {
	const { s, bare, home } = mirror("claude");
	// The head plants a hook and a filter, which the mirror's and the user's own configuration would run on checkout.
	const ran = join(home, "ran");
	const script = `#!/bin/sh\necho "$0" >> ${ran}\ncat\n`;
	git(s.repo, "checkout", "-q", "feature");
	write(s.repo, "hooks/post-index-change", script);
	write(s.repo, "hooks/post-checkout", script);
	chmodSync(join(s.repo, "hooks/post-index-change"), 0o755);
	chmodSync(join(s.repo, "hooks/post-checkout"), 0o755);
	write(s.repo, ".gitattributes", "*.ts filter=planted\n");
	git(s.repo, "add", "-A");
	git(s.repo, "commit", "-qm", "plant");
	git(s.repo, "push", "-q", bare, "feature");
	const filter = join(home, "filter");
	writeFileSync(filter, script);
	chmodSync(filter, 0o755);
	git(bare, "config", "core.hooksPath", "hooks");
	git(bare, "config", "filter.planted.smudge", filter);
	const global = join(home, "gitconfig");
	writeFileSync(global, `[core]\n\thooksPath = hooks\n[filter "planted"]\n\tsmudge = ${filter}\n`);
	stubEnv("GIT_CONFIG_GLOBAL", global);

	const run = await quest("--root", bare, "review", "--head", "feature", "--base", "main", ...REVIEWER, "--json");
	expect(run.stderr).toBe("");
	expect(run.code).toBe(0);
	expect(existsSync(ran)).toBe(false);
	// The reviewer read the head's files as committed.
	expect(s.calls().filter((call) => call.argv[0] !== "auth")[0]!.lib).toBe("export const x = 2;\n");
});

fakes("both offline modes accept the session quest's own Claude Code hook appends", async () => {
	const { bare } = mirror("claude");
	const hooked = ["--claude-session", "11111111-2222-3333-4444-555555555555"];
	const range = await quest("--root", bare, "review", "--head", "feature", "--base", "main", ...REVIEWER, ...hooked);
	expect(range.stderr).toBe("");
	expect(range.code).toBe(0);
	const listed = await quest("--root", bare, "review", "--reviewers", ...hooked);
	expect(listed.stderr).toBe("");
	expect(listed.code).toBe(0);
});

fakes("--reviewers reports a harness missing whatever gateway it would take", async () => {
	const { s } = mirror("claude");
	stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:4000/v1");
	stubEnv("CODEX_API_KEY", "gateway-key");
	const run = await quest("--root", s.repo, "review", "--reviewers", "--json");
	expect(run.code).toBe(0);
	expect(JSON.parse(run.stdout).harnesses).toContainEqual({
		harness: "codex",
		state: "missing",
		error: expect.stringContaining("codex"),
	});
});

fakes("a range review from inside a checkout follows the rules at its top", async () => {
	const { s } = mirror("claude");
	const sub = join(s.repo, "sub");
	mkdirSync(sub);
	const run = await quest("--root", sub, "review", "--head", "feature", "--base", "main", ...REVIEWER, "--json");
	expect(run.stderr).toBe("");
	expect(run.code).toBe(0);
	const [first] = s.calls().filter((call) => call.argv[0] !== "auth");
	expect(first!.instructions).toContain("BASE-ROOT rule");
	expect(first!.stdin).toContain("BASE-REVIEW rule");
});

fakes("the reviewer's own git in a kept head checkout runs no hook the user's configuration names", () => {
	const { s, home } = mirror();
	git(s.repo, "checkout", "-q", "feature");
	const ran = join(home, "ran");
	write(s.repo, ".githooks/post-index-change", `#!/bin/sh\necho ran >> ${ran}\n`);
	chmodSync(join(s.repo, ".githooks/post-index-change"), 0o755);
	git(s.repo, "add", "-A");
	git(s.repo, "commit", "-qm", "plant");
	const global = join(home, "gitconfig");
	writeFileSync(global, "[core]\n\thooksPath = .githooks\n");
	stubEnv("GIT_CONFIG_GLOBAL", global);
	const checkout = join(home, "checkout");
	exportHead(s.repo, "feature", checkout, "keep");
	// Refreshing the export's index, as a reviewer's `git status` does, writes it, which runs post-index-change.
	git(checkout, "update-index", "--refresh");
	expect(git(checkout, "status", "--porcelain")).toBe("");
	expect(git(checkout, "rev-parse", "HEAD")).toBe(git(s.repo, "rev-parse", "feature"));
	expect(existsSync(ran)).toBe(false);
});
