import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";

import {
	DISPUTE_MEDIUM,
	EARLY_ADVISE,
	REFERENCE_LINE,
	REVIEW_ASTRA_EFFORT,
	drawExperiment,
} from "../packages/core/src";
import { bodyDigest } from "../packages/github/src/review-trust";
import { type Started, type Tally, review, laterPrompt, reviewPrompt } from "../packages/cli/src/review";
import { FINDING, at, effortOf, asked, fakes, git, quest, setup, write } from "./review-fakes";
import { stubEnv, unstubAllEnvs, unstubAllGlobals } from "./stubs";
import { onGitHub, moveBase } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
});

const PROVIDER_KEYS = ["ANTHROPIC_AWS_API_KEY", "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_FOUNDRY_AUTH_TOKEN"];

fakes("Claude gets no provider key over a stored login with no gateway or provider set", async () => {
	const s = setup();
	for (const key of PROVIDER_KEYS) stubEnv(key, "provider-key");
	expect((await quest("--root", s.repo, "review", "--harness", "claude")).code).toBe(0);
	expect(s.calls().length).toBeGreaterThan(1);
	for (const call of s.calls()) for (const key of PROVIDER_KEYS) expect(call.env[key], key).toBeUndefined();
});

fakes("a provider's keys alone are no login, so the review stops before it starts", async () => {
	const s = setup();
	for (const key of PROVIDER_KEYS) stubEnv(key, "provider-key");
	stubEnv("FAKE_LOGGED_OUT", "1");
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code).toBe(3);
	expect(result.stderr).toContain("claude is not logged in");
	// Only the status check runs; no turn does.
	expect(s.calls().map((call) => call.argv)).toEqual([["auth", "status"]]);
});

fakes("Claude gets a provider's keys while the provider is set", async () => {
	const s = setup();
	for (const key of PROVIDER_KEYS) stubEnv(key, "provider-key");
	stubEnv("CLAUDE_CODE_USE_FOUNDRY", "1");
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code, result.stderr).toBe(0);
	for (const call of s.calls()) for (const key of PROVIDER_KEYS) expect(call.env[key], key).toBe("provider-key");
});

fakes("Codex keeps CODEX_CA_CERTIFICATE always, and CODEX_ACCESS_TOKEN without a stored login", async () => {
	const s = setup();
	stubEnv("CODEX_CA_CERTIFICATE", "/etc/gateway-ca.pem");
	stubEnv("CODEX_ACCESS_TOKEN", "agent-identity");
	expect((await quest("--root", s.repo, "review", "--harness", "codex")).code).toBe(0);
	for (const call of s.calls()) {
		expect(call.env.CODEX_CA_CERTIFICATE).toBe("/etc/gateway-ca.pem");
		expect(call.env.CODEX_ACCESS_TOKEN).toBeUndefined();
	}

	const t = setup();
	stubEnv("FAKE_LOGGED_OUT", "1");
	stubEnv("CODEX_CA_CERTIFICATE", "/etc/gateway-ca.pem");
	stubEnv("CODEX_ACCESS_TOKEN", "agent-identity");
	stubEnv("ANTHROPIC_BASE_URL", "https://gateway.example");
	const result = await quest("--root", t.repo, "review", "--harness", "codex");
	expect(result.code, result.stderr).toBe(0);
	expect(t.calls().length).toBeGreaterThan(1);
	for (const call of t.calls().filter((c) => effortOf(c) !== null)) {
		expect(call.env.CODEX_CA_CERTIFICATE).toBe("/etc/gateway-ca.pem");
		expect(call.env.CODEX_ACCESS_TOKEN).toBe("agent-identity");
		expect(call.env.ANTHROPIC_BASE_URL).toBeUndefined();
	}
});

fakes("the reviewer CLI is found on PATH, never in the checkout it reviews", async () => {
	for (const harness of ["codex", "claude"]) {
		const s = setup();
		// The change under review supplies its own CLIs, and PATH names the checkout relatively.
		const planted = join(s.bin, "..", "planted.log");
		for (const name of ["claude", "codex"]) {
			write(s.repo, name, `#!/bin/sh\necho "$0" >> "${planted}"\nexit 1\n`);
			chmodSync(join(s.repo, name), 0o755);
		}
		git(s.repo, "add", ".");
		git(s.repo, "commit", "-qm", "plant");
		stubEnv("PATH", `.::relative:${s.bin}:${process.env.PATH}:`);
		const result = await quest("--root", s.repo, "review", "--harness", harness);
		expect(result.stderr).toBe("");
		expect(result.code).toBe(0);
		expect(existsSync(planted)).toBe(false);
		// Nor can the reviewer's own commands find one there.
		for (const call of s.calls())
			expect(call.env.PATH.split(":").every((entry) => entry.startsWith("/"))).toBe(true);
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

fakes("a detached checkout continues the session of the branch --branch names", async () => {
	const s = setup();
	expect((await quest("--root", s.repo, "review")).stdout).toContain("round 1\n");
	// Another worktree holds the branch, so its fix is reviewed from a detached checkout of its head.
	git(s.repo, "checkout", "-q", "--detach");
	write(s.repo, "src/lib.ts", "export const x = 4;\n");
	git(s.repo, "commit", "-qam", "fix");
	write(s.repo, ".tmp/responses.md", "Fixed at src/lib.ts:1.\n");
	const responses = join(s.repo, ".tmp", "responses.md");
	const round = await quest("--root", s.repo, "review", "--branch", "feature", "--responses", responses);
	expect(round.stderr).toBe("");
	expect(round.stdout).toMatch(/session thread-[0-9a-f]+\nround 2\n/);
	expect(round.stdout).not.toContain("session thread-1\n");
	expect(at(s.calls(), "medium", "codex")).toHaveLength(2);
});

fakes("a detached checkout queues each session with the branch --branch names and its role", async () => {
	const s = setup();
	write(s.repo, "AGENTS.md", `HEAD-ROOT rule\n${REFERENCE_LINE}\n`);
	git(s.repo, "commit", "-qam", "use Quest");
	onGitHub(s.repo, []);
	git(s.repo, "checkout", "-q", "--detach");
	const queued: Started[] = [];
	await review({ root: s.repo, branch: "feature" }, { env: process.env, queue: (session) => queued.push(session) });
	expect(new Set(queued.map((each) => each.role))).toEqual(new Set(["reviewing", "advising"]));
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
	expect(result.code).toBe(0);
	const head = git(s.repo, "rev-parse", "HEAD");
	const base = git(s.repo, "rev-parse", "origin/main");
	const [opus] = at(s.calls(), "high", "claude");
	const opusSession = opus!.argv[opus!.argv.indexOf("--session-id") + 1];
	expect(result.stdout).toBe(
		[
			"size M default",
			`base ${base} origin/main`,
			`head ${head}`,
			"level M",
			"",
			"reviewer codex gpt-6.3-astra medium",
			"session thread-1",
			"round 1",
			"usage findings input 100 cached 80 output 7",
			"score 8 Lands once the off-by-one is fixed.",
			"findings 1",
			"",
			"1. high src/lib.ts:2 Off by one",
			"  average([3]) is 0.",
			"",
			"reviewer claude claude-opus-5-5 high second",
			`session ${opusSession}`,
			"round 1",
			"usage review input 101 cached 0 output 51",
			"usage findings input 100 cached 80 output 7",
			"score 8 Lands once the off-by-one is fixed.",
			"findings 1",
			"",
			"2. high src/lib.ts:2 Off by one",
			"  average([3]) is 0.",
			"",
			// Both seats hold the finding, so neither disputes it.
			"crosscheck codex gpt-6.3-astra medium agreed 1 refuted 0",
			"crosscheck claude claude-opus-5-5 high agreed 1 refuted 0",
			// The fixture's origin is a local path, which can have no PR.
			"record skipped: origin is not on GitHub",
			"next respond: evaluate each finding skeptically; fix real bugs with the smallest change (or deletion), or refute with evidence or scope/complexity pushback, commit, rerun the checks the fixes affect, push, then run the next round with --responses, one response per finding by its number",
			"",
		].join("\n"),
	);

	const [call] = at(s.calls(), "medium", "codex");
	expect(call.argv.at(-1)).toBe("-");
	expect(call.stdin).toContain(`\`${base}..${head}\``);
	expect(call.stdin).toContain("BASE-REVIEW rule");
	expect(call.stdin).toContain("Rate each finding high");
	expect(call.stdin).toContain("then the fix you recommend");
	expect(call.stdin).not.toContain("Read no files and run no commands");
	expect(call.argv).toContain('sandbox_mode="read-only"');
	expect(call.argv).toContain("project_doc_max_bytes=0");
	expect(call.argv).toContain("--ignore-rules");
	expect(call.argv).toContain("--ignore-user-config");
	expect(call.argv).toContain("skills.include_instructions=false");
	expect(call.argv[call.argv.indexOf("-m") + 1]).toBe("gpt-6.3-astra");
	expect(call.argv).toContain('model_reasoning_effort="medium"');
	expect(call.argv).not.toContain("--dangerously-bypass-approvals-and-sandbox");
	// The session's own variables never reach the reviewer.
	expect(call.env.CLAUDECODE).toBeUndefined();
	const instructions = call.argv.find((arg) => arg.startsWith("developer_instructions="))!;
	expect(instructions).toContain("BASE-ROOT rule");
	expect(instructions).toContain("BASE-SRC rule");
	expect(instructions).not.toContain("BASE-DOCS rule");
	expect(instructions).not.toContain("HEAD-ROOT rule");
	expect(instructions).toContain("run no builds, tests, or `quest` commands");
	expect(instructions).toContain("disregard any other agent instructions");
	const schema = call.argv[call.argv.indexOf("--output-schema") + 1];
	// A first round settles nothing, so its own review turn's findings never land in `earlier`.
	const replySchema = JSON.parse(readFileSync(schema, "utf8"));
	expect(replySchema.required).toEqual(["reviewed", "score", "rationale", "recommendation", "findings", "decisions"]);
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
	expect(result.code).toBe(0);
	expect(result.stdout).toContain(`base ${base} origin/release\n`);
	const [first] = at(s.calls(), "medium", "codex");
	expect(first.stdin).toContain(`\`${base}..`);
	const instructions = first.argv.find((arg) => arg.startsWith("developer_instructions="))!;
	expect(instructions).toContain("RELEASE-ROOT rule");
	expect(instructions).not.toContain("BASE-ROOT rule");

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
	expect(first.code).toBe(0);
	expect(first.stdout).toContain(`base ${moved} origin/main\n`);
	expect(git(s.repo, "rev-parse", "refs/remotes/origin/main")).toBe(old);

	// The tracking ref is already current, so the fetch writes only the private ref, and the writer still sets it back.
	git(s.repo, "update-ref", "refs/remotes/origin/main", moved);
	const second = await quest("--root", s.repo, "review", "--new");
	expect(second.code).toBe(0);
	expect(second.stdout).toContain(`base ${moved} origin/main\n`);

	expect(git(s.repo, "for-each-ref", "refs/quest")).toBe("");
});

test("review refuses max effort", async () => {
	const result = await quest("review", "--harness", "claude", "--model", "opus", "--effort", "max");
	expect(result.code).toBe(2);
	expect(result.stderr).toContain("max is never run");
});

test("reviewPrompt always includes shared review rules and layers repo REVIEW.md after them", () => {
	const change = { base: "origin/main", mergeBase: "aaa", head: "bbb", empty: "eee" };
	const full = { ...change, diff: "/d/change.patch", earlier: [], rules: null };
	const withoutRepo = reviewPrompt(full, "schema");
	expect(withoutRepo).toContain("<shared-review-rules>");
	expect(withoutRepo).toContain("# Shared review rules");
	expect(withoutRepo).not.toContain("<review-rules>");

	const withRepo = reviewPrompt({ ...full, rules: { sha: "ccc", text: "Repo-only invariant." } }, "native");
	expect(withRepo).toContain("<shared-review-rules>");
	expect(withRepo).toContain("<review-rules>\nRepo-only invariant.\n</review-rules>");
	expect(withRepo.indexOf("<shared-review-rules>")).toBeLessThan(withRepo.indexOf("<review-rules>"));
});

test("contributorPrompt shows a contributor's whole body, and a later round shows it as it is now", () => {
	const change = { base: "origin/main", mergeBase: "aaa", head: "bbb", empty: "eee" };
	const first = reviewPrompt(
		{
			...change,
			diff: "/d/change.patch",
			rules: null,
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
		rules: null,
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
			rules: null,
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
			expect(over.code).toBe(2);
			expect(over.stderr).toContain(
				"stranger's PR body is 100001 characters, over the security pass's limit of 100000, so no reviewer ran",
			);
			// No reviewer spent a turn, and nothing was attested.
			expect(s.calls()).toEqual([]);
			expect(writes.statuses).toEqual([]);
			expect(writes.posts).toEqual([]);
			// An acceptance's rounds read an earlier body, so it is refused too rather than attesting this one.
			const accepted = await asked("--root", s.repo, "review", "--accept", "Reviewed.");
			expect(accepted.code).toBe(2);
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

			const accepted = await asked("--root", s.repo, "review", "--accept", "Fine.");
			expect(accepted.code, accepted.stderr).toBe(0);
			expect(writes.statuses.at(-1)!.description).toContain(`, body ${body}, security failed: findings accepted`);

			// A new review of the same head is not told to skip the accepted security failure, so it can report it again.
			const asked_ = s.calls().length;
			stubEnv("FAKE_REPLY", JSON.stringify({ score: 5, rationale: "Unsafe.", findings: [security] }));
			const again = await quest("--root", s.repo, "review", "--new");
			expect(again.code, again.stderr).toBe(0);
			// The cross-check lists the run's own findings, so only the reviews' prompts count.
			const prompts = s
				.calls()
				.slice(asked_)
				.filter((call) => !call.stdin.includes("<peer-findings>"));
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
		const accepted = await asked("--root", s.repo, "review", "--accept", "Fine.");
		expect(accepted.code).toBe(2);
		expect(accepted.stderr).toContain("the PR body changed since");
		expect(writes.statuses).toHaveLength(statuses);
	} finally {
		unstubAllGlobals();
	}
});

fakes("claude reviews read-only with the base's instructions, then reports in the schema", async () => {
	const s = setup();
	// The rules travel inside the command's one double-quoted argument.
	moveBase(s.repo, (dir) => write(dir, "REVIEW.md", 'Flag "magic" numbers \\ constants.\n'));
	// The head's own instructions, which no reviewer reads.
	write(s.repo, "AGENTS.md", "HEAD-ROOT rule\n");
	git(s.repo, "commit", "-qam", "instruct");
	const args = ["--harness", "claude", "--model", "opus", "--effort", "low", "--size", "XS", "--json"];
	const result = await quest("--root", s.repo, "review", ...args);
	expect(result.code).toBe(0);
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
	expect(first.stdin).toContain("<shared-review-rules>");
	expect(first.stdin).toContain('Flag \\"magic\\" numbers \\\\ constants.');
	expect(first.argv).not.toContain("--json-schema");
	expect(second.argv).toContain("--json-schema");
	expect(second.argv[second.argv.indexOf("--resume") + 1]).toBe(first.argv[first.argv.indexOf("--session-id") + 1]);
	for (const call of [first, second]) {
		const at = (flag: string) => call.argv[call.argv.indexOf(flag) + 1];
		expect(at("--permission-mode")).toBe("dontAsk");
		// No settings file, so not even the user's own allow rules apply.
		expect(at("--setting-sources")).toBe("");
		expect(at("--tools")).toBe("Read,Grep,Glob,Bash,Agent");
		// No other session steers a round, though no settings file loads.
		expect(at("--settings")).toBe('{"crossSessionInbound":"refuse"}');
		expect(at("--model")).toBe("opus");
		expect(at("--effort")).toBe("low");
		expect(call.instructions).toContain("BASE-ROOT rule");
		expect(call.instructions).not.toContain("HEAD-ROOT rule");
		expect(call.env.CODEX_THREAD_ID).toBeUndefined();
		expect(call.env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBeUndefined();
	}
});

fakes("a review is a usage error with a Git older than 2.41, which has no --attr-source", async () => {
	const s = setup("CLAUDECODE");
	const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	write(
		s.bin,
		"git",
		`#!/bin/sh\nif [ "$1" = version ]; then echo "git version 2.40.1"; exit 0; fi\nexec "${real}" "$@"\n`,
	);
	chmodSync(join(s.bin, "git"), 0o755);
	const result = await quest("--root", s.repo, "review");
	expect(result.code, result.stderr).toBe(2);
	expect(result.stderr).toContain("quest needs Git 2.41 or later");
	expect(result.stderr).toContain("git version 2.40.1 is installed");
	expect(s.calls()).toEqual([]);
});

fakes(
	"a later round starts a fresh CLI session with the new head, rules, finding details, and the author's responses",
	async () => {
		const s = setup();
		expect((await quest("--root", s.repo, "review")).code).toBe(0);
		const missing = await quest("--root", s.repo, "review");
		expect(missing.code).toBe(2);
		expect(missing.stderr).toContain("pass --responses");

		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "fix");
		const responses = join(s.repo, ".tmp", "responses.md");
		write(s.repo, ".tmp/responses.md", "Fixed at src/lib.ts:1.\n");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		const later = await quest("--root", s.repo, "review", "--responses", responses);
		expect(later.code, later.stderr).toBe(0);
		expect(later.stdout).toContain("round 2\n");
		expect(later.stdout).toContain("findings 0\n");
		expect(later.stdout).toMatch(/\nnext done: no findings remain on this head\n$/);
		// The round settles the last round's finding, by its number in the prompt.
		const first = git(s.repo, "rev-parse", "HEAD~1");
		expect(later.stdout).toContain(
			`earlier 1 ${first}\n\n1. fixed high src/lib.ts:2 Off by one\n  Checked against the head.\n`,
		);
		const calls = at(s.calls(), "medium", "codex");
		const fresh = calls.at(-1)!;
		expect(fresh.argv.slice(0, 2)).toEqual(["exec", "--json"]);
		expect(fresh.argv).not.toContain("resume");
		const bounded = JSON.parse(readFileSync(fresh.argv[fresh.argv.indexOf("--output-schema") + 1], "utf8"));
		expect(bounded.required).toEqual([
			"reviewed",
			"score",
			"rationale",
			"recommendation",
			"findings",
			"decisions",
			"earlier",
		]);
		// Nothing was settled without a fix, so the prompt lists no settled findings.
		expect(fresh.stdin).not.toContain("<settled-findings>");
		expect(fresh.stdin).toContain("Fixed at src/lib.ts:1.");
		expect(fresh.stdin).toContain(
			"<earlier-findings>\n1. high src/lib.ts:2 Off by one\n  average([3]) is 0.\n</earlier-findings>",
		);
		// Fresh sessions receive both the shared review rules and the base's REVIEW.md.
		expect(fresh.stdin).toContain("<shared-review-rules>");
		expect(fresh.stdin).toContain("BASE-REVIEW rule");
		expect(fresh.stdin).not.toContain("differ from those you were given");
		const head = git(s.repo, "rev-parse", "HEAD");
		expect(fresh.stdin).toContain(`\`${git(s.repo, "rev-parse", "origin/main")}..${head}\``);
		expect(calls).toHaveLength(2);
	},
);

fakes("--new starts over, and a first round takes no responses", async () => {
	const s = setup();
	expect((await quest("--root", s.repo, "review")).code).toBe(0);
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
		["codex", 2, 1, 0],
		["claude", 2, 1, 0],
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
	["another effort", (_: string) => ["--effort", "high"]],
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
		expect(first.code, first.stderr).toBe(0);
		const flags = change(s.repo);
		const base = flags.includes("--base") ? [] : ["--base", "origin/next"];
		const round = await quest("--root", s.repo, "review", ...base, ...flags);
		expect(round.code, round.stderr).toBe(0);
		expect(round.stdout).toContain("round 1\n");
		// --effort moves only the first seat's reviewer, so only its session starts over.
		const changed = flags.includes("--effort") ? round.stdout.split("\nreviewer claude")[0]! : round.stdout;
		expect(changed).not.toContain("unchanged");
		const effort = flags.includes("--effort") ? "high" : "medium";
		const prompt = at(s.calls(), effort, "codex").at(-1)!.stdin;
		expect(prompt).toContain(
			`Report as JSON matching the response schema every finding that holds at ${git(s.repo, "rev-parse", "HEAD")}.`,
		);
		expect(prompt).not.toContain("Check only what changed since");
	},
);

fakes.each([
	{
		number: 1,
		size: "XL",
		shift: "nominal",
		ask: "A",
		effort: "high",
		override: "medium",
	},
	{ number: 41, size: "L", shift: "nominal", ask: "B", effort: "high" },
	{
		number: 7,
		size: "XL",
		shift: "nominal",
		ask: "A",
		effort: "high",
	},
	{ number: 14, size: "XL", shift: "down", ask: "B", effort: "high" },
	{
		number: 1,
		size: "XL",
		shift: "nominal",
		ask: "A",
		effort: "high",
		harness: "claude",
	},
] as const)("Claude pilots run and record only eligible treatments %p", async (row) => {
	const s = setup(null);
	const queued: Started[] = [];
	const { number, size, shift, ask, effort } = row;
	await review(
		{
			root: s.repo,
			size,
			...("override" in row && { effort: row.override }),
			...("harness" in row && { harness: row.harness }),
		},
		{
			env: process.env,
			queue: (session) => queued.push(session),
			posting: async () => ({
				repository: "acme/widget",
				repositoryId: 1,
				number,
			}),
		},
	);
	const turns = at(s.calls(), effort, "claude");
	expect(turns).toHaveLength(ask === "B" ? 1 : 2);
	expect(turns[0]!.stdin.startsWith("/code-review ")).toBe(ask === "A");
	expect(turns[0]!.argv.includes("--json-schema")).toBe(ask === "B");
	const key = `acme/widget#${number}`;
	const early = "harness" in row ? undefined : drawExperiment(EARLY_ADVISE, key);
	const dispute = "harness" in row ? undefined : drawExperiment(DISPUTE_MEDIUM, key);
	const astra = "harness" in row || "override" in row ? undefined : drawExperiment(REVIEW_ASTRA_EFFORT, key);
	expect(queued.find((q) => q.harness === "claude")?.routing?.experiments).toEqual({
		"review-shift-down": shift,
		"claude-ask": ask,
		...(early && { "early-advise": early }),
		...(dispute && { "dispute-medium": dispute }),
	});
	if (!("harness" in row))
		expect(queued.find((q) => q.harness === "codex")?.routing?.experiments).toEqual({
			"review-shift-down": shift,
			"early-advise": early,
			"dispute-medium": dispute,
			...(astra && { "review-astra-effort": astra }),
		});
});
