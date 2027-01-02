import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { REFERENCE_LINE } from "@kixel-ai/quest-core/init";
import { bodyDigest } from "@kixel-ai/quest-github/review-trust";
import { stubEnv, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { laterPrompt, reportPrompt, reviewPrompt, systemPrompt } from "../src/review/prompt";
import type { Started, Tally } from "../src/review/types";
import {
	accept,
	at,
	effortOf,
	FINDING,
	fakes,
	git,
	quest,
	review,
	reviewed,
	setup,
	UNRECORDED,
	write,
} from "./review-fakes";
import { moveBase, onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
});

fakes("Codex keeps CODEX_CA_CERTIFICATE always, and CODEX_ACCESS_TOKEN without a stored login", async () => {
	const s = setup();
	stubEnv("CODEX_CA_CERTIFICATE", "/etc/gateway-ca.pem");
	stubEnv("CODEX_ACCESS_TOKEN", "agent-identity");
	expect((await quest("--root", s.repo, "review", "--harness", "codex")).code).toBe(UNRECORDED);
	for (const call of s.calls().filter((call) => effortOf(call) !== null)) {
		expect(call.env.CODEX_CA_CERTIFICATE).toBe("/etc/gateway-ca.pem");
		expect(call.env.CODEX_ACCESS_TOKEN).toBeUndefined();
	}

	const t = setup();
	stubEnv("FAKE_LOGGED_OUT", "1");
	stubEnv("CODEX_CA_CERTIFICATE", "/etc/gateway-ca.pem");
	stubEnv("CODEX_ACCESS_TOKEN", "agent-identity");
	stubEnv("ANTHROPIC_BASE_URL", "https://gateway.example");
	const result = await quest("--root", t.repo, "review", "--harness", "codex");
	expect(result.code, result.stderr).toBe(UNRECORDED);
	expect(t.calls().length).toBeGreaterThan(1);
	for (const call of t.calls().filter((c) => effortOf(c) !== null)) {
		expect(call.env.CODEX_CA_CERTIFICATE).toBe("/etc/gateway-ca.pem");
		expect(call.env.CODEX_ACCESS_TOKEN).toBe("agent-identity");
		expect(call.env.ANTHROPIC_BASE_URL).toBeUndefined();
	}
});

fakes("only a clean checkout is reviewed, and a detached one only for a named branch", async () => {
	const s = setup();
	write(s.repo, "src/lib.ts", "export const x = 3;\n");
	expect((await quest("--root", s.repo, "review")).stderr).toContain("uncommitted changes");
	git(s.repo, "checkout", "-q", "--", ".");
	git(s.repo, "checkout", "-q", "--detach");
	const detached = await quest("--root", s.repo, "review");
	expect(detached.code).toBe(2);
	expect(detached.stderr).toContain("HEAD is detached; pass --branch");
	const invalid = await quest("--root", s.repo, "review", "--branch", "a..b");
	expect(invalid.code).toBe(2);
	expect(invalid.stderr).toContain("--branch is not a valid branch name: a..b");
	expect(s.calls()).toEqual([]);
});

fakes("a detached checkout queues each session with the branch --branch names and its role", async () => {
	const s = setup();
	write(s.repo, "AGENTS.md", `HEAD-ROOT rule\n${REFERENCE_LINE}\n`);
	git(s.repo, "commit", "-qam", "use Quest");
	onGitHub(s.repo, []);
	git(s.repo, "checkout", "-q", "--detach");
	const queued: Started[] = [];
	await review({ root: s.repo, branch: "feature" }, { env: process.env, queue: (session) => queued.push(session) });
	expect(queued.map((each) => each.role)).toEqual(["reviewing", "reviewing"]);
	expect(queued.every((each) => each.branch === "feature")).toBe(true);
});

fakes("a differently named branch continues the session --branch names, and without it has its own", async () => {
	const s = setup();
	expect((await quest("--root", s.repo, "review")).stdout).toContain("round 1\n");
	git(s.repo, "checkout", "-qb", "merge-fix");
	write(s.repo, ".tmp/responses.md", "Fixed at src/lib.ts:1.\n");
	const responses = join(s.repo, ".tmp", "responses.md");
	const named = await quest("--root", s.repo, "review", "--branch", "feature", "--responses", responses);
	expect(named.stdout).toContain("round 2\n");
	const own = await quest("--root", s.repo, "review", "--responses", responses);
	expect(own.code).toBe(2);
	expect(own.stderr).toContain("has none to resume");
});

fakes("a branch tracking the PR's branch continues its session, and one tracking the base has its own", async () => {
	const s = setup();
	expect((await quest("--root", s.repo, "review")).stdout).toContain("round 1\n");
	write(s.repo, ".tmp/responses.md", "Fixed at src/lib.ts:1.\n");
	const responses = join(s.repo, ".tmp", "responses.md");
	git(s.repo, "checkout", "-qb", "temp");
	git(s.repo, "config", "branch.temp.remote", "origin");
	git(s.repo, "config", "branch.temp.merge", "refs/heads/feature");
	const tracking = await quest("--root", s.repo, "review", "--responses", responses);
	expect(tracking.stderr).toBe("");
	expect(tracking.stdout).toContain("round 2\n");
	git(s.repo, "checkout", "-qb", "other");
	git(s.repo, "config", "branch.other.remote", "origin");
	git(s.repo, "config", "branch.other.merge", "refs/heads/main");
	const base = await quest("--root", s.repo, "review", "--responses", responses);
	expect(base.code).toBe(2);
	expect(base.stderr).toContain("has none to resume");
});

fakes.each(["codex", "claude"] as const)(
	"a branch behind its base is reviewed from its merge base (%s)",
	async (harness) => {
		const s = setup();
		const mergeBase = git(s.repo, "rev-parse", "origin/main");
		// The base gains a docs change the branch lacks, which a diff against its tip shows as reverted.
		const tip = moveBase(s.repo, (dir) => write(dir, "docs/guide.md", "new\n"));
		const head = git(s.repo, "rev-parse", "HEAD");
		const result = await quest("--root", s.repo, "review", "--harness", harness);
		expect(result.stderr).toBe("");
		expect(result.stdout).toContain(`base ${tip} origin/main\n`);

		const turns = at(s.calls(), harness === "codex" ? "medium" : "high", harness);
		const [first, second] = turns;
		if (harness === "codex") {
			expect(turns).toHaveLength(1);
			expect(first.argv.slice(0, 2)).toEqual(["exec", "--json"]);
			expect(first.argv.at(-1)).toBe("-");
		} else {
			expect(first.stdin.startsWith(`/code-review high ${mergeBase}...HEAD "`)).toBe(true);
			expect(first.argv[first.argv.indexOf("--effort") + 1]).toBe("high");
			expect(second.stdin).toContain("Read no files and run no commands");
		}
		expect(first.stdin).toContain(`\`${mergeBase}..${head}\``);
		// Only the change's own directories bring their instructions.
		for (const call of turns) expect(JSON.stringify(call.argv)).not.toContain("BASE-DOCS rule");
	},
);

fakes("codex reviews read-only with the base's instructions and reports in the same turn", async () => {
	const s = setup();
	// The head's own instructions, which no reviewer reads.
	write(s.repo, "AGENTS.md", "HEAD-ROOT rule\n");
	git(s.repo, "commit", "-qam", "instruct");
	const result = await quest("--root", s.repo, "review");
	expect(result.stderr).toBe("");
	expect(result.code).toBe(UNRECORDED);
	const head = git(s.repo, "rev-parse", "HEAD");
	const base = git(s.repo, "rev-parse", "origin/main");
	expect(result.stdout).toStartWith(`size M default\nbase ${base} origin/main\nhead ${head}\nlevel M\n`);
	for (const line of [
		"reviewer codex gpt-6.3-astra medium second",
		"session thread-1",
		"usage findings input 100 cached 80 output 7",
		"score 8 Lands once the off-by-one is fixed.",
		"1. high src/lib.ts:2 Off by one",
		"reviewer claude claude-opus-5-6 high",
		"2. high src/lib.ts:2 Off by one",
		// The fixture's origin is a local path, which can have no PR.
		"record skipped: origin is not on GitHub",
	])
		expect(result.stdout).toContain(`\n${line}\n`);
	expect(result.stdout).toEndWith(
		"\nnext stop: nothing was recorded, since origin is not on GitHub; it left 2 finding(s) open, which the next round takes --responses for\n",
	);

	const [call] = at(s.calls(), "medium", "codex");
	expect(call.argv.at(-1)).toBe("-");
	expect(call.stdin).toContain(`\`${base}..${head}\``);
	expect(call.instructions).toContain("BASE-REVIEW rule");
	expect(call.instructions).toContain("Rate findings `high`, `medium`, or `low`");
	expect(call.instructions).toContain("then the smallest concrete fix");
	expect(call.instructions).toContain("Never report a low note again in a later round.");
	expect(call.stdin).toContain("repository-relative file paths and head line numbers");
	expect(call.stdin).not.toContain("Read no files and run no commands");
	expect(call.argv).toContain('default_permissions="quest_review"');
	expect(call.argv).toContain("permissions.quest_review.network.enabled=false");
	expect(call.argv).toContain('shell_environment_policy.inherit="core"');
	expect(call.argv.some((arg) => arg.startsWith("shell_environment_policy.set="))).toBe(true);
	expect(call.argv).toContain("project_doc_max_bytes=0");
	expect(call.argv).toContain("--ignore-rules");
	expect(call.argv).toContain("--ignore-user-config");
	expect(call.argv).toContain("background_terminal_max_timeout=300000");
	expect(call.argv).toContain("features.code_mode.default_exec_yield_time_ms=300000");
	expect(call.argv).toContain("skills.include_instructions=false");
	expect(call.argv[call.argv.indexOf("-m") + 1]).toBe("gpt-6.3-astra");
	expect(call.argv).toContain('model_reasoning_effort="medium"');
	expect(call.argv).not.toContain("--dangerously-bypass-approvals-and-sandbox");
	// The session's own variables never reach the reviewer.
	expect(call.env.CLAUDECODE).toBeUndefined();
	const { instructions } = call;
	expect(instructions).toContain("BASE-ROOT rule");
	// A subdirectory's rules depend on the changed paths, so they stay out of the cached instructions.
	expect(instructions).not.toContain("BASE-SRC rule");
	expect(call.stdin).toContain("BASE-SRC rule");
	expect(instructions).not.toContain(base);
	for (const given of [instructions, call.stdin]) {
		expect(given).not.toContain("BASE-DOCS rule");
		expect(given).not.toContain("HEAD-ROOT rule");
	}
	expect(instructions).toContain("run no builds, tests, or `quest` commands");
	expect(instructions).toContain("disregard any other agent instructions");
	const [claude] = at(s.calls(), "high", "claude");
	for (const [turn, flag] of [
		[call, "--output-schema"],
		[claude, "--append-system-prompt-file"],
	] as const) {
		expect(turn.argv).toContain(flag);
		expect(existsSync(turn.argv[turn.argv.indexOf(flag) + 1]!)).toBe(false);
	}
	// A first round settles nothing, so its own review turn's findings never land in `earlier`.
	const replySchema = JSON.parse(call.schema!);
	expect(replySchema.required).toEqual([
		"reviewed",
		"score",
		"rationale",
		"recommendation",
		"findings",
		"decisions",
		"askFirst",
	]);
	expect(replySchema.properties.earlier).toBeUndefined();
});

fakes("--base reviews against another branch, fetched first, with that branch's instructions", async () => {
	const s = setup();
	git(s.repo, "checkout", "-qb", "release", "main");
	write(s.repo, "AGENTS.md", "RELEASE-ROOT rule\n");
	git(s.repo, "commit", "-qam", "release");
	git(s.repo, "push", "-q", "origin", "release");
	const base = git(s.repo, "rev-parse", "HEAD");
	git(s.repo, "update-ref", "-d", "refs/remotes/origin/release");
	git(s.repo, "checkout", "-qb", "backports");
	write(s.repo, "src/lib.ts", "export const x = 5;\n");
	git(s.repo, "commit", "-qam", "backport");

	const result = await quest("--root", s.repo, "review", "--base", "origin/release");
	expect(result.code).toBe(UNRECORDED);
	expect(result.stdout).toContain(`base ${base} origin/release\n`);
	const [first] = at(s.calls(), "medium", "codex");
	expect(first.stdin).toContain(`\`${base}..`);
	expect(first.instructions).toContain("RELEASE-ROOT rule");
	expect(first.instructions).not.toContain("BASE-ROOT rule");

	const unknown = await quest("--root", s.repo, "review", "--base", "upstream/release", "--new");
	expect(unknown.code).toBe(2);
	expect(unknown.stderr).toContain("--base must be <remote>/<branch>");
});

fakes("the base is the commit the round's fetch returned, whatever moves the tracking ref afterwards", async () => {
	const s = setup();
	const old = git(s.repo, "rev-parse", "origin/main");
	// A second writer of the tracking ref, such as another fetch, runs as soon as the fetch has written its refs.
	const hook = join(s.repo, ".git", "hooks", "reference-transaction");
	write(
		s.repo,
		".git/hooks/reference-transaction",
		`#!/bin/sh\n[ "$1" = committed ] && grep -q '^0* [0-9a-f]* refs/quest/base' && git update-ref refs/remotes/origin/main ${old}\nexit 0\n`,
	);
	chmodSync(hook, 0o755);
	const advance = (name: string) => {
		git(s.repo, "checkout", "-q", "main");
		write(s.repo, "NEWS.md", `${name}\n`);
		git(s.repo, "add", ".");
		git(s.repo, "commit", "-qm", name);
		git(s.repo, "push", "-q", "origin", "main");
		git(s.repo, "checkout", "-q", "feature");
		return git(s.repo, "rev-parse", "main");
	};

	// The fetch moves the tracking ref, then the writer sets it back.
	const moved = advance("moved");
	git(s.repo, "update-ref", "refs/remotes/origin/main", old);
	const first = await quest("--root", s.repo, "review");
	expect(first.code).toBe(UNRECORDED);
	expect(first.stdout).toContain(`base ${moved} origin/main\n`);
	expect(git(s.repo, "rev-parse", "refs/remotes/origin/main")).toBe(old);

	// The tracking ref is already current, so the fetch writes only the private ref, and the writer still sets it back.
	git(s.repo, "update-ref", "refs/remotes/origin/main", moved);
	const second = await quest("--root", s.repo, "review", "--new");
	expect(second.code).toBe(UNRECORDED);
	expect(second.stdout).toContain(`base ${moved} origin/main\n`);

	expect(git(s.repo, "for-each-ref", "refs/quest")).toBe("");
});

test("review refuses max effort", async () => {
	const result = await quest("review", "--harness", "claude", "--model", "opus", "--effort", "max");
	expect(result.code).toBe(2);
	expect(result.stderr).toContain("max is never run");
});

test("the instructions hold every static rule, and nothing that varies between PRs", () => {
	const root = { path: "AGENTS.md", text: "Root rule." };
	const nested = { path: "src/AGENTS.md", text: "Nested rule." };
	const instructions = systemPrompt([root], "Repo-only invariant.");
	// Another PR's paths and quests change nothing before its own prompt, so the cached prefix is the same bytes.
	expect(systemPrompt([root, nested], "Repo-only invariant.")).toBe(instructions);
	expect(instructions).not.toMatch(/[0-9a-f]{40}/);
	const order = [
		"# Shared review rules",
		"Never report a low note again",
		"</shared-review-rules>",
		"Rate findings `high`",
		"Score from 0 to 10",
		"Root rule.",
		"Repo-only",
	];
	const places = order.map((rule) => instructions.indexOf(rule));
	expect(places).not.toContain(-1);
	expect(places).toEqual([...places].sort((a, b) => a - b));
	expect(systemPrompt([root], null)).not.toContain("<review-rules>");

	const change = { base: "origin/main", mergeBase: "aaa", head: "bbb", empty: "eee" };
	const full = { ...change, diff: "/d/change.patch", earlier: [], files: [root, nested], quest: null };
	const later = laterPrompt({ ...full, previous: "ccc", since: "/d/since.patch", round: 2 });
	for (const prompt of [reviewPrompt(full, "schema"), reviewPrompt(full, "native"), later]) {
		expect(prompt).toContain('<instructions path="src/AGENTS.md">\nNested rule.\n</instructions>');
		for (const rule of order) expect(prompt).not.toContain(rule);
	}
	expect(reportPrompt("bbb")).not.toContain("Rate findings `high`");
});

test("contributorPrompt shows a contributor's whole body, and a later round shows it as it is now", () => {
	const change = { base: "origin/main", mergeBase: "aaa", head: "bbb", empty: "eee" };
	const first = reviewPrompt(
		{
			...change,
			diff: "/d/change.patch",
			files: [],
			quest: null,
			earlier: [],
			contributor: { login: "stranger", body: "Fix." },
		},
		"schema",
	);
	expect(first).toContain("cannot push to the base");
	expect(first).toContain('"Fix."');
	// A later round shows the body as it is now, so editing it needs no new full review.
	const later = laterPrompt({
		...change,
		files: [],
		quest: null,
		previous: "ccc",
		diff: "/d/change.patch",
		since: "/d/since.patch",
		round: 2,
		earlier: [],
		contributor: { login: "stranger", body: "Edited." },
	});
	expect(later).toContain("Edited.");
	expect(later).toContain("Security pass: <what>");
	expect(later).not.toContain("This is round");
	expect(
		laterPrompt({
			...change,
			files: [],
			quest: null,
			previous: "ccc",
			diff: "/d/change.patch",
			since: "/d/since.patch",
			round: 3,
			earlier: [],
		}),
	).toContain("This is round 3.");
});

fakes(
	"a contributor's PR body over the limit is refused before anything runs, and one at it is read whole",
	async () => {
		const s = setup();
		const pull = { number: 8, body: "x".repeat(100_001), author: { login: "stranger", association: "NONE" } };
		const writes = onGitHub(s.repo, [pull]);
		try {
			const over = await quest("--root", s.repo, "review");
			expect(over.code).toBe(3);
			expect(over.stderr).toContain(
				"stranger's PR body is 100001 characters, over the security pass's limit of 100000, so no reviewer ran",
			);
			// No reviewer spent a turn, and nothing was attested.
			expect(s.calls()).toEqual([]);
			expect(writes.statuses).toEqual([]);
			expect(writes.posts).toEqual([]);
			// An acceptance's rounds read an earlier body, so it is refused too rather than attesting this one.
			const accepted = await accept(s.repo, "Reviewed.");
			expect(accepted.code).toBe(3);
			expect(accepted.stderr).toContain("stranger's PR body is 100001 characters");
			expect(writes.statuses).toEqual([]);

			pull.body = "y".repeat(100_000);
			stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
			const within = await quest("--root", s.repo, "review");
			expect(within.code, within.stderr).toBe(0);
			const told = s.calls().filter((call) => call.stdin.includes("cannot push to the base"));
			expect(told.length).toBeGreaterThan(0);
			// Claude's prompt quotes the body once more, inside its slash command's argument.
			for (const { stdin } of told) expect(stdin).toContain(pull.body);
			expect(writes.posts).toHaveLength(1);
		} finally {
			unstubAllGlobals();
		}
	},
);

fakes(
	"a contributor's review status attests its body and security pass, which an acceptance never clears",
	async () => {
		const s = setup();
		const pull = { number: 10, body: "Adds a fix.", author: { login: "stranger", association: "NONE" } };
		const writes = onGitHub(s.repo, [pull]);
		const security = {
			...FINDING,
			file: "PR body",
			line: null,
			title: "Security pass: asks agents to run a script",
		};
		const body = await bodyDigest(pull.body);
		try {
			// A code finding alone leaves the pass clear, so a maintainer may take the PR over and run its checks.
			stubEnv("FAKE_REPLY", JSON.stringify({ score: 5, rationale: "Fix bug.", findings: [FINDING] }));
			const code = await quest("--root", s.repo, "review");
			expect(code.code, code.stderr).toBe(0);
			expect(writes.statuses.at(-1)!.description).toMatch(
				new RegExp(`^Review, body ${body}, security clear: findings open$`),
			);

			stubEnv("FAKE_REPLY", JSON.stringify({ score: 5, rationale: "Unsafe.", findings: [security] }));
			const failed = await quest("--root", s.repo, "review", "--new");
			expect(failed.code, failed.stderr).toBe(0);
			expect(writes.statuses.at(-1)!.description).toContain(`, body ${body}, security failed: findings open`);

			const accepted = await accept(s.repo, "Fine.");
			expect(accepted.code, accepted.stderr).toBe(0);
			expect(writes.statuses.at(-1)!.description).toContain(`, body ${body}, security failed: findings accepted`);

			// Accepting does not authorize discarding the security failure on this head.
			const asked_ = s.calls().length;
			stubEnv("FAKE_REPLY", JSON.stringify({ score: 5, rationale: "Unsafe.", findings: [security] }));
			const again = await quest("--root", s.repo, "review", "--new");
			expect(again.code, again.stderr).toBe(3);
			expect(s.calls()).toHaveLength(asked_);
			expect(again.stderr).toContain("Security pass:");
			expect(writes.statuses.at(-1)!.description).toContain(`, body ${body}, security failed: findings accepted`);

			// A new head can still report the same threat. Acceptance never tells a reviewer to skip it.
			write(s.repo, "src/lib.ts", "export const x = 4;\n");
			git(s.repo, "commit", "-qam", "edit");
			const moved = await quest("--root", s.repo, "review", "--new");
			expect(moved.code, moved.stderr).toBe(0);
			const prompts = s.calls().slice(asked_);
			expect(prompts.length).toBeGreaterThan(0);
			for (const { stdin } of prompts) expect(stdin).not.toContain(security.title);
			expect(writes.statuses.at(-1)!.description).toContain(`, body ${body}, security failed: findings open`);
		} finally {
			unstubAllGlobals();
		}
	},
);

fakes("a contributor's edited PR body is reviewed again before its findings are accepted", async () => {
	const s = setup();
	const pull = { number: 9, body: "Reviewed.", author: { login: "stranger", association: "NONE" } };
	const writes = onGitHub(s.repo, [pull]);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 5, rationale: "Fix bug.", findings: [FINDING] }));
	try {
		const first = await quest("--root", s.repo, "review");
		expect(first.code, first.stderr).toBe(0);
		const statuses = writes.statuses.length;
		pull.body = "Swapped after review.";
		const accepted = await accept(s.repo, "Fine.");
		expect(accepted.code).toBe(3);
		expect(accepted.stderr).toContain("the PR body changed since");
		expect(writes.statuses).toHaveLength(statuses);
	} finally {
		unstubAllGlobals();
	}
});

fakes("claude reviews read-only with the base's instructions, then reports in the schema", async () => {
	const s = setup();
	// The prompt travels as the command's one double-quoted argument.
	moveBase(s.repo, (dir) => write(dir, "src/AGENTS.md", 'SRC "quoted" \\ rule\n'));
	// The head's own instructions, which no reviewer reads.
	write(s.repo, "AGENTS.md", "HEAD-ROOT rule\n");
	git(s.repo, "commit", "-qam", "instruct");
	const args = ["--harness", "claude", "--model", "opus", "--effort", "low", "--size", "XS", "--json"];
	const result = await quest("--root", s.repo, "review", ...args);
	expect(result.code).toBe(UNRECORDED);
	const [round] = JSON.parse(result.stdout).rounds;
	expect(round.reviewer).toBe("claude");
	expect(round.model).toBe("opus");
	expect(round.effort).toBe("low");
	expect(round.usage).toEqual([
		{ turn: "review", input: 101, cached: 0, output: 51 },
		{ turn: "findings", input: 100, cached: 80, output: 7 },
	]);
	expect(round.score).toBe(8);
	expect(round.rationale).toBe("Lands once the off-by-one is fixed.");
	expect(round.findings).toEqual([FINDING]);

	const [status, first, second] = s.calls();
	expect(status.argv).toEqual(["auth", "status"]);
	const mergeBase = git(s.repo, "merge-base", "origin/main", "HEAD");
	expect(first.stdin.startsWith(`/code-review low ${mergeBase}...HEAD "`)).toBe(true);
	expect(first.stdin.endsWith('"')).toBe(true);
	expect(first.stdin).toContain('SRC \\"quoted\\" \\\\ rule');
	expect(first.argv).not.toContain("--json-schema");
	expect(second.argv).toContain("--json-schema");
	expect(second.argv[second.argv.indexOf("--resume") + 1]).toBe(first.argv[first.argv.indexOf("--session-id") + 1]);
	for (const call of [first, second]) {
		const at = (flag: string) => call.argv[call.argv.indexOf(flag) + 1];
		// No PR names an author who can push.
		expect(at("--permission-mode")).toBe("dontAsk");
		// No settings file, so not even the user's own allow rules apply.
		expect(at("--setting-sources")).toBe("");
		expect(at("--tools")).toBe("Read,Grep,Glob,Bash,Agent");
		// No other session steers a round, though no settings file loads.
		const settings = JSON.parse(at("--settings")!);
		expect(settings.crossSessionInbound).toBe("refuse");
		if (process.platform !== "win32") expect(settings.sandbox.failIfUnavailable).toBe(true);
		expect(at("--model")).toBe("opus");
		expect(at("--effort")).toBe("low");
		expect(call.instructions).toContain("BASE-ROOT rule");
		expect(call.instructions).toContain("BASE-REVIEW rule");
		expect(call.instructions).toContain("<shared-review-rules>");
		expect(call.instructions).not.toContain("HEAD-ROOT rule");
		expect(call.env.CODEX_THREAD_ID).toBeUndefined();
		expect(call.env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBeUndefined();
		// An `@AGENTS.md` in a prompt would otherwise attach the head's copy.
		expect(call.env.CLAUDE_CODE_DISABLE_ATTACHMENTS).toBe("1");
	}
});

fakes("a review is refused with a Git older than 2.41, which has no --attr-source", async () => {
	const s = setup("CLAUDECODE");
	const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	write(
		s.bin,
		"git",
		`#!/bin/sh\nif [ "$1" = version ]; then echo "git version 2.40.1"; exit 0; fi\nexec "${real}" "$@"\n`,
	);
	chmodSync(join(s.bin, "git"), 0o755);
	const result = await quest("--root", s.repo, "review");
	expect(result.code, result.stderr).toBe(3);
	expect(result.stderr).toContain("quest needs Git 2.41 or later");
	expect(result.stderr).toContain("git version 2.40.1 is installed; upgrade Git");
	expect(s.calls()).toEqual([]);
});

fakes(
	"a later round starts a fresh CLI session with the new head, rules, finding details, and the author's responses",
	async () => {
		const s = setup();
		expect((await quest("--root", s.repo, "review")).code).toBe(UNRECORDED);
		const missing = await quest("--root", s.repo, "review");
		expect(missing.code).toBe(2);
		expect(missing.stderr).toContain("pass --responses");

		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "fix");
		const responses = join(s.repo, ".tmp", "responses.md");
		write(s.repo, ".tmp/responses.md", "Fixed at src/lib.ts:1.\n");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		const later = await quest("--root", s.repo, "review", "--responses", responses);
		expect(later.code, later.stderr).toBe(UNRECORDED);
		expect(later.stdout).toContain("round 2\n");
		expect(later.stdout).toContain("findings 0\n");
		expect(later.stdout).toEndWith("\nnext stop: nothing was recorded, since origin is not on GitHub\n");
		// The round settles the last round's findings, Astra's included, by their numbers in the prompt.
		const first = git(s.repo, "rev-parse", "HEAD~1");
		expect(later.stdout).toContain(
			`earlier 2 ${first}\n\n1. fixed high src/lib.ts:2 Off by one\n  Checked against the head.\n\n2. fixed high src/lib.ts:2 Off by one (raised by codex second)\n  Checked against the head.\n`,
		);
		const calls = reviewed(s.calls(), "claude");
		const fresh = calls.at(-1)!;
		expect(fresh.argv).not.toContain("--resume");
		const bounded = JSON.parse(fresh.argv[fresh.argv.indexOf("--json-schema") + 1]!);
		expect(bounded.required).toEqual([
			"reviewed",
			"score",
			"rationale",
			"recommendation",
			"findings",
			"decisions",
			"askFirst",
			"earlier",
		]);
		// Nothing was settled without a fix, so the prompt lists no settled findings.
		expect(fresh.stdin).not.toContain("<settled-findings>");
		expect(fresh.stdin).toContain("Fixed at src/lib.ts:1.");
		expect(fresh.stdin).toContain(
			"<earlier-findings>\n1. high src/lib.ts:2 Off by one\n  average([3]) is 0.\n2. high src/lib.ts:2 Off by one\n  average([3]) is 0.\n</earlier-findings>",
		);
		// Fresh sessions receive both the shared review rules and the base's REVIEW.md.
		expect(fresh.instructions).toContain("<shared-review-rules>");
		expect(fresh.instructions).toContain("BASE-REVIEW rule");
		expect(fresh.stdin).not.toContain("differ from those you were given");
		const head = git(s.repo, "rev-parse", "HEAD");
		expect(fresh.stdin).toContain(`\`${git(s.repo, "rev-parse", "origin/main")}..${head}\``);
		expect(calls).toHaveLength(2);
		expect(reviewed(s.calls(), "codex")).toHaveLength(1);
	},
);

fakes("--new starts over, and a first round takes no responses", async () => {
	const s = setup();
	expect((await quest("--root", s.repo, "review")).code).toBe(UNRECORDED);
	write(s.repo, ".tmp/responses.md", "Fixed at src/lib.ts:1.\n");
	const responses = join(s.repo, ".tmp", "responses.md");
	const fresh = await quest("--root", s.repo, "review", "--new", "--responses", responses);
	expect(fresh.code).toBe(2);
	expect(fresh.stderr).toContain("has none to resume");
	const restarted = await quest("--root", s.repo, "review", "--new", "--json");
	expect(JSON.parse(restarted.stdout).rounds[0].round).toBe(1);
	// The new sessions continue their reviewers' tallies, less the findings the dropped sessions left unsettled.
	expect(
		JSON.parse(restarted.stdout).tallies.map((t: Tally) => [t.reviewer, t.rounds, t.findings.high, t.fixed]),
	).toEqual([
		["claude", 2, 1, 0],
		["codex", 2, 1, 0],
	]);
});

/** Commit `edit` to origin's `next` branch, leaving the checkout on `feature`; no flags change. */
function moveNext(repo: string, edit: () => void): string[] {
	git(repo, "checkout", "-q", "next");
	edit();
	git(repo, "commit", "-qam", "move next");
	git(repo, "push", "-q", "origin", "next");
	git(repo, "checkout", "-q", "feature");
	return [];
}

fakes.each([
	["another effort", (_: string) => ["--effort", "low"]],
	["a changed REVIEW.md", (repo: string) => moveNext(repo, () => write(repo, "REVIEW.md", "NEW rule\n"))],
	["a removed REVIEW.md", (repo: string) => moveNext(repo, () => git(repo, "rm", "-q", "REVIEW.md"))],
	["an older base", (_: string) => ["--base", "origin/main"]],
] as const)(
	"anything but the head changing, such as %s, starts a new session that reviews it all",
	async (_, change) => {
		const s = setup();
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		// The branch merges a base ahead of main, which the first round reviews against.
		git(s.repo, "checkout", "-qb", "next", "main");
		write(s.repo, "notes.md", "next\n");
		git(s.repo, "add", ".");
		git(s.repo, "commit", "-qm", "next");
		git(s.repo, "push", "-q", "origin", "next");
		git(s.repo, "checkout", "-q", "feature");
		git(s.repo, "merge", "-q", "--no-edit", "next");
		const first = await quest("--root", s.repo, "review", "--base", "origin/next");
		expect(first.code, first.stderr).toBe(UNRECORDED);
		const flags = change(s.repo);
		const base = flags.includes("--base") ? [] : ["--base", "origin/next"];
		const round = await quest("--root", s.repo, "review", ...base, ...flags);
		expect(round.code, round.stderr).toBe(UNRECORDED);
		expect(round.stdout).toContain("round 1\n");
		// --effort moves only the first seat's reviewer, so only its session starts over.
		const changed = flags.includes("--effort") ? round.stdout.split("\nreviewer codex")[0]! : round.stdout;
		expect(changed).not.toContain("unchanged");
		const turn = reviewed(s.calls(), "claude").at(-1)!;
		expect(effortOf(turn)).toBe(flags.includes("--effort") ? "low" : "high");
		const prompt = turn.stdin;
		expect(prompt).not.toContain("Check only what changed since");
	},
);
