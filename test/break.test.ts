import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { breakerPilot, reviewShift } from "../packages/cli/src/models";

import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach } from "bun:test";
import { checkBreaker, reproduce } from "../packages/cli/src/break";
import type { Stopped } from "../packages/cli/src/send";
import { fakes, git, quest, setup, write } from "./review-fakes";
import { onGitHub } from "./review-shared";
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
			'(stdin.includes("Independently adjudicate") ? process.env.FAKE_RULING : process.env.FAKE_ASK) ?? "{}"',
		),
	);
	stubEnv("FAKE_ASK", JSON.stringify(probe));
	stubEnv("FAKE_RULING", "{}");
	stubEnv("FAKE_LOGGED_OUT", "1");
	stubEnv("FAKE_FAILS", "agy");
	return { target, runtime, calls, queued };
}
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
	expect(await quest(...args, "--auto")).toMatchObject({ code: 0, stdout: expect.stringContaining("skipped") });
	expect(await quest(...args, "--force")).toMatchObject({ code: 1, stderr: expect.stringContaining("write access") });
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
				"env | grep -E '^(GH_TOKEN|AWS_PROFILE|GITHUB_TOKEN|OPENAI_API_KEY|BWS_ACCESS_TOKEN|SSH_AUTH_SOCK|HOME|TMPDIR|XDG_CONFIG_HOME|QUEST_GATE_ADMITTED)='; exit 2",
			],
		},
		runtime,
	);
	expect(result).toMatchObject({ stage: "build", code: 2 });
	expect(result.tail).toContain("QUEST_GATE_ADMITTED=1");
	expect(result.tail).not.toContain("never-expose");
	for (const name of ["HOME", "TMPDIR", "XDG_CONFIG_HOME"])
		expect(result.tail).toContain(name + "=" + root + "/.worktrees/break-");
	expect(git(root, "worktree", "list", "--porcelain")).toBe(before);
	expect(readdirSync(join(root, ".worktrees"))).toEqual([]);
});
for (const verdict of ["upheld", "dismissed"]) {
	fakes("A regression " + verdict + " by the advisor reuses its ruling and evidence", async () => {
		const { target, runtime, queued, calls } = fixture();
		stubEnv("FAKE_RULING", JSON.stringify({ verdict, reason: "documented contract" }));
		const result = await checkBreaker(target, runtime);
		const upheld = verdict === "upheld";
		expect(result.verdict).toBe(upheld ? "reproduced" : "clean");
		expect(result.summary).toContain("documented contract");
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
		} else {
			stubEnv("FAKE_ASK", JSON.stringify({ kind: "clean", contract: "checked" }));
			expect((await checkBreaker({ ...target, mergeBase: target.head }, runtime)).verdict).toBe("clean");
		}
	});
}
fakes("an unsupported ruling stays incomplete, and only started sessions report outages", async () => {
	const { target, runtime, queued } = fixture();
	stubEnv("FAKE_FAILS", "codex,agy");
	await expect(checkBreaker(target, runtime)).rejects.toThrow();
	expect(queued).toEqual([]);
	stubEnv("FAKE_FAILS", "agy");
	await expect(checkBreaker(target, runtime)).rejects.toThrow("incomplete breaker ruling");
	expect(queued[0]).toMatchObject({ role: "breaking", breakerVerdict: "outage" });
	stubEnv("FAKE_ASK", JSON.stringify({ kind: "clean", contract: "checked" }));
	expect((await checkBreaker(target, runtime)).verdict).toBe("clean");
});

fakes("a failure on both revisions never reaches the advisor", async () => {
	const { target, runtime, calls } = fixture();
	stubEnv("FAKE_ASK", JSON.stringify({ ...probe, test: ["sh", "-c", "echo 'wrong x'; exit 1"] }));
	await expect(checkBreaker(target, runtime)).rejects.toThrow("unverified breaker claim");
	expect(calls().some((c) => c.stdin.includes("Independently adjudicate"))).toBe(false);
	expect(calls().some((c) => c.stdin.includes("Correct or withdraw"))).toBe(true);
});
fakes("a new API claim needs the advisor's explicit contract ruling without a base test", async () => {
	const { target, runtime, calls } = fixture();
	stubEnv("FAKE_ASK", JSON.stringify({ ...probe, kind: "invariant" }));
	stubEnv("FAKE_RULING", JSON.stringify({ verdict: "dismissed", reason: "Unpromised order" }));
	expect(await checkBreaker(target, runtime)).toMatchObject({
		verdict: "clean",
		summary: expect.stringContaining("Unpromised order"),
	});
	expect(calls().find((c) => c.stdin.includes("Independently adjudicate"))?.stdin).toContain('"base":null');
	stubEnv("FAKE_ASK", "{}");
	await expect(checkBreaker(target, runtime, true)).rejects.toThrow();
	await expect(checkBreaker(target, runtime)).rejects.toThrow();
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
