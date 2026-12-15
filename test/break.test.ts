import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { breakerPilot, reviewShift } from "../packages/cli/src/models";

import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { cpSync, chmodSync, existsSync, mkdtempSync, rmSync, symlinkSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach } from "bun:test";
import { PassThrough } from "node:stream";
import { checkBreaker, diagnostics, reproduce } from "../packages/cli/src/break";
import { privateTranscript, saveStarted } from "../packages/cli/src/routing";
import type { Stopped } from "../packages/cli/src/send";
import { fakes, git, quest, questFrom, setup, write } from "./review-fakes";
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
			'(stdin.includes("Independently adjudicate") ? process.env.FAKE_RULING : stdin.includes("Correct or withdraw") && process.env.FAKE_CORRECTION ? process.env.FAKE_CORRECTION : process.env.FAKE_ASK) ?? "{}"',
		),
	);
	stubEnv("FAKE_ASK", JSON.stringify(probe));
	stubEnv("FAKE_RULING", "{}");
	stubEnv("FAKE_LOGGED_OUT", "1");
	stubEnv("FAKE_FAILS", "agy");
	return { target, runtime, calls, queued };
}
fakes("live write permission gates even forced runs, before fetching the PR", async () => {
	const { repo, bin, calls } = setup();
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
	const outage = await questFrom(["missing-gate", process.execPath], ...args, "--force");
	expect(outage).toMatchObject({ code: 3, stderr: expect.stringContaining("breaker sandbox unavailable") });
	if (process.platform === "linux") {
		write(bin, "mount", "#!/bin/sh\necho mount-denied >&2\nexit 1");
		chmodSync(join(bin, "mount"), 0o755);
		const failed = await questFrom([resolve("packages/cli/src/bin.ts"), process.execPath], ...args, "--force");
		expect(failed).toMatchObject({ code: 3, stderr: expect.stringContaining("mount-denied") });
	}
	expect(calls()).toEqual([]);
});
fakes("gated worktrees discard credentials, private home and failed setups", async () => {
	const {
		target: { root, head },
		runtime,
	} = fixture();
	const before = git(root, "worktree", "list", "--porcelain");
	const tree = join(root, "outer-group");
	write(tree, "open", "");
	stubEnv("QUEST_GATE_GROUP_TREE", tree);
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
				'test -z "${QUEST_GATE_GROUP_TREE+x}" && ! cat "$1/open" 2>/dev/null || exit 1; ' +
					"env | grep -E '^(GH_TOKEN|AWS_PROFILE|GITHUB_TOKEN|OPENAI_API_KEY|BWS_ACCESS_TOKEN|SSH_AUTH_SOCK|XDG_RUNTIME_DIR|HOME|TMPDIR|XDG_CONFIG_HOME|QUEST_GATE_ADMITTED)='; exit 2",
				"probe",
				tree,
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
for (const verdict of ["upheld", "intended change"]) {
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
	await expect(checkBreaker(target, runtime)).rejects.toThrow();
	expect(queued).toEqual([]);
	stubEnv("FAKE_FAILS", "agy");
	await expect(checkBreaker(target, runtime)).rejects.toThrow("incomplete breaker ruling");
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
fakes("ambiguous failures cannot be withdrawn or exposed", async () => {
	const { target, runtime } = fixture();
	stubEnv("FAKE_ASK", JSON.stringify({ ...probe, test: ["sh", "-c", "echo private; exit 1"] }));
	stubEnv("FAKE_CORRECTION", JSON.stringify({ kind: "clean", contract: "private" }));
	await expect(checkBreaker(target, runtime)).rejects.toThrow("incomplete breaker check");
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
	stubEnv("FAKE_ASK", JSON.stringify({ kind: "clean", contract: "nothing else" }));
	await expect(checkBreaker(next, runtime)).rejects.toThrow();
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

test("stdout survives a split startup marker on stderr", () => {
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const finish = diagnostics(stdout, stderr, "ready", "wrong x");
	stderr.write("setup\nrea");
	stdout.write("wrong ");
	stderr.end("dy\n");
	stdout.end("x");
	expect(finish()).toEqual({ tail: "wrong x", matched: true });
});

test.skipIf(process.platform !== "linux")(
	"namespace init handles TERM while its command is running",
	async () => {
		const { target, runtime } = fixture();
		const result = await reproduce(
			target.root,
			target.head,
			{
				...probe,
				build: ["sh", "-ec", 'test "$PPID" = 1; kill -TERM "$PPID"; exec sleep 60'],
			},
			{ ...runtime, signal: AbortSignal.timeout(5000) },
		);
		expect(result).toMatchObject({ stage: "build", code: 143 });
	},
	15000,
);

fakes("git outside the checkout stops before a linked worktree's unreadable .git file", async () => {
	const {
		target: { root, head },
		runtime,
	} = fixture();
	// Under the home, unlike the fixture's /tmp, no private mount stops git's discovery first.
	const dir = mkdtempSync(join(userInfo().homedir, ".quest-test-"));
	try {
		const linked = join(dir, "linked");
		git(root, "worktree", "add", "-q", "--detach", linked, head);
		const result = await reproduce(
			linked,
			head,
			{ ...probe, build: ["sh", "-ec", 'cd "$HOME"; git config --list >/dev/null'] },
			runtime,
		);
		expect(result.stage).toBe("test");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

fakes("generated commands can build and nest gates but cannot reach host files, processes or sockets", async () => {
	const {
		target: { root: source, head },
		runtime,
	} = fixture();
	const dir = mkdtempSync(join(userInfo().homedir, ".quest-test-"));
	const servers = [];
	try {
		// Exercise the private /tmp with no host directories rebound under it.
		const root = join(dir, "repo");
		cpSync(source, root, { recursive: true });
		write(dir, ".ssh/config", "private");
		write(dir, "toolchain/lib/value", "canonical");
		write(dir, "toolchain/bin/tool", '#!/bin/sh\ncat "$(dirname "$0")/../lib/value"');
		write(root, "bin/private", "private");
		chmodSync(join(dir, "toolchain/bin/tool"), 0o755);
		symlinkSync(join(dir, "toolchain/bin"), join(dir, "profile"));
		execFileSync(process.execPath, [
			"build",
			runtime.entry[0]!,
			"--target=bun",
			"--outfile",
			join(dir, "toolchain/bin/quest.js"),
		]);
		const path = process.env.PATH!.split(":").filter((p) => !p.startsWith("/tmp/"));
		stubEnv("PATH", [root + "/bin", dir + "/profile", dir + "/.ssh", ...path].join(":"));
		const sockets = [join(dir, "agent")];
		const run = "/run/user/" + process.getuid!();
		if (process.platform === "linux" && existsSync(run)) sockets.push(join(run, "quest-test-" + process.pid));
		for (const path of sockets) {
			const server = createServer((socket) => socket.destroy());
			servers.push(server);
			server.listen(path);
			await once(server, "listening");
		}
		const result = await reproduce(
			root,
			head,
			{
				...probe,
				build: [
					"sh",
					"-ec",
					'git show HEAD:src/lib.ts >built; test "$(git rev-list --count HEAD)" = 1; test ! -e .git/objects/info/alternates; test "$(tool)" = canonical; bun "$1/bin/quest.js" gate -- cmp built src/lib.ts',
					"build",
					join(dir, "toolchain"),
				],
				test: [
					"bun",
					"-e",
					`
				const fs = require("node:fs");
				if (process.env.QUEST_GATE_GROUP_TREE || process.env.QUEST_GATE_GROUP !== (process.platform === "darwin" ? "1" : undefined)) throw Error("gate state leaked");
				if (process.platform === "linux") {
					if (process.ppid !== 1) throw Error("missing namespace init");
					fs.writeFileSync("/tmp/break-test", "private");
					if (fs.readdirSync("/dev/shm").length) throw Error("host shared memory visible");
					fs.writeFileSync("/dev/shm/break-test", "private");
					if (BigInt("0x" + /SigIgn:\\s*(\\w+)/.exec(fs.readFileSync("/proc/self/status", "utf8"))[1]) & 6n) throw Error("INT or QUIT ignored");
				} else {
					const server = require("node:net").createServer().listen(0);
					await require("node:events").once(server, "listening");
					server.close();
					fs.writeFileSync("/dev/stderr", "ok");
				}
				for (const file of ${JSON.stringify([join(root, ".git/config"), join(root, "bin/private"), join(dir, ".ssh/config"), "/System/Volumes/Data" + join(dir, ".ssh/config")])}) {
					try { fs.readFileSync(file); throw Error("read host file"); } catch(e) { if (!["ENOENT","EACCES","EPERM"].includes(e.code)) throw e; }
				}
				try { fs.writeFileSync(${JSON.stringify(join(dir, "outside"))},""); throw Error("wrote sibling"); } catch(e) { if (!["ENOENT","EACCES","EPERM"].includes(e.code)) throw e; }
				if (process.platform === "linux" && fs.existsSync("/proc/${process.pid}/environ")) throw Error("host proc visible");
				if (process.platform === "darwin") {
					try {
						const ps = Bun.spawnSync(["/bin/ps","eww","-p","${process.pid}"]);
						if (ps.stdout.toString().includes("PATH=")) throw Error("host environment readable");
					} catch(e) { if (e.code !== "EPERM") throw e; }
				}
				for (const path of ${JSON.stringify(sockets)}) {
					await new Promise((resolve,reject)=>require("node:net").connect(path).once("connect",()=>reject(Error("host socket reachable"))).once("error",resolve));
				}
				if (process.platform === "linux") for (const timeout of [false, true]) {
					const child = Bun.spawnSync(["bun", ${JSON.stringify(join(dir, "toolchain/bin/quest.js"))}, "gate", ...(timeout ? ["--timeout", "1s"] : []), "--", "sh", "-c",
						"sleep 60 </dev/null >/dev/null 2>&1 & echo $! >pid; " + (timeout ? "wait" : "exit 0")]);
					if (child.exitCode !== (timeout ? 124 : 0)) throw Error(child.stderr.toString());
					const pid = fs.readFileSync("pid","utf8").trim();
					try {
						const state = fs.readFileSync("/proc/"+pid+"/stat","utf8").split(" ")[2];
						if (state !== "Z") throw Error("descendant still running: "+state);
					} catch (e) { if (e.code !== "ENOENT") throw e; }
				}
				console.log("confined");
			`,
				],
			},
			runtime,
		);
		expect(result).toMatchObject({ stage: "test", code: 0, tail: expect.stringContaining("confined") });
	} finally {
		for (const server of servers) server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
