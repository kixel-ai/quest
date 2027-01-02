// VISION.md's "External `/quest-run` is a compatibility floor", end to end. Someone outside Kixel, with Git, a GitHub
// token, and one reviewer CLI, takes a fresh repository from `quest init` to a reviewed, landed PR by the commands
// /quest-run drives. Each command is a real `quest` process whose environment is built from nothing, so it has no Kixel
// Quest URL or token, no Nix, and only the host settings written here.
//
// Nothing leaves the machine or reads the account's home. HOME, TMPDIR, and PATH are the test's own. `quest`
// starts from external-entry.ts, which answers GitHub's API from a local fake and records any other request. The `git`
// on PATH takes github.com for a local bare repository and allows no network protocol.

import { expect } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Infer } from "@kixel-ai/quest-protocol/schema";
import type { NextAction } from "../src/pr/next/action";
import type { applyOutput } from "../src/pr/next/apply";
import { type Model, REVIEWS, type ReviewModel, WRITERS } from "../src/review/models";
import { readRole } from "../src/review/routing";
import { UPSTREAM } from "./claim-fakes";
import { ExternalGitHub } from "./external-github";
import { initRepository, tempDir } from "./fixture";
import { config } from "./gate-shared";
import { type Call, effortOf, fakes, script, write } from "./review-fakes";

const which = (name: string) => execFileSync("which", [name], { encoding: "utf8" }).trim();

/** What any host has beside Git: neither `gh`, `nix`, `bun`, nor an agent CLI the scenario does not install. */
const TOOLS =
	process.platform === "win32"
		? []
		: ["bash", "cat", "mkfifo", "nice", "ps", "sh", "true", process.platform === "darwin" ? "lockf" : "flock"].map(
				(name) => [name, which(name)] as const,
			);

const ENTRY = fileURLToPath(new URL("external-entry.ts", import.meta.url));
const QUEST = "quest/m0/two.md";
/** A review with nothing to fix and no gate a person decides. */
const CLEAN = JSON.stringify({ score: 9, rationale: "Does what the quest asks.", findings: [], askFirst: [] });
/** A review with one blocking finding, for a round-1 -> /quest-iterate -> round-2 pass cycle. */
const BLOCKING = JSON.stringify({
	score: 5,
	rationale: "x must be 2, not 3.",
	findings: [{ file: "src/lib.ts", line: 1, severity: "high", title: "Wrong value for x", body: "Set x to 2." }],
	askFirst: [],
});

interface QuestOptions {
	env?: Record<string, string | undefined>;
	stdin?: string;
	stderr?: string | RegExp;
}

/** A new user's machine with `reviewer` installed, and their clone of an empty GitHub repository. */
async function outsider(
	reviewer: "claude" | "codex",
	variables: (root: string) => Record<string, string> = () => ({}),
) {
	const root = tempDir();
	const at = (name: string) => join(root, name);
	for (const name of ["bin", "calls", "home", "tmp"]) mkdirSync(at(name));
	const command = (name: string, body: string) =>
		writeFileSync(join(at("bin"), name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });

	const bare = initRepository(undefined, { bare: true });
	const github = new ExternalGitHub(bare);
	for (const [name, path] of TOOLS) symlinkSync(path, join(at("bin"), name));
	command("git", `export GIT_ALLOW_PROTOCOL=file\nexec "${which("git")}" -c "url.${bare}.insteadOf=${UPSTREAM}" "$@"`);
	writeFileSync(at("reviewer.js"), script(reviewer));
	writeFileSync(at("reply.json"), CLEAN);
	// Quest gives a reviewer few of its variables, so the fake's settings are the command's own.
	command(
		reviewer,
		`export FAKE_LOG="${at("calls")}"\nFAKE_REPLY=$(cat "${at("reply.json")}")\nexport FAKE_REPLY\nexec "${process.execPath}" "${at("reviewer.js")}" "$@"`,
	);
	writeFileSync(join(at("home"), ".gitconfig"), "[user]\n\tname = Outsider\n\temail = outsider@example.com\n");

	const env = {
		HOME: at("home"),
		PATH: at("bin"),
		TMPDIR: at("tmp"),
		GH_TOKEN: "token",
		// On Linux a review's checkout otherwise goes in /var/tmp, which every review on the host shares.
		QUEST_REVIEW_DIR: at("reviews"),
		EXTERNAL_GITHUB: await github.listen(),
		EXTERNAL_ESCAPES: at("escapes"),
		...variables(root),
	};

	/** Run `quest` in `cwd`, which must succeed and match `options.stderr` (or stay silent). Returns its stdout. */
	const quest = async (cwd: string, args: string[], options: QuestOptions = {}): Promise<string> => {
		const childEnv: Record<string, string> = { ...env };
		for (const [name, value] of Object.entries(options.env ?? {})) {
			if (value === undefined) delete childEnv[name];
			else childEnv[name] = value;
		}
		const child = spawn(process.execPath, ["--no-env-file", config, ENTRY, ...args], {
			cwd,
			env: childEnv,
			stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
		});
		if (options.stdin !== undefined) child.stdin!.end(options.stdin);
		let [stdout, stderr] = ["", ""];
		child.stdout!.setEncoding("utf8").on("data", (text: string) => {
			stdout += text;
		});
		child.stderr!.setEncoding("utf8").on("data", (text: string) => {
			stderr += text;
		});
		const code = await new Promise((resolve) => child.once("close", resolve));
		// Named first, since a request the fake cannot answer explains the failure it causes.
		if (options.stderr instanceof RegExp) {
			expect({ args, unmodeled: github.unmodeled, code }).toEqual({ args, unmodeled: [], code: 0 });
			expect(stderr).toMatch(options.stderr);
		} else {
			expect({ args, unmodeled: github.unmodeled, code, stderr }).toEqual({
				args,
				unmodeled: [],
				code: 0,
				stderr: options.stderr ?? "",
			});
		}
		return stdout;
	};
	const git = (cwd: string, ...args: string[]) =>
		execFileSync(join(at("bin"), "git"), ["-C", cwd, ...args], { env, encoding: "utf8", stdio: "pipe" }).trim();

	git(root, "clone", "-q", UPSTREAM, "project");
	return {
		github,
		quest,
		git,
		home: at("home"),
		work: at("project"),
		/** Set the JSON reply the fake reviewer returns on its next turn. */
		reply: (text: string) => writeFileSync(at("reply.json"), text),
		/** Every start of the reviewer CLI. */
		calls: () =>
			readdirSync(at("calls"))
				.filter((name) => name.endsWith(".json"))
				.sort()
				.map((name) => JSON.parse(readFileSync(join(at("calls"), name), "utf8")) as Call),
		/** The requests made of anything but GitHub's API. */
		escapes: () => (existsSync(at("escapes")) ? readFileSync(at("escapes"), "utf8") : ""),
	};
}

type Outsider = Awaited<ReturnType<typeof outsider>>;
type Applied = Infer<typeof applyOutput>;

interface LifecycleOptions {
	beforeStart?: () => Promise<void>;
	afterEdit?: (worktree: string) => Promise<void>;
	iterate?: boolean;
	afterLand?: () => Promise<void>;
}

/** Take the repository through the workflow, from `quest init` to the landed PR, on the harness and model given. */
async function lifecycle(
	{ github, quest, git, work, reply, calls, escapes }: Outsider,
	writers: readonly Model[],
	reviewer: ReviewModel,
	options: LifecycleOptions = {},
) {
	const next = async (opt?: QuestOptions) => JSON.parse(await quest(work, ["next", "--json"], opt)) as NextAction[];
	const apply = async (opt?: QuestOptions) =>
		JSON.parse(await quest(work, ["next", "--apply", "--json"], opt)) as Applied;

	write(work, "src/lib.ts", "export const x = 1;\n");
	expect(await quest(work, ["init"])).toContain(".claude/skills/quest-run/SKILL.md\n");
	expect(await quest(work, ["init"])).toBe("");
	expect(await quest(work, ["check"])).toBe("quest: 1 documents ok\n");
	write(work, "quest/m0/README.md", "# M0\n\n## Goal\n\nA first release.\n");
	write(work, QUEST, "# [S] Make x two\n\n## Goal\n\n`x` is 2.\n");
	expect(await quest(work, ["check"])).toBe("quest: 3 documents ok\n");
	git(work, "add", "-A");
	git(work, "commit", "-qm", "Set up Quest");
	git(work, "push", "-q", "origin", "HEAD:main");

	await options.beforeStart?.();

	const ready = { action: "dispatch_start", quest: QUEST, size: "S", arm: null };
	const starts = await next();
	expect(starts).toMatchObject([ready]);
	expect(starts[0]).toHaveProperty(
		"models",
		writers.map((model) => expect.objectContaining(model)),
	);
	const admitted = await apply();
	expect(admitted).toMatchObject({
		dispatches: [{ item: ready, host: "local", env: { QUEST_GATE_ADMIT_LEASE: expect.any(String) } }],
		deferred: [],
		errors: [],
	});

	const [url, worktree] = (await quest(work, ["start", QUEST])).trimEnd().split("\n") as [string, string];
	expect(url).toBe("https://github.com/example/project/pull/1");
	expect(github.pulls).toMatchObject([{ draft: true, state: "open", head: { ref: "quest/m0/two" } }]);

	// The dispatched session's first gate runs in the room `quest next --apply` held for it.
	const initial = options.iterate ? "export const x = 3;\n" : "export const x = 2;\n";
	write(worktree, "src/lib.ts", initial);
	git(worktree, "rm", "-q", QUEST);
	git(worktree, "add", "-A");
	const lease = admitted.dispatches[0]!.env;
	expect(await quest(worktree, ["gate", "--", "cat", "src/lib.ts"], { env: lease })).toBe(initial);
	await options.afterEdit?.(worktree);
	git(worktree, "commit", "-qm", "feat: make x two");
	git(worktree, "push", "-q", "origin", "HEAD");
	let head = git(worktree, "rev-parse", "HEAD");

	const { harness, model, effort } = reviewer;
	if (options.iterate) {
		reply(BLOCKING);
		expect(JSON.parse(await quest(worktree, ["review", "--json"]))).toMatchObject({
			disposition: "respond",
			record: { url },
			recordError: null,
			rounds: [
				{
					head,
					round: 1,
					reviewer: harness,
					model,
					effort,
					findings: [expect.objectContaining({ severity: "high", title: "Wrong value for x" })],
				},
			],
			tallies: [
				expect.objectContaining({ reviewer: harness, rounds: 1, findings: { high: 1, medium: 0, low: 0 }, fixed: 0 }),
			],
			skipped: [],
			next: expect.stringContaining("next respond"),
		});
		expect(github.reviewOf(head)).toMatchObject({ state: "FAILURE" });

		// Marking the PR ready while review has open findings cannot land it, and `quest next` routes it to /quest-iterate.
		// (`quest next --apply` currently defers S-PR iterates on a 1-reviewer host as `no_eligible_host`; see #3183.)
		const failedWarning = `quest: example/project#1: the newest quest review status on the head's diff, on ${head}, did not pass\n`;
		expect(await quest(worktree, ["pr", "ready", url], { stderr: failedWarning })).toMatch(/^not landed:/);
		expect(github.pulls).toMatchObject([{ draft: false, state: "open" }]);
		expect(await next({ stderr: failedWarning })).toMatchObject([
			{
				action: "dispatch_iterate",
				pr: url,
				head,
				reasons: [
					{ code: "open_findings", detail: null },
					{ code: "missing_review", detail: null },
				],
				models: expect.arrayContaining([
					expect.objectContaining({ routeCommand: expect.stringContaining("--role iterating") }),
				]),
			},
		]);

		// Fix the finding, push a second commit, and pass Round 2 with saved multi-round review state.
		const firstHead = head;
		write(worktree, "src/lib.ts", "export const x = 2;\n");
		git(worktree, "add", "-A");
		git(worktree, "commit", "-qm", "fix: set x to 2");
		git(worktree, "push", "-q", "origin", "HEAD");
		head = git(worktree, "rev-parse", "HEAD");

		const response = "1. Fixed x to 2 in src/lib.ts:1.\n";
		reply(CLEAN);
		expect(
			JSON.parse(await quest(worktree, ["review", "--responses", "-", "--json"], { stdin: response })),
		).toMatchObject({
			disposition: "done",
			record: { url },
			recordError: null,
			rounds: [
				{
					head,
					round: 2,
					reviewer: harness,
					model,
					effort,
					findings: [],
					earlier: {
						head: firstHead,
						findings: [expect.objectContaining({ number: 1, disposition: "fixed", title: "Wrong value for x" })],
					},
				},
			],
			tallies: [
				expect.objectContaining({ reviewer: harness, rounds: 2, findings: { high: 1, medium: 0, low: 0 }, fixed: 1 }),
			],
			skipped: [],
		});
		const turns = calls().filter((call) => effortOf(call) !== null);
		expect(turns).toHaveLength(2);
		for (const turn of turns) expect([turn.argv.includes(model), effortOf(turn)]).toEqual([true, effort]);
		expect(turns[1]!.stdin).toContain("<earlier-findings>");
		expect(turns[1]!.stdin).toContain("Wrong value for x");
		expect(turns[1]!.stdin).toContain("Fixed x to 2 in src/lib.ts:1.");
		expect(github.reviewOf(head)).toMatchObject({ state: "SUCCESS" });
	} else {
		expect(JSON.parse(await quest(worktree, ["review", "--json"]))).toMatchObject({
			disposition: "done",
			record: { url },
			recordError: null,
			rounds: [{ head, reviewer: harness, model, effort }],
			skipped: [],
		});
		const turns = calls().filter((call) => effortOf(call) !== null);
		expect(turns).not.toBeEmpty();
		for (const turn of turns) expect([turn.argv.includes(model), effortOf(turn)]).toEqual([true, effort]);
		expect(github.reviewOf(head)).toMatchObject({ state: "SUCCESS" });

		await quest(worktree, ["pr", "ready", url]);
		expect(github.pulls).toMatchObject([{ draft: false, state: "open" }]);
	}

	// The repository's CI, which its base does not require.
	github.post(head, { context: "ci", state: "success" });
	expect(await next()).toMatchObject([{ action: "merge_candidate", pr: url, head }]);

	// Without quest-land, GitHub's own merge lands it, and the next round brings the checkout up to it.
	expect(await apply()).toMatchObject({ applied: [{ stage: "land", pr: url, head, outcome: "merged" }], errors: [] });
	expect(await apply()).toMatchObject({ dispatches: [], remaining: [], errors: [] });
	expect(readFileSync(join(work, "src/lib.ts"), "utf8")).toBe("export const x = 2;\n");
	expect(await quest(work, ["check"])).toBe("quest: 2 documents ok\n");
	await options.afterLand?.();
	expect(escapes()).toBe("");
}

fakes("an outside repository goes from init to a landed PR on the built-in defaults", async () => {
	const user = await outsider("claude");
	await lifecycle(user, WRITERS.S, REVIEWS.S.models[0]!);
});

fakes("a host's models.json routes an outside repository whose quest.toml uses no Nix", async () => {
	const claudeSession = "0d2f9a3e-6f0a-4c57-8b0e-0f3c6f6f2b11";
	const agySession = "6b5a92f4-1a81-4d76-9f9a-5d2e1189c002";
	const user = await outsider("codex", (root) => ({
		XDG_CONFIG_HOME: join(root, "config"),
		CLAUDECODE: "1",
		CLAUDE_CODE_SESSION_ID: claudeSession,
	}));
	const own: ReviewModel = { harness: "codex", model: "house-model", effort: "low" };
	write(
		join(user.work, ".."),
		"config/quest/models.json",
		JSON.stringify({ writers: { S: [own] }, reviews: { S: { seats: 1, models: [own] } } }),
	);
	write(user.work, "quest.toml", '[repo]\ntoolchain = "host"\n\n[tests.unit]\ntier = "gate"\nrun = "true"\n');
	const checkpoint = {
		command: "/quest-run",
		delegates: [],
		decisions: [],
		picks: [],
		afk: null,
		retries: {},
	};
	await lifecycle(user, [own], own, {
		beforeStart: async () => {
			// Antigravity records its role directly from ANTIGRAVITY_CONVERSATION_ID without a hook.
			await user.quest(user.work, ["records", "route", "--role", "coordinating"], {
				env: { ANTIGRAVITY_CONVERSATION_ID: agySession, CLAUDE_CODE_SESSION_ID: undefined },
			});
			expect(readRole({ XDG_STATE_HOME: join(user.home, ".local", "state") }, "agy", agySession)).toBe("coordinating");

			await user.quest(user.work, ["loop", "--save"], { stdin: JSON.stringify(checkpoint) });
			expect(JSON.parse(await user.quest(user.work, ["loop"]))).toMatchObject({
				...checkpoint,
				owner: expect.objectContaining({ harness: "claude", session: claudeSession }),
			});
		},
		afterEdit: async (worktree) => {
			await user.quest(worktree, ["test", "--tier", "gate"], {
				stderr:
					/quest: base [^\n]+, \d+ changed paths\n[\s\S]*quest: unit passed in [\d.]+s\n[\s\S]*quest: ran unit \([\d.]+s\)\n[\s\S]*quest: 1 passed\n/,
			});
		},
		iterate: true,
		afterLand: async () => {
			await user.quest(user.work, ["loop", "--clear"]);
			expect(JSON.parse(await user.quest(user.work, ["loop"]))).toBeNull();
		},
	});
});
