// Fake-GitHub tests for unreported checks, optional pending checks, opt-out repos, and changes_requested across
// `quest next`, `quest next --apply`, `quest pr ready`, and `quest pr land`, plus unit tests for `expectsPrChecks`.

import { expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { REVIEW_CONTEXT } from "@kixel-ai/quest-core/pr-policy";
import type { Infer } from "@kixel-ai/quest-protocol/schema";
import type { NextAction } from "../src/pr/next/action";
import type { applyOutput } from "../src/pr/next/apply";
import { expectedPrWorkflows } from "../src/pr/next/checks";
import { UPSTREAM } from "./claim-fakes";
import { ExternalGitHub } from "./external-github";
import { initRepository, tempDir } from "./fixture";
import { config } from "./gate-shared";
import { write } from "./review-fakes";

const which = (name: string) => execFileSync("which", [name], { encoding: "utf8" }).trim();
const TOOLS =
	process.platform === "win32"
		? []
		: ["cat", "mkfifo", "nice", "ps", "sh", "true", process.platform === "darwin" ? "lockf" : "flock"].map(
				(name) => [name, which(name)] as const,
			);
const ENTRY = fileURLToPath(new URL("external-entry.ts", import.meta.url));
const QUEST = "quest/m0/two.md";

type Applied = Infer<typeof applyOutput>;

/** Build an isolated local repository backed by `ExternalGitHub` and run real `quest` commands against it. */
async function setupRepo(baseFiles: Record<string, string> = {}) {
	const root = tempDir();
	const at = (name: string) => join(root, name);
	for (const name of ["bin", "home", "tmp"]) mkdirSync(at(name));
	const command = (name: string, body: string) =>
		writeFileSync(join(at("bin"), name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });

	const bare = initRepository(undefined, { bare: true });
	const github = new ExternalGitHub(bare);
	for (const [name, path] of TOOLS) symlinkSync(path, join(at("bin"), name));
	command("git", `export GIT_ALLOW_PROTOCOL=file\nexec "${which("git")}" -c "url.${bare}.insteadOf=${UPSTREAM}" "$@"`);
	writeFileSync(join(at("home"), ".gitconfig"), "[user]\n\tname = Writer\n\temail = writer@example.com\n");

	const env = {
		HOME: at("home"),
		PATH: at("bin"),
		TMPDIR: at("tmp"),
		GH_TOKEN: "token",
		EXTERNAL_GITHUB: await github.listen(),
		EXTERNAL_ESCAPES: at("escapes"),
	};

	const runQuest = async (cwd: string, args: string[], extra: Record<string, string> = {}) => {
		const child = spawn(process.execPath, ["--no-env-file", config, ENTRY, ...args], {
			cwd,
			env: { ...env, ...extra },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let [stdout, stderr] = ["", ""];
		child.stdout.setEncoding("utf8").on("data", (text: string) => {
			stdout += text;
		});
		child.stderr.setEncoding("utf8").on("data", (text: string) => {
			stderr += text;
		});
		const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
		expect(github.unmodeled).toEqual([]);
		return { code, stdout, stderr };
	};
	const quest = async (cwd: string, args: string[]): Promise<string> => {
		const result = await runQuest(cwd, args);
		expect({ args, code: result.code, stderr: result.stderr }).toEqual({ args, code: 0, stderr: "" });
		return result.stdout;
	};
	const git = (cwd: string, ...args: string[]) =>
		execFileSync(join(at("bin"), "git"), ["-C", cwd, ...args], { env, encoding: "utf8", stdio: "pipe" }).trim();

	git(root, "clone", "-q", UPSTREAM, "project");
	const work = at("project");
	write(work, "src/lib.ts", "export const x = 1;\n");
	write(work, "quest/README.md", "# Quests\n\n## Goal\n\nAll.\n");
	write(work, "quest/m0/README.md", "# M0\n\n## Goal\n\nFirst release.\n");
	write(work, QUEST, "# [S] Make x two\n\n## Goal\n\n`x` is 2.\n");
	for (const [path, text] of Object.entries(baseFiles)) write(work, path, text);
	git(work, "add", "-A");
	git(work, "commit", "-qm", "Set up repository");
	git(work, "push", "-q", "origin", "HEAD:main");
	const baseSha = git(work, "rev-parse", "HEAD");

	/** Open a ready, reviewed PR that modifies `changes` (and finishes `QUEST`). */
	const openReviewedPr = async (changes: Record<string, string>) => {
		const [url, worktree] = (await quest(work, ["start", QUEST])).trimEnd().split("\n") as [string, string];
		for (const [path, text] of Object.entries(changes)) write(worktree, path, text);
		git(worktree, "rm", "-q", QUEST);
		git(worktree, "add", "-A");
		git(worktree, "commit", "-qm", "feat: update");
		git(worktree, "push", "-q", "origin", "HEAD");
		const head = git(worktree, "rev-parse", "HEAD");
		github.post(head, {
			context: REVIEW_CONTEXT,
			state: "success",
			description: "Review: passed, asks none",
			target_url: `https://github.com/example/project/compare/${baseSha}...${head}`,
		});
		const readyOut = await quest(worktree, ["pr", "ready", url]);
		return { url, worktree, head, readyOut };
	};

	const next = async () => JSON.parse(await quest(work, ["next", "--json"])) as NextAction[];
	const apply = async () => JSON.parse(await quest(work, ["next", "--apply", "--json"])) as Applied;
	return { github, quest, runQuest, git, work, openReviewedPr, next, apply };
}

const expectsPrChecks = (
	workflows: readonly string[],
	pr: { base: string; branch: string; fork?: boolean; files: readonly string[] | null },
) =>
	expectedPrWorkflows(
		workflows.map((text, index) => ({ path: `.github/workflows/w${index}.yml`, text })),
		pr,
	).length > 0;

test("expectedPrWorkflows distinguishes PR workflows, path filters, queue/manual workflows, and undecidable filters", () => {
	const pr = { base: "main", branch: "quest/m0/two", fork: false, files: ["src/lib.ts"] };
	expect(expectsPrChecks([], pr)).toBe(false);
	expect(expectsPrChecks(["on: merge_group\njobs:\n  q:\n    runs-on: linux\n"], pr)).toBe(false);
	expect(expectsPrChecks(["on: workflow_dispatch\njobs:\n  m:\n    runs-on: linux\n"], pr)).toBe(false);
	expect(expectsPrChecks(["on: schedule\njobs:\n  s:\n    runs-on: linux\n"], pr)).toBe(false);
	expect(expectsPrChecks(["on: pull_request\njobs: {}\n"], pr)).toBe(false);
	expect(expectsPrChecks(["on: pull_request\njobs:\n  ci:\n    runs-on: linux\n"], pr)).toBe(true);
	expect(expectsPrChecks(["on:\n  push:\n    branches: [main]\njobs:\n  ci:\n    runs-on: linux\n"], pr)).toBe(false);
	expect(expectsPrChecks(["on:\n  push:\n    branches: ['quest/**']\njobs:\n  ci:\n    runs-on: linux\n"], pr)).toBe(
		true,
	);
	expect(
		expectsPrChecks(["on:\n  push:\n    branches: ['quest/**']\njobs:\n  ci:\n    runs-on: linux\n"], {
			...pr,
			fork: true,
		}),
	).toBe(false);

	// `paths` and `paths-ignore` match changed files cleanly, including GitHub's `**.md` and `!` negations.
	const srcOnly = "on:\n  pull_request:\n    paths:\n      - 'src/**'\njobs:\n  ci:\n    runs-on: linux\n";
	expect(expectsPrChecks([srcOnly], { ...pr, files: ["src/lib.ts"] })).toBe(true);
	expect(expectsPrChecks([srcOnly], { ...pr, files: ["docs/guide.md", "quest/m0/two.md"] })).toBe(false);

	const ignoreDocs =
		"on:\n  pull_request:\n    paths-ignore:\n      - 'docs/**'\n      - '**.md'\njobs:\n  ci:\n    runs-on: linux\n";
	expect(expectsPrChecks([ignoreDocs], { ...pr, files: ["docs/guide.md", "README.md", "quest/m0/two.md"] })).toBe(
		false,
	);
	expect(expectsPrChecks([ignoreDocs], { ...pr, files: ["docs/guide.md", "src/lib.ts"] })).toBe(true);

	const negated =
		"on:\n  pull_request:\n    paths:\n      - '**'\n      - '!docs/**'\njobs:\n  ci:\n    runs-on: linux\n";
	expect(expectsPrChecks([negated], { ...pr, files: ["docs/guide.md"] })).toBe(false);
	expect(expectsPrChecks([negated], { ...pr, files: ["docs/guide.md", "src/lib.ts"] })).toBe(true);

	// Path-filtered `push` workflows are evaluated by GitHub on the latest push only, never the full PR diff, so they
	// stay undecidable (`maybe` -> non-blocking) rather than deadlocking after a follow-up docs/quest commit.
	expect(
		expectsPrChecks(
			["on:\n  push:\n    branches: ['quest/**']\n    paths: ['src/**']\njobs:\n  ci:\n    runs-on: linux\n"],
			pr,
		),
	).toBe(false);

	// Undecidable `maybe` filters (partial `types`, exotic glob syntax, unreadable YAML, unlisted files) never deadlock.
	expect(expectsPrChecks(["on:\n  pull_request:\n    types: [labeled]\njobs:\n  ci:\n    runs-on: linux\n"], pr)).toBe(
		false,
	);
	expect(
		expectsPrChecks(["on:\n  pull_request:\n    types: [synchronize]\njobs:\n  ci:\n    runs-on: linux\n"], pr),
	).toBe(false);
	expect(expectsPrChecks(["on:\n  pull_request:\n    types: [opened]\njobs:\n  ci:\n    runs-on: linux\n"], pr)).toBe(
		false,
	);
	expect(
		expectsPrChecks(["on:\n  pull_request:\n    types: [opened, synchronize]\njobs:\n  ci:\n    runs-on: linux\n"], pr),
	).toBe(true);
	expect(
		expectsPrChecks(["on:\n  pull_request:\n    paths: ['src/[a-z]/**']\njobs:\n  ci:\n    runs-on: linux\n"], pr),
	).toBe(false);
	expect(expectsPrChecks(["on: ["], pr)).toBe(false);
	expect(expectsPrChecks([srcOnly], { ...pr, files: null })).toBe(false);
});

test("quest next --apply and quest pr land wait on unreported and pending optional checks, ignoring unrelated passing statuses and in-progress suites", async () => {
	const { github, runQuest, openReviewedPr, next, apply } = await setupRepo({
		".github/workflows/ci.yml": "on:\n  pull_request:\njobs:\n  test:\n    runs-on: ubuntu-latest\n",
	});
	const { url, worktree, head, readyOut } = await openReviewedPr({ "src/lib.ts": "export const x = 2;\n" });
	expect(readyOut).toContain("not landed:");
	expect(github.pulls).toMatchObject([{ draft: false, state: "open" }]);

	// Before CI reports anything, `quest next`, `quest next --apply`, and `quest pr land` all refuse/wait.
	// Even an incomplete `/actions/workflows` listing (`{"total_count":1,"workflows":[]}`) must keep expecting ci.yml.
	github.incompleteWorkflows = true;
	expect(await next()).toMatchObject([{ action: "wait", pr: url, head, reasons: [{ code: "checks_unreported" }] }]);
	expect(await apply()).toMatchObject({
		applied: [],
		errors: [],
		remaining: [{ action: "wait", pr: url, head, reasons: [{ code: "checks_unreported" }] }],
	});
	const directUnreported = await runQuest(worktree, ["pr", "land", url, head]);
	expect(directUnreported.code).toBe(3);
	expect(directUnreported.stderr).toContain(".github/workflows/ci.yml");
	expect(github.pulls).toMatchObject([{ state: "open" }]);
	github.incompleteWorkflows = false;

	// An unrelated passing status (e.g. CLA) must NOT clear the expected `.github/workflows/ci.yml` workflow.
	github.post(head, { context: "license/cla", state: "success" });
	expect(await next()).toMatchObject([{ action: "wait", pr: url, head, reasons: [{ code: "checks_unreported" }] }]);
	const directAfterCla = await runQuest(worktree, ["pr", "land", url, head]);
	expect(directAfterCla.code).toBe(3);
	expect(directAfterCla.stderr).toContain(".github/workflows/ci.yml");

	// Once CI starts (pending optional check), all modes wait/refuse with `checks_pending`.
	github.postCheckRun(head, {
		name: "test",
		status: "IN_PROGRESS",
		conclusion: null,
		suiteId: 10,
		suiteStatus: "IN_PROGRESS",
		workflowPath: ".github/workflows/ci.yml",
	});
	expect(await next()).toMatchObject([{ action: "wait", pr: url, head, reasons: [{ code: "checks_pending" }] }]);
	expect(await apply()).toMatchObject({
		applied: [],
		errors: [],
		remaining: [{ action: "wait", pr: url, head, reasons: [{ code: "checks_pending" }] }],
	});
	const directPending = await runQuest(worktree, ["pr", "land", url, head]);
	expect(directPending.code).toBe(3);
	expect(directPending.stderr).toContain("test");
	expect(github.pulls).toMatchObject([{ state: "open" }]);

	// Even after job 1 completes, an IN_PROGRESS workflow check suite (between dependent jobs) still waits.
	github.postCheckRun(head, {
		name: "test",
		status: "COMPLETED",
		conclusion: "SUCCESS",
		suiteId: 10,
		suiteStatus: "IN_PROGRESS",
		workflowPath: ".github/workflows/ci.yml",
	});
	expect(await next()).toMatchObject([{ action: "wait", pr: url, head, reasons: [{ code: "checks_pending" }] }]);
	const directBetweenJobs = await runQuest(worktree, ["pr", "land", url, head]);
	expect(directBetweenJobs.code).toBe(3);
	expect(directBetweenJobs.stderr).toContain(".github/workflows/ci.yml");

	// Once the workflow check suite completes cleanly, `quest next --apply` merges.
	github.postCheckRun(head, {
		name: "test",
		status: "COMPLETED",
		conclusion: "SUCCESS",
		suiteId: 10,
		suiteStatus: "COMPLETED",
		workflowPath: ".github/workflows/ci.yml",
	});
	expect(await next()).toMatchObject([{ action: "merge_candidate", pr: url, head }]);
	expect(await apply()).toMatchObject({
		applied: [{ stage: "land", pr: url, head, outcome: "merged" }],
		errors: [],
	});
	expect(github.pulls).toMatchObject([{ state: "closed" }]);
}, 60_000);

test("a repository with no CI lands cleanly via quest next --apply while quest pr ready still holds back", async () => {
	const { github, openReviewedPr, next, apply } = await setupRepo();
	const { url, head, readyOut } = await openReviewedPr({ "src/lib.ts": "export const x = 2;\n" });
	// `quest pr ready` keeps its stricter unconditional refusal for external CI apps without workflow files.
	expect(readyOut).toContain("not landed: its base requires no check and none has reported");
	expect(await next()).toMatchObject([{ action: "merge_candidate", pr: url, head }]);
	expect(await apply()).toMatchObject({
		applied: [{ stage: "land", pr: url, head, outcome: "merged" }],
		errors: [],
	});
	expect(github.pulls).toMatchObject([{ state: "closed" }]);
});

test("a docs-only PR skipped by a workflow path filter lands without waiting forever", async () => {
	const { github, openReviewedPr, next, apply } = await setupRepo({
		".github/workflows/ci.yml":
			"on:\n  pull_request:\n    paths:\n      - 'src/**'\njobs:\n  test:\n    runs-on: ubuntu-latest\n",
	});
	const { url, head } = await openReviewedPr({ "docs/guide.md": "# Guide\n" });
	expect(await next()).toMatchObject([{ action: "merge_candidate", pr: url, head }]);
	expect(await apply()).toMatchObject({
		applied: [{ stage: "land", pr: url, head, outcome: "merged" }],
		errors: [],
	});
	expect(github.pulls).toMatchObject([{ state: "closed" }]);
});

test("a merge-group-only workflow never blocks PR landing with checks_unreported", async () => {
	const { github, openReviewedPr, next, apply } = await setupRepo({
		".github/workflows/queue.yml": "on:\n  merge_group:\njobs:\n  build:\n    runs-on: ubuntu-latest\n",
	});
	const { url, head } = await openReviewedPr({ "src/lib.ts": "export const x = 2;\n" });
	expect(await next()).toMatchObject([{ action: "merge_candidate", pr: url, head }]);
	expect(await apply()).toMatchObject({
		applied: [{ stage: "land", pr: url, head, outcome: "merged" }],
		errors: [],
	});
	expect(github.pulls).toMatchObject([{ state: "closed" }]);
});

test("[repo] auto_merge = false blocks quest pr land and quest next --apply until --pick", async () => {
	const { github, runQuest, openReviewedPr, next, apply } = await setupRepo({
		"quest.toml": "[repo]\nauto_merge = false\n",
	});
	const { url, worktree, head, readyOut } = await openReviewedPr({ "src/lib.ts": "export const x = 2;\n" });
	expect(readyOut).toContain("auto_merge = false");
	expect(await next()).toMatchObject([{ action: "ask_human", pr: url, head, reasons: [{ code: "auto_merge_off" }] }]);
	expect(await apply()).toMatchObject({
		applied: [],
		errors: [],
		remaining: [{ action: "ask_human", pr: url, head, reasons: [{ code: "auto_merge_off" }] }],
	});
	const refusedAuto = await runQuest(worktree, ["pr", "land", url, head]);
	expect(refusedAuto.code).toBe(3);
	expect(refusedAuto.stderr).toContain("auto_merge = false");
	expect(github.pulls).toMatchObject([{ state: "open" }]);
});

test("CHANGES_REQUESTED blocks quest pr land and quest next --apply", async () => {
	const { github, runQuest, openReviewedPr, next, apply } = await setupRepo();
	const { url, worktree, head } = await openReviewedPr({ "src/lib.ts": "export const x = 2;\n" });
	github.reviewDecisions.set(1, "CHANGES_REQUESTED");
	expect(await next()).toMatchObject([
		{ action: "ask_human", pr: url, head, reasons: [{ code: "changes_requested" }] },
	]);
	expect(await apply()).toMatchObject({
		applied: [],
		errors: [],
		remaining: [{ action: "ask_human", pr: url, head, reasons: [{ code: "changes_requested" }] }],
	});
	const refusedAuto = await runQuest(worktree, ["pr", "land", url, head]);
	expect(refusedAuto.code).toBe(3);
	expect(refusedAuto.stderr).toContain("requested changes");
	expect(github.pulls).toMatchObject([{ state: "open" }]);
});

test("a disabled workflow or a workflow added on base after the PR's push does not deadlock landing", async () => {
	const { github, runQuest, openReviewedPr, next, work, git } = await setupRepo({
		".github/workflows/ci.yml": "on:\n  pull_request:\njobs:\n  test:\n    runs-on: ubuntu-latest\n",
		".github/workflows/disabled.yml": "on:\n  pull_request:\njobs:\n  old:\n    runs-on: ubuntu-latest\n",
	});
	github.disabledWorkflows.add(".github/workflows/disabled.yml");
	const { url, head } = await openReviewedPr({ "src/lib.ts": "export const x = 2;\n" });
	github.postCheckRun(head, {
		name: "test",
		status: "COMPLETED",
		conclusion: "SUCCESS",
		suiteId: 10,
		suiteStatus: "COMPLETED",
		workflowPath: ".github/workflows/ci.yml",
	});
	// `disabled.yml` is disabled in Actions settings, so `ci.yml` passing makes it a merge candidate.
	expect(await next()).toMatchObject([{ action: "merge_candidate", pr: url, head }]);

	// Main now gains a brand-new PR workflow after the PR's last push.
	write(work, ".github/workflows/new.yml", "on:\n  pull_request:\njobs:\n  lint:\n    runs-on: ubuntu-latest\n");
	git(work, "add", ".github/workflows/new.yml");
	git(work, "commit", "-qm", "ci: add lint workflow");
	git(work, "push", "-q", "origin", "HEAD:main");

	// `new.yml` is absent from the PR head's tree, so triage does NOT hide it behind `checks_unreported`;
	// `next --apply` reaches `land` which surfaces the actionable "does not contain main" refusal.
	expect(await next()).toMatchObject([{ action: "merge_candidate", pr: url, head }]);
	const applied = await runQuest(work, ["next", "--apply", "--json"]);
	expect(applied.code).toBe(1);
	const round = JSON.parse(applied.stdout) as Applied;
	expect(round.applied).toEqual([]);
	expect(round.errors).toMatchObject([
		{ stage: "land", target: url, message: expect.stringContaining("does not contain main") },
	]);
}, 60_000);
