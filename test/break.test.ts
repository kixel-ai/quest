import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { breakerPilot, reviewShift } from "../packages/cli/src/models";

import { chmodSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach } from "bun:test";
import { checkBreaker, reproduce } from "../packages/cli/src/break";
import { privateTranscript, saveStarted } from "../packages/cli/src/routing";
import type { Stopped } from "../packages/cli/src/send";
import { fakes, git, quest, questFrom, setup, write } from "./review-fakes";
import { codexReset, onGitHub } from "./review-shared";
import { stubEnv, unstubAllGlobals, unstubAllEnvs } from "./stubs";

test("the breaker draws its own quarter only on large changes", () => {
	const overlaps = new Set<number>();
	let draws = 0;
	for (let i = 1; i <= 1024; i++) {
		const key = "org/repo#" + i;
		const drawn =
			createHash("sha256")
				.update("breaker:" + key)
				.digest()[0] < 64;
		expect(breakerPilot(key, "L")).toBe(drawn);
		expect(breakerPilot(key, "XL")).toBe(drawn);
		expect(breakerPilot(key, "M")).toBe(false);
		if (drawn) {
			draws++;
			overlaps.add(reviewShift(key));
		}
	}
	expect(overlaps.size).toBe(3);
	expect(draws).toBe(254);
});

afterEach(() => {
	unstubAllGlobals();
	unstubAllEnvs();
});

const probe = {
	kind: "regression" as const,
	contract: "x must remain 1",
	patch: "diff --git a/probe.sh b/probe.sh\nnew file mode 100644\n--- /dev/null\n+++ b/probe.sh\n@@ -0,0 +1 @@\n+grep -q 'x = 1' src/lib.ts || { echo 'wrong x'; exit 1; }\n",
	build: ["sh", "-n", "probe.sh"],
	test: ["sh", "probe.sh"],
	failure: "wrong x",
};
function fixture() {
	const { repo, bin, calls } = setup();
	const base = git(repo, "rev-parse", "main");
	const head = git(repo, "rev-parse", "HEAD");
	const target = {
		root: repo,
		base,
		mergeBase: base,
		head,
		branch: "feature",
		body: "preserve x",
		url: "https://github.com/acme/widget/pull/7",
		size: "L" as const,
		key: "acme/widget#7",
		verify: async () => {},
	};
	const queued: Stopped[] = [];
	const runtime = {
		entry: [resolve("packages/cli/src/bin.ts"), process.execPath],
		signal: new AbortController().signal,
		cleanupFailed: (reason: string) => {
			throw new Error("unexpected cleanup failure: " + reason);
		},
		queue: (s: Stopped) => {
			queued.push(s);
		},
	};
	const fake = readFileSync(join(bin, "codex"), "utf8");
	write(
		bin,
		"codex",
		fake.replace(
			'process.env.FAKE_ASK ?? "{}"',
			'(stdin.includes("Independently adjudicate") ? process.env.FAKE_RULING : stdin.includes("Correct or withdraw") && process.env.FAKE_CORRECTION ? process.env.FAKE_CORRECTION : process.env.FAKE_ASK) ?? "{}"',
		),
	);
	stubEnv("FAKE_ASK", JSON.stringify(probe));
	stubEnv("FAKE_RULING", "{}");
	stubEnv("FAKE_LOGGED_OUT", "1");
	stubEnv("FAKE_FAILS", "agy");
	return { target, runtime, calls, queued, bin };
}
function auto() {
	const {
		target: { root, head },
		runtime,
		bin,
	} = fixture();
	onGitHub(root, [{ number: 7, sha: head, body: "## Models\n\nSize: L" }]);
	git(root, "push", "-q", "origin", "HEAD:refs/pull/7/head");
	return {
		bin,
		root,
		run: () => questFrom(runtime.entry, "--root", root, "break", "--auto", "--base", "origin/main", "7"),
	};
}
for (const [reason, change] of [
	["head build exited 1", { build: ["sh", "-c", "echo private >&2; exit 1"] }],
	["head test exited 101 without the expected failure", { test: ["sh", "-c", "echo private; exit 101"] }],
	["base test exited 1 without the expected failure", { test: ["sh", "-c", "sh probe.sh; exit 1"] }],
] as const) {
	fakes("auto caches an inconclusive correction for " + reason, async () => {
		const { run } = auto();
		stubEnv("FAKE_ASK", JSON.stringify({ ...probe, ...change }));
		const summary = "correction exhausted: " + reason + "\n";
		expect(await run()).toEqual({ code: 0, stdout: "inconclusive " + summary, stderr: "" });
		stubEnv("FAKE_ASK", "{}");
		expect(await run()).toEqual({ code: 0, stdout: "skipped inconclusive: " + summary, stderr: "" });
	});
}
fakes("auto reports an unresolved build after correction without printing commands or output", async () => {
	const { run } = auto();
	stubEnv("FAKE_ASK", JSON.stringify({ ...probe, build: ["sh", "-c", "echo private >&2; exit 124"] }));
	stubEnv("FAKE_CORRECTION", JSON.stringify({ ...probe, build: ["false"] }));
	expect(await run()).toEqual({
		code: 3,
		stdout: "",
		stderr: "quest: incomplete breaker check: correction exhausted: head build exited 124 (possible timeout)\n",
	});
});
fakes("auto distinguishes provider failure from unusable output on the same head", async () => {
	const { run, bin } = auto();
	stubEnv("FAKE_ASK", "private");
	expect(await run()).toEqual({
		code: 3,
		stdout: "",
		stderr: "quest: incomplete breaker check: proposal: codex reply is not JSON\n",
	});
	write(bin, "codex", '#!/bin/sh\n[ "$1" = login ] && exit 0\necho private >&2\nexit 42\n');
	expect(await run()).toEqual({
		code: 3,
		stdout: "",
		stderr: "quest: incomplete breaker check: proposal: codex failed (exit status 42)\n",
	});
});
fakes("auto retains recovery instructions for provider outages", async () => {
	const { run } = auto();
	stubEnv("FAKE_FAILS", "codex");
	expect(await run()).toMatchObject({
		code: 3,
		stderr: expect.stringContaining("proposal: codex logged out, run codex login"),
	});
	stubEnv("FAKE_LOGGED_OUT", undefined);
	stubEnv("FAKE_LIMITED", "1");
	expect(await run()).toMatchObject({
		code: 3,
		stderr: expect.stringContaining("proposal: codex usage limit, resets " + codexReset),
	});
});
fakes("auto reports the advisor's incomplete verdict without quoting its reason", async () => {
	const { run } = auto();
	stubEnv("FAKE_RULING", JSON.stringify({ verdict: "incomplete", reason: "private" }));
	expect(await run()).toEqual({
		code: 3,
		stdout: "",
		stderr: "quest: incomplete breaker check: adjudication: advisor returned incomplete\n",
	});
});
fakes("auto rejects a fix verdict without a prior defect", async () => {
	const { run } = auto();
	stubEnv("FAKE_RULING", JSON.stringify({ verdict: "confirmed fix", reason: "private" }));
	expect(await run()).toMatchObject({
		code: 3,
		stderr: "quest: incomplete breaker check: adjudication: unexpected confirmed fix for new claim\n",
	});
});
fakes("auto fails closed on corrupt state after a clean run", async () => {
	const { root, run } = auto();
	stubEnv("FAKE_ASK", JSON.stringify({ kind: "clean", contract: "private" }));
	expect(await run()).toEqual({ code: 0, stdout: "clean no verified defect\n", stderr: "" });
	const cache = join(root, ".git", "quest", "break");
	write(cache, readdirSync(cache)[0], "{private");
	expect(await run()).toEqual({
		code: 3,
		stdout: "",
		stderr: "quest: incomplete breaker check: cache: invalid JSON\n",
	});
});
fakes("auto explains how to recover from a misplaced workspace and a moved PR", async () => {
	const { root, run } = auto();
	stubEnv("XDG_RUNTIME_DIR", join(root, ".tmp"));
	expect(await run()).toMatchObject({
		code: 3,
		stderr: expect.stringContaining("workspace setup: set XDG_RUNTIME_DIR outside any repository"),
	});
	git(root, "commit", "-qm", "moved", "--allow-empty");
	git(root, "push", "-q", "origin", "HEAD:refs/pull/7/head");
	git(root, "checkout", "-q", "--detach", "HEAD^");
	expect(await run()).toMatchObject({
		code: 3,
		stderr: expect.stringContaining("PR fetch: head changed, rerun"),
	});
});
fakes("live write permission gates even forced runs, before fetching the PR", async () => {
	const { repo, calls } = setup();
	const { permissions } = onGitHub(repo, [
		{
			number: 7,
			sha: git(repo, "rev-parse", "HEAD"),
			body: "",
			author: { login: "guest", association: "COLLABORATOR" },
		},
	]);
	permissions.guest = "read";
	const args = ["--root", repo, "break", "7"];
	expect(await quest(...args, "--auto")).toMatchObject({
		code: 0,
		stdout: expect.stringContaining("skipped"),
	});
	expect(await quest(...args, "--force")).toMatchObject({
		code: 1,
		stderr: expect.stringContaining("write access"),
	});
	permissions.guest = "write";
	git(repo, "push", "-q", "origin", "HEAD:refs/pull/7/head");
	expect(await quest(...args, "--auto")).toMatchObject({
		code: 0,
		stdout: expect.stringContaining("outside breaker pilot"),
	});
	expect(calls()).toEqual([]);
});
fakes("gated worktrees discard credentials, private home and failed setups", async () => {
	const {
		target: { root, head },
		runtime,
	} = fixture();
	const before = git(root, "worktree", "list", "--porcelain");
	for (const name of [
		"GH_TOKEN",
		"AWS_PROFILE",
		"GITHUB_TOKEN",
		"OPENAI_API_KEY",
		"BWS_ACCESS_TOKEN",
		"SSH_AUTH_SOCK",
	])
		stubEnv(name, "never-expose");
	const result = await reproduce(
		root,
		head,
		{
			...probe,
			build: [
				"sh",
				"-c",
				"env | grep -E '^(GH_TOKEN|AWS_PROFILE|GITHUB_TOKEN|OPENAI_API_KEY|BWS_ACCESS_TOKEN|SSH_AUTH_SOCK|XDG_RUNTIME_DIR|HOME|TMPDIR|XDG_CONFIG_HOME|QUEST_GATE_ADMITTED)='; exit 2",
			],
		},
		runtime,
	);
	expect(result).toMatchObject({ stage: "build", code: 2 });
	expect(result.tail).toContain("QUEST_GATE_ADMITTED=1");
	expect(result.tail).not.toContain("never-expose");
	expect(result.tail).not.toContain("XDG_RUNTIME_DIR=");
	for (const name of ["HOME", "TMPDIR", "XDG_CONFIG_HOME"])
		expect(result.tail).toContain(name + "=" + root + "/.worktrees/break-");
	expect(git(root, "worktree", "list", "--porcelain")).toBe(before);
	expect(readdirSync(join(root, ".worktrees"))).toEqual([]);
});
fakes("probe cleanup removes nonempty 0555 build outputs without losing the test failure", async () => {
	const {
		target: { root, head },
		runtime,
	} = fixture();
	const build = ["sh", "-ec", 'mkdir "$HOME/out"; echo built > "$HOME/out/file"; chmod 0555 "$HOME/out"'];
	const result = await reproduce(root, head, { ...probe, build }, runtime);
	expect(result).toMatchObject({ stage: "test", code: 1, matched: true });
	expect(readdirSync(join(root, ".worktrees"))).toEqual([]);
});

fakes("probe cleanup leaves external symlink targets and hard-linked file modes alone", async () => {
	const {
		target: { root, head },
		runtime,
	} = fixture();
	const outside = join(root, "outside");
	write(outside, "file", "original");
	chmodSync(join(outside, "file"), 0o444);
	chmodSync(outside, 0o555);
	try {
		const build = [
			"sh",
			"-ec",
			'ln -s "$1" "$HOME/link"; ln "$1/file" "$HOME/file"; chmod 0555 "$HOME"',
			"sh",
			outside,
		];
		expect(await reproduce(root, head, { ...probe, build }, runtime)).toMatchObject({ stage: "test" });
		expect(readdirSync(join(root, ".worktrees"))).toEqual([]);
		expect(statSync(outside).mode & 0o777).toBe(0o555);
		expect(statSync(join(outside, "file")).mode & 0o777).toBe(0o444);
	} finally {
		chmodSync(outside, 0o700);
	}
});

for (const verdict of ["upheld", "intended change"]) {
	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"auto reports cleanup errors separately when the ruling is " + verdict,
		async () => {
			const { root, run } = auto();
			stubEnv(
				"FAKE_ASK",
				JSON.stringify({ ...probe, kind: "invariant", test: ["sh", "-c", "chmod 0555 ../.. && sh probe.sh"] }),
			);
			stubEnv("FAKE_RULING", JSON.stringify({ verdict, reason: "private" }));
			try {
				expect(await run()).toEqual({
					code: verdict === "upheld" ? 1 : 3,
					stdout: verdict === "upheld" ? "reproduced advisor upheld a contract violation\n" : "",
					stderr:
						verdict === "upheld"
							? "quest: breaker cleanup: EACCES\n"
							: "quest: incomplete breaker check: cleanup: EACCES\n",
				});
			} finally {
				chmodSync(join(root, ".worktrees"), 0o700);
			}
			stubEnv("FAKE_ASK", JSON.stringify({ kind: "clean", contract: "fresh pass" }));
			expect((await run()).stdout).toBe(
				verdict === "upheld"
					? "reproduced advisor upheld a contract violation\n"
					: "clean no verified defect\n",
			);
		},
	);

	fakes("A regression " + verdict + " by the advisor reuses its ruling and evidence", async () => {
		const { target, runtime, queued, calls } = fixture();
		stubEnv("FAKE_RULING", JSON.stringify({ verdict, reason: "documented contract" }));
		const result = await checkBreaker(target, runtime);
		const upheld = verdict === "upheld";
		expect(result.verdict).toBe(upheld ? "reproduced" : "clean");
		expect(JSON.stringify(result)).not.toContain("documented contract");
		expect(JSON.stringify(result)).not.toContain("probe.sh");
		expect(queued).toMatchObject([{ role: "breaking", breakerVerdict: result.verdict }, { role: "advising" }]);
		expect(calls().find((c) => c.stdin.includes("Independently adjudicate"))?.stdin).toContain(
			'"base":{"stage":"test","args":["sh","probe.sh"],"code":0',
		);
		expect((await checkBreaker(target, runtime)).verdict).toBe(upheld ? "reproduced" : "skipped");
		expect(queued.length).toBe(2);
		if (upheld) {
			git(target.root, "commit", "--allow-empty", "-qm", "unfixed");
			await expect(
				checkBreaker({ ...target, head: git(target.root, "rev-parse", "HEAD") }, runtime),
			).resolves.toMatchObject({ verdict: "reproduced" });
			const cached = await checkBreaker(
				{ ...target, head: git(target.root, "rev-parse", "HEAD") },
				{ ...runtime, entry: ["missing-gate", process.execPath], evidence: true },
			);
			expect(cached.verdict).toBe("reproduced");
		} else {
			stubEnv("FAKE_ASK", JSON.stringify({ kind: "clean", contract: "checked" }));
			expect((await checkBreaker({ ...target, mergeBase: target.head }, runtime)).verdict).toBe("clean");
		}
	});
}
fakes("an unsupported ruling stays incomplete, and only started sessions report outages", async () => {
	const { target, runtime, queued } = fixture();
	stubEnv("FAKE_FAILS", "codex,agy");
	await expect(checkBreaker(target, runtime)).rejects.toThrow("proposal: codex logged out");
	expect(queued).toEqual([]);
	stubEnv("FAKE_FAILS", "agy");
	await expect(checkBreaker(target, runtime)).rejects.toThrow("codex invalid ruling");
	expect(queued[0]).toMatchObject({
		role: "breaking",
		breakerVerdict: "outage",
	});
	stubEnv("FAKE_ASK", JSON.stringify({ kind: "clean", contract: "checked" }));
	expect((await checkBreaker(target, runtime)).verdict).toBe("clean");
});

fakes("a failure on both revisions never reaches the advisor", async () => {
	const { target, runtime, calls } = fixture();
	stubEnv("FAKE_ASK", JSON.stringify({ ...probe, test: ["sh", "-c", "echo 'wrong x'; exit 1"] }));
	expect((await checkBreaker(target, runtime)).verdict).toBe("clean");
	expect(calls().some((c) => c.stdin.includes("Independently adjudicate"))).toBe(false);
	expect(calls().some((c) => c.stdin.includes("Correct or withdraw"))).toBe(true);
});
fakes("a new API claim needs the advisor's explicit contract ruling without a base test", async () => {
	const { target, runtime, calls } = fixture();
	stubEnv("FAKE_ASK", JSON.stringify({ ...probe, kind: "invariant" }));
	stubEnv("FAKE_RULING", JSON.stringify({ verdict: "unsupported assumption", reason: "Unpromised order" }));
	expect(await checkBreaker(target, runtime)).toMatchObject({
		verdict: "clean",
		summary: expect.stringContaining("dismissed"),
	});
	expect(calls().find((c) => c.stdin.includes("Independently adjudicate"))?.stdin).toContain('"base":null');
	stubEnv("FAKE_ASK", "{}");
	await expect(checkBreaker(target, runtime, true)).rejects.toThrow("codex missing contract evidence");
	await expect(checkBreaker(target, runtime)).rejects.toThrow("codex missing contract evidence");
});

fakes("forced rerun preserves an unfixed upheld defect on resume", async () => {
	const { target, runtime } = fixture();
	stubEnv("FAKE_RULING", JSON.stringify({ verdict: "upheld", reason: "x must remain 1" }));
	expect((await checkBreaker(target, runtime)).verdict).toBe("reproduced");
	stubEnv("FAKE_ASK", JSON.stringify({ kind: "clean", contract: "No new claim" }));
	await checkBreaker(target, runtime, true);
	const resumed = await checkBreaker(target, runtime);
	if (resumed.verdict !== "reproduced") throw new Error(`Unfixed breaker claim resumed as ${resumed.verdict}`);
});

fakes("a passing same-head replay retains the upheld defect", async () => {
	const { target, runtime, bin } = fixture();
	stubEnv("FAKE_RULING", JSON.stringify({ verdict: "upheld", reason: "private" }));
	expect((await checkBreaker(target, runtime)).verdict).toBe("reproduced");
	write(bin, "pass.js", "process.send(0)");
	await expect(
		checkBreaker(target, { ...runtime, entry: [join(bin, "pass.js"), process.execPath] }, true),
	).rejects.toThrow("same-head replay: test passed, prior defect retained");
	expect((await checkBreaker(target, runtime)).verdict).toBe("reproduced");
});

fakes("a withdrawn base build failure stays distinct from the head failure", async () => {
	const { target, runtime } = fixture();
	stubEnv("FAKE_ASK", JSON.stringify({ ...probe, build: ["grep", "-q", "x = 2", "src/lib.ts"] }));
	stubEnv("FAKE_CORRECTION", JSON.stringify({ kind: "clean", contract: "private" }));
	expect(await checkBreaker(target, runtime)).toEqual({
		verdict: "inconclusive",
		summary: "correction exhausted: base build exited 1",
	});
});

fakes("PR revalidation rejects a clean run without exposing the underlying error", async () => {
	const { target, runtime } = fixture();
	stubEnv("FAKE_ASK", JSON.stringify({ kind: "clean", contract: "private" }));
	target.verify = async () => {
		throw new Error("private");
	};
	await expect(checkBreaker(target, runtime)).rejects.toThrow(/^incomplete breaker check: PR revalidation: failed$/);
});

fakes("an upstream contributor needs no upstream fetch remote to skip", async () => {
	const { repo } = setup();
	onGitHub(
		repo,
		[
			{
				number: 11,
				body: "",
				author: { login: "acme", association: "NONE" },
			},
		],
		true,
	);
	expect(
		await quest(
			"--root",
			repo,
			"break",
			"--auto",
			"--base",
			"origin/main",
			"https://github.com/upstream/widget/pull/11",
		),
	).toMatchObject({ code: 0, stdout: expect.stringContaining("skipped") });
	expect((await quest("--root", repo, "break")).code).toBe(2);
});
fakes("correction alone gets credit, with a match before the diagnostic tail", async () => {
	const { target, runtime, queued } = fixture();
	stubEnv("FAKE_ASK", JSON.stringify({ ...probe, test: ["true"] }));
	stubEnv(
		"FAKE_CORRECTION",
		JSON.stringify({
			...probe,
			test: ["sh", "-c", "sh probe.sh || { printf '%10000s' x; exit 1; }"],
		}),
	);
	stubEnv("FAKE_RULING", JSON.stringify({ verdict: "upheld", reason: "private" }));
	const fork = { repository: "acme/widget", id: 10 };
	expect((await checkBreaker({ ...target, fork }, runtime)).verdict).toBe("reproduced");
	expect(queued).toMatchObject([
		{ base: fork, breakerVerdict: "clean" },
		{ base: fork, breakerVerdict: "reproduced" },
		{ base: fork, role: "advising" },
	]);
});
fakes("unsuccessful probes count as clean without exposing their output", async () => {
	const { target, runtime, queued } = fixture();
	stubEnv("FAKE_ASK", JSON.stringify({ ...probe, test: ["sh", "-c", "echo private; exit 1"] }));
	expect(await checkBreaker(target, runtime)).toEqual({
		verdict: "inconclusive",
		summary: "correction exhausted: head test exited 1 without the expected failure",
	});
	expect(queued).toMatchObject([{ breakerVerdict: "clean" }, { breakerVerdict: "clean" }]);
});
fakes("a gate that exits before running the probe is an outage", async () => {
	const { target, runtime, bin } = fixture();
	write(bin, "gate.js", "process.exit(1)");
	await expect(checkBreaker(target, { ...runtime, entry: [join(bin, "gate.js"), process.execPath] })).rejects.toThrow(
		"build gate failed",
	);
});
fakes("a stale probe outside the pilot needs a targeted replacement and a ruling", async () => {
	const { target, runtime, calls } = fixture();
	stubEnv("FAKE_RULING", JSON.stringify({ verdict: "upheld", reason: "original invariant" }));
	await checkBreaker(target, runtime);
	write(target.root, "probe.sh", "changed");
	git(target.root, "add", "probe.sh");
	git(target.root, "commit", "-qm", "refactor");
	const next = {
		...target,
		size: "M" as const,
		head: git(target.root, "rev-parse", "HEAD"),
	};
	stubEnv("FAKE_ASK", JSON.stringify({ ...probe, patch: "", build: ["false"] }));
	await expect(checkBreaker(next, runtime)).rejects.toThrow("correction exhausted: head build exited 1");
	stubEnv("FAKE_ASK", JSON.stringify({ kind: "clean", contract: "nothing else" }));
	await expect(checkBreaker(next, runtime)).rejects.toThrow("recheck: clean proposal cannot resolve a prior defect");
	expect(calls().at(-1)?.stdin).toContain("original invariant");
	stubEnv(
		"FAKE_ASK",
		JSON.stringify({
			...probe,
			patch: probe.patch.replaceAll("probe.sh", "replacement.sh"),
			build: ["sh", "-n", "replacement.sh"],
			test: ["sh", "replacement.sh"],
		}),
	);
	expect((await checkBreaker(next, runtime)).verdict).toBe("reproduced");
});

fakes("cached and replayed evidence requires a verified private caller", async () => {
	const { target, runtime } = fixture();
	stubEnv("FAKE_RULING", JSON.stringify({ verdict: "upheld", reason: "private reason" }));
	stubEnv("XDG_STATE_HOME", join(target.root, "state"));
	stubEnv("CODEX_THREAD_ID", "caller");
	stubEnv("CLAUDE_CODE_SESSION_ID", undefined);
	stubEnv("ANTIGRAVITY_CONVERSATION_ID", undefined);
	const reveal = { ...runtime, evidence: true };
	expect((await checkBreaker(target, reveal)).summary).toContain("withheld");
	saveStarted(process.env, "codex", "caller", {
		origin: "acme/widget",
		repositories: ["acme/widget"],
		branch: "feature",
		transcript: join(target.root, "AGENTS.md"),
	});
	expect((await checkBreaker(target, reveal)).summary).toContain("probe.sh");
	expect(privateTranscript(process.env, "codex", "caller")).toBe(true);
	stubEnv("CODEX_THREAD_ID", "other");
	const blocked = await checkBreaker(target, reveal, true);
	expect(blocked.verdict).toBe("reproduced");
	expect(blocked.summary).toContain("withheld");
	expect(JSON.stringify(blocked)).not.toContain("probe.sh");
});

fakes("a corrected marker can settle the same claim without exposing the ruling", async () => {
	const { target, runtime, calls } = fixture();
	stubEnv("FAKE_ASK", JSON.stringify({ ...probe, failure: "old message" }));
	stubEnv("FAKE_CORRECTION", JSON.stringify(probe));
	stubEnv("FAKE_RULING", JSON.stringify({ verdict: "unsupported assumption", reason: "private" }));
	expect(await checkBreaker(target, runtime)).toEqual({
		verdict: "clean",
		summary: "advisor dismissed the claim (unsupported assumption)",
	});
	expect(calls().find((c) => c.stdin.includes("Independently adjudicate"))?.stdin).toContain("old message");
});

fakes("corrupt hunk counts are invalid proposals", async () => {
	const { target, runtime } = fixture();
	stubEnv("FAKE_ASK", JSON.stringify({ ...probe, patch: probe.patch.replace("+1 @@", "+1,2 @@") }));
	expect((await checkBreaker(target, runtime)).verdict).toBe("clean");
});
