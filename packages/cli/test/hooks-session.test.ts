// `quest hook` as sessions and subagents start and end their turns: the rules it adds and the origins and branches it notes.

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { REFERENCE_LINE } from "@kixel-ai/quest-core/init";
import { stubEnv } from "@kixel-ai/quest-test-support/stubs";
import { CONTEXT_PACKS, contextPacks, repositoryContext } from "../src/quest/context";
import { agyHook } from "../src/quest/hooks/agy";
import { CODEX_POLL_RULE } from "../src/quest/hooks/codex";
import { hook, LOADED_NOTE } from "../src/quest/hooks/dispatch";
import { setup } from "../src/quest/hooks/settings";
import { CONTEXT_LIMIT } from "../src/quest/hooks/shared";
import { CHECKED_CONTEXT } from "../src/quest/rules";
import { init } from "../src/quest/setup";
import { CONTEXT } from "../src/quest/skills";
import {
	noteBranch,
	readRole,
	readRouting,
	readStarted,
	saveRole,
	saveRouting,
	saveStarted,
	sweepRoutingState,
} from "../src/review/routing";
import * as upgrades from "../src/sys/upgrade";
import * as release from "../src/telemetry/release";
import { cachedStale, staleRelease } from "../src/telemetry/release";
import { initRepository, run, tempDir } from "./fixture";
import { checkout, claude } from "./hooks-fixture";

afterEach(() => {
	mock.restore();
});

test.each(["SessionStart", "SubagentStart"])("%s adds the rules in a repository that uses Quest", (event) => {
	const cwd = checkout(`# Agents\n\n${REFERENCE_LINE}\n`);
	expect(JSON.parse(hook({ hook_event_name: event, cwd, source: "compact" }))).toEqual({
		hookSpecificOutput: { hookEventName: event, additionalContext: LOADED_NOTE + CONTEXT },
	});
});

test("SessionStart defers to repository rollout rules only in the orchestrator note", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const root = dirname(dirname(cwd));
	writeFileSync(join(root, "quest.toml"), '[repo]\ndecisions = "orchestrator"\n');
	const context = JSON.parse(hook({ hook_event_name: "SessionStart", cwd, source: "startup" })).hookSpecificOutput
		.additionalContext;
	const rollout = "Follow any deployed expand-contract or live-fleet rollout rules in AGENTS.md.";
	expect(context).toContain(rollout);
	expect(context).not.toContain("In pre-production");
	expect(context).toContain("--role advice");
	expect(context).toContain(
		"external contributors, rejected plans or quest/PR drops, and uncertainty on the best long-term direction",
	);
	writeFileSync(join(root, "quest.toml"), "[repo]\nauto_merge = true\n");
	const ordinary = JSON.parse(hook({ hook_event_name: "SessionStart", cwd, source: "startup" })).hookSpecificOutput
		.additionalContext;
	expect(ordinary).not.toContain(rollout);
});

test.each(["SessionStart", "SubagentStart"])(
	"%s adds the primary language packs for the root's manifests: in one output beside the rules",
	(event) => {
		const cwd = checkout(`${REFERENCE_LINE}\n`);
		const root = dirname(dirname(cwd));
		for (const file of ["Cargo.toml", "flake.nix"]) writeFileSync(join(root, file), "");
		// A manifest below the root names no primary language.
		writeFileSync(join(cwd, "package.json"), "{}");
		// A directory with a manifest's name is no manifest.
		mkdirSync(join(root, "package.json"));
		const input = { hook_event_name: event, cwd, source: "compact" };
		const packs = contextPacks(["nix", "rust"]);
		expect(JSON.parse(hook(input)).hookSpecificOutput.additionalContext).toBe(`${LOADED_NOTE}${CONTEXT}\n${packs}`);
		expect(JSON.parse(hook(input, { env: {}, codex: true })).hookSpecificOutput.additionalContext).toBe(
			`${LOADED_NOTE}${CONTEXT}\n${CODEX_POLL_RULE}\n${packs}`,
		);
		expect(hook({ ...input, cwd: checkout(null) })).toBe("");
	},
);

test("the rules and every primary language pack together fit Claude Code's per-hook context cap", () => {
	// The stub note's longest form, as a checkout with drifted stubs adds it.
	const note = 450;
	const languages = CONTEXT_PACKS.filter((pack) => pack.manifests).map((pack) => pack.name);
	expect(languages).toEqual(["nix", "python", "rust", "ts"]);
	expect(LOADED_NOTE.length + CONTEXT.length + note + 1 + contextPacks(languages).length).toBeLessThan(CONTEXT_LIMIT);
});

test("a new session or subagent keeps its origin's GitHub repositories and branch while its transcript stays", () => {
	const env = { XDG_STATE_HOME: tempDir() };
	const root = initRepository();
	writeFileSync(join(root, "AGENTS.md"), `# Agents\n\n${REFERENCE_LINE}\n`);
	init(root);
	const transcript = join(tempDir(), "s.jsonl");
	writeFileSync(transcript, "");
	// Origin fetches from the upstream and pushes to a fork, which heads the PR; another remote is no PR's.
	execFileSync("git", ["-C", root, "remote", "add", "origin", "https://github.com/Up/Proj.git"]);
	execFileSync("git", ["-C", root, "remote", "set-url", "--push", "origin", "git@github.com:me/proj.git"]);
	execFileSync("git", ["-C", root, "remote", "add", "mirror", "https://github.com/acme/mirror.git"]);
	execFileSync("git", ["-C", root, "commit", "-q", "--allow-empty", "-m", "base"]);
	execFileSync("git", ["-C", root, "checkout", "-q", "-b", "quest/m0/a"]);
	const start = (input: object, deps: Parameters<typeof hook>[1] = { env }) =>
		JSON.parse(hook({ hook_event_name: "SessionStart", cwd: root, transcript_path: transcript, ...input }, deps));
	expect(start({ session_id: "s1", source: "startup" })).toEqual({
		hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: LOADED_NOTE + CONTEXT },
	});
	const first = { origin: "up/proj", repositories: ["up/proj", "me/proj"], branch: "quest/m0/a" };
	expect(readStarted(env, "claude", "s1")).toEqual(first);
	// A resumed or compacted session began before, maybe elsewhere, so it keeps nothing new.
	execFileSync("git", ["-C", root, "checkout", "-q", "-b", "other"]);
	for (const source of ["resume", "compact"]) start({ session_id: "s1", source });
	start({ session_id: "s0", source: "resume" });
	expect([readStarted(env, "claude", "s1"), readStarted(env, "claude", "s0")]).toEqual([first, null]);
	// A Claude Code subagent keeps its own, under its agent ID, as token-max names its session.
	hook(
		{ hook_event_name: "SubagentStart", cwd: root, session_id: "s1", agent_id: "a1", transcript_path: transcript },
		{ env },
	);
	expect(readStarted(env, "claude", "a1")).toEqual({ ...first, branch: "other" });
	// A resumed subagent starts again under the same ID and keeps its first start.
	execFileSync("git", ["-C", root, "checkout", "-q", "quest/m0/a"]);
	hook(
		{ hook_event_name: "SubagentStart", cwd: root, session_id: "s1", agent_id: "a1", transcript_path: transcript },
		{ env },
	);
	expect(readStarted(env, "claude", "a1")).toEqual({ ...first, branch: "other" });
	// Codex names no harness in its input, so its flag does; a detached checkout started on no branch. A URL rewrite
	// reads as Quest reads it.
	execFileSync("git", ["-C", root, "checkout", "-q", "--detach"]);
	execFileSync("git", ["-C", root, "remote", "set-url", "origin", "gh:acme/proj"]);
	execFileSync("git", ["-C", root, "config", "--unset", "remote.origin.pushurl"]);
	execFileSync("git", ["-C", root, "config", "url.https://github.com/.insteadOf", "gh:"]);
	start({ session_id: "t1", source: "startup" }, { env, codex: true });
	expect(readStarted(env, "codex", "t1")).toEqual({ origin: "acme/proj", repositories: ["acme/proj"], branch: null });
	expect(readStarted(env, "claude", "t1")).toBeNull();
	// An origin fetching from a mirror off GitHub and pushing to GitHub keeps the repository it pushes to, with no
	// origin to route by, as its live checkout has none.
	execFileSync("git", ["-C", root, "remote", "set-url", "origin", "https://gitlab.com/acme/proj.git"]);
	execFileSync("git", ["-C", root, "remote", "set-url", "--push", "origin", "git@github.com:Me/Proj.git"]);
	start({ session_id: "m1", source: "startup" });
	expect(readStarted(env, "claude", "m1")).toEqual({ origin: null, repositories: ["me/proj"], branch: null });
	execFileSync("git", ["-C", root, "config", "--unset", "remote.origin.pushurl"]);
	// An origin off GitHub has no PR for a record to name; an ephemeral session keeps no transcript to report.
	start({ session_id: "s2", source: "startup" });
	execFileSync("git", ["-C", root, "remote", "set-url", "origin", "https://github.com/acme/proj.git"]);
	start({ session_id: "s3", source: "startup", transcript_path: null });
	expect([readStarted(env, "claude", "s2"), readStarted(env, "claude", "s3")]).toEqual([null, null]);
	// A day later, a new start drops each whose transcript is gone, but not a Codex rollout archived since, which
	// token-max still reads; an unreadable one reads as none.
	const codex = tempDir();
	const rollout = join(codex, "sessions", "2026", "11", "06", "rollout-2026-11-06T10-00-00-t2.jsonl");
	mkdirSync(join(codex, "archived_sessions"), { recursive: true });
	writeFileSync(join(codex, "archived_sessions", "rollout-2026-11-06T10-00-00-t2.jsonl"), "");
	const kept = { origin: "acme/proj", repositories: ["acme/proj"], branch: null };
	saveStarted(env, "codex", "t2", { ...kept, transcript: rollout });
	const later = join(tempDir(), "later.jsonl");
	writeFileSync(later, "");
	rmSync(transcript);
	const dir = join(env.XDG_STATE_HOME, "quest", "started");
	const day = Date.now() + 25 * 3_600_000;
	saveStarted(env, "claude", "s4", { ...kept, transcript: later }, day);
	sweepRoutingState(env, day);
	expect(readStarted(env, "claude", "s1")).toBeNull();
	expect(readStarted(env, "codex", "t2")).toEqual(kept);
	expect(readStarted(env, "claude", "s4")).toEqual(kept);
	for (const name of readdirSync(dir)) if (name.endsWith(".json")) writeFileSync(join(dir, name), "{");
	expect(readStarted(env, "claude", "s4")).toBeNull();
	// A start that cannot be kept still loads the rules, and tells the person.
	const unwritable = { XDG_STATE_HOME: tempDir() };
	mkdirSync(join(unwritable.XDG_STATE_HOME, "quest"));
	writeFileSync(join(unwritable.XDG_STATE_HOME, "quest", "started"), "");
	expect(start({ session_id: "s5", source: "startup", transcript_path: later }, { env: unwritable })).toEqual({
		hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: LOADED_NOTE + CONTEXT },
		systemMessage: expect.stringContaining("quest: cannot keep where this session started"),
	});
});

test("SessionStart adds nothing where the repository does not use Quest", () => {
	expect(hook({ hook_event_name: "SessionStart", cwd: checkout("# Agents\n\nRun the tests.\n") })).toBe("");
	expect(hook({ hook_event_name: "SessionStart", cwd: checkout(null) })).toBe("");
	expect(hook({ hook_event_name: "SessionStart", cwd: tempDir() })).toBe("");
});

test("a Codex session notes each branch its turns end on and each quest it claims", () => {
	const env = { XDG_STATE_HOME: tempDir() };
	const root = initRepository();
	writeFileSync(join(root, "AGENTS.md"), `# Agents\n\n${REFERENCE_LINE}\n`);
	init(root);
	execFileSync("git", ["-C", root, "remote", "add", "origin", "https://github.com/acme/proj.git"]);
	execFileSync("git", ["-C", root, "commit", "-q", "--allow-empty", "-m", "base"]);
	execFileSync("git", ["-C", root, "checkout", "-q", "-b", "t3code/start"]);
	const transcript = join(tempDir(), "rollout.jsonl");
	writeFileSync(transcript, "");
	const codex = { env, codex: true };
	const base = { cwd: root, session_id: "x1", turn_id: "t1", transcript_path: transcript };
	hook({ ...base, hook_event_name: "SessionStart", source: "startup" }, codex);
	const stop = () => hook({ ...base, hook_event_name: "Stop" }, codex);
	const reached = () => readStarted(env, "codex", "x1")?.branches?.map((b) => b.name);
	// A turn ending on the branch it started on notes it too, so a session that leaves and comes back orders it last.
	stop();
	expect(reached()).toEqual(["t3code/start"]);
	execFileSync("git", ["-C", root, "checkout", "-q", "-b", "quest/m0/a"]);
	stop();
	stop();
	const started = readStarted(env, "codex", "x1")!;
	expect(started).toMatchObject({ origin: "acme/proj", branch: "t3code/start" });
	expect(started.branches!.map((b) => b.name)).toEqual(["t3code/start", "quest/m0/a"]);
	const [, moved] = started.branches!;
	expect(moved!.first).toBeLessThanOrEqual(moved!.last);
	// A detached HEAD names no branch.
	execFileSync("git", ["-C", root, "checkout", "-q", "--detach"]);
	stop();
	expect(reached()).toEqual(["t3code/start", "quest/m0/a"]);
	// A Codex child is named by its agent ID; one with no kept start notes nothing.
	execFileSync("git", ["-C", root, "checkout", "-q", "quest/m0/a"]);
	hook({ ...base, hook_event_name: "SubagentStop", agent_id: "child", agent_transcript_path: transcript }, codex);
	expect(readStarted(env, "codex", "child")).toBeNull();
	// `quest start` notes the claim for a lone Codex session, but not where a Claude Code session is named too.
	expect(noteBranch({ branch: "quest/m0/b" }, unwarned, { ...env, CODEX_THREAD_ID: "x1" }, 1)).toBe(true);
	expect(
		noteBranch({ branch: "quest/m0/c" }, unwarned, { ...env, CODEX_THREAD_ID: "x1", CLAUDE_CODE_SESSION_ID: "c1" }),
	).toBe(false);
	expect(noteBranch({ branch: "quest/m0/c" }, unwarned, { ...env, CLAUDE_CODE_SESSION_ID: "c1" })).toBe(false);
	expect(noteBranch({ branch: "quest/m0/c" }, unwarned, { ...env, CODEX_THREAD_ID: "unknown" })).toBe(false);
	expect(reached()).toEqual(["t3code/start", "quest/m0/a", "quest/m0/b"]);
	expect(readStarted(env, "codex", "x1")!.branches!.at(-1)).toEqual({ name: "quest/m0/b", first: 1, last: 1 });
	// A start whose noted branches are malformed reads as none.
	const dir = join(env.XDG_STATE_HOME, "quest", "started");
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json")) continue;
		const kept = JSON.parse(readFileSync(join(dir, name), "utf8"));
		writeFileSync(join(dir, name), JSON.stringify({ ...kept, branches: [{ name: "a", first: 2, last: 1 }] }));
	}
	expect(readStarted(env, "codex", "x1")).toBeNull();
});

/** Fails a test whose branch note could not be kept. */
const unwarned = (message: string) => {
	throw new Error(message);
};

test("an Antigravity conversation keeps where it started and notes each branch it stops on", () => {
	const env = { XDG_STATE_HOME: tempDir() };
	const root = initRepository();
	writeFileSync(join(root, "AGENTS.md"), `# Agents\n\n${REFERENCE_LINE}\n`);
	init(root);
	execFileSync("git", ["-C", root, "remote", "add", "origin", "https://github.com/acme/proj.git"]);
	execFileSync("git", ["-C", root, "commit", "-q", "--allow-empty", "-m", "base"]);
	execFileSync("git", ["-C", root, "checkout", "-q", "-b", "t3code/start"]);
	const transcript = join(tempDir(), "transcript.jsonl");
	writeFileSync(transcript, `{"step_index":0,"created_at":"2026-11-06T10:00:00Z"}\n`);
	const event = (hookEventName: string, extra: object = {}) =>
		agyHook(
			JSON.stringify({ conversationId: "c1", transcriptPath: transcript, hookEventName, cwd: root, ...extra }),
			env,
		);
	expect(event("SessionStart")).toBe("");
	expect(readStarted(env, "agy", "c1")).toEqual({
		origin: "acme/proj",
		repositories: ["acme/proj"],
		branch: "t3code/start",
	});
	execFileSync("git", ["-C", root, "checkout", "-q", "-b", "quest/m0/a"]);
	// Signed in nowhere, the stop queues nothing, and says so only where a hook's output is shown.
	expect(event("Stop", { terminationReason: "NO_TOOL_CALL" })).toBe("");
	expect(readStarted(env, "agy", "c1")!.branches!.map((b) => b.name)).toEqual(["quest/m0/a"]);
	// `quest start` notes the claim, whose worktree the conversation's own checkout never switches to.
	expect(noteBranch({ branch: "quest/m0/b" }, unwarned, { ...env, ANTIGRAVITY_CONVERSATION_ID: "c1" }, 1)).toBe(true);
	expect(
		noteBranch({ branch: "quest/m0/c" }, unwarned, {
			...env,
			ANTIGRAVITY_CONVERSATION_ID: "c1",
			CODEX_THREAD_ID: "x1",
		}),
	).toBe(false);
	expect(readStarted(env, "agy", "c1")!.branches!.map((b) => b.name)).toEqual(["quest/m0/a", "quest/m0/b"]);
	// `quest iterate` keeps the PR it took, and a coordinator's is not its own.
	const lone = { ...env, ANTIGRAVITY_CONVERSATION_ID: "c1" };
	const pull = "https://github.com/Acme/Proj/pull/7";
	expect(noteBranch({ branch: "patch-1", pull }, unwarned, lone, 1)).toBe(true);
	const taken = { name: "patch-1", first: 1, last: 1, pull: pull.toLowerCase() };
	expect(readStarted(env, "agy", "c1")!.branches!.at(-1)).toEqual(taken);
	saveRole(env, "agy", "c1", "coordinating");
	expect(noteBranch({ branch: "patch-2", pull }, unwarned, lone)).toBe(false);
	// Outside Quest nothing is kept; an input naming no conversation fails for Antigravity to log, letting it stop.
	expect(event("SessionStart", { cwd: checkout(null), conversationId: "c2" })).toBe("");
	expect(readStarted(env, "agy", "c2")).toBeNull();
	expect(() => event("Stop", { conversationId: undefined })).toThrow("conversationId and transcriptPath");
});

test("quest context prints the rules for a hookless harness, lists its packs, and prints them by name", async () => {
	const root = tempDir();
	expect((await run("--root", root, "context")).stdout).toBe(`${CONTEXT}\n${CHECKED_CONTEXT}`);
	const list = (await run("--root", root, "context", "--list")).stdout;
	expect(list).toContain("pr - Pull request hygiene");
	expect(list).toContain("rust - Rust crate conventions");
	expect((await run("--root", root, "context", "Rust", "perf")).stdout).toBe(contextPacks(["perf", "rust"]));
	expect((await run("--root", root, "context", "pr")).stdout).toStartWith("## PR hygiene\n");
	const missing = await run("--root", root, "context", "nope");
	expect(missing.code).toBe(2);
	expect(missing.stderr).toContain("no context pack named nope");
	expect((await run("--root", root, "context", "--list", "rust")).stderr).toContain("--list takes no names");
});

test.each([
	["Cargo.toml", "rust"],
	["package.json", "ts"],
	["flake.nix", "nix"],
	["pyproject.toml", "python"],
])(
	"quest context adds the language pack for %s at the checkout's root, from any directory in it",
	async (file, pack) => {
		stubEnv("CLAUDE_PID", undefined);
		const deep = checkout(null);
		const root = dirname(dirname(deep));
		writeFileSync(join(root, file), "");
		writeFileSync(join(root, "quest.toml"), '[repo]\ndecisions = "orchestrator"\n');
		const expected = `${CONTEXT}\n${CHECKED_CONTEXT}\n${contextPacks([pack])}\n${repositoryContext(root)}\n`;
		expect(repositoryContext(root)).toContain("orchestrator decisions");
		for (const dir of [root, deep]) expect((await run("--root", dir, "context")).stdout).toBe(expected);
	},
);

// Windows shows no process tree, so no agent there is confirmed.
test.skipIf(process.platform === "win32")(
	"quest context leaves out the checked rules only where the calling agent's hooks check them",
	async () => {
		const config = tempDir();
		stubEnv("CLAUDE_CONFIG_DIR", config);
		stubEnv("CLAUDE_PID", String(process.ppid));
		const deep = checkout(`${REFERENCE_LINE}\n`);
		const context = async (dir: string) => (await run("--root", dir, "context")).stdout;
		expect(await context(deep)).toBe(`${CONTEXT}\n${CHECKED_CONTEXT}`);
		setup(claude(join(config, "settings.json")));
		expect(await context(deep)).toBe(CONTEXT);
		// The hook checks no call in a checkout that does not use Quest.
		expect(await context(checkout(null))).toBe(`${CONTEXT}\n${CHECKED_CONTEXT}`);
	},
);

test("a session's start tells the person once that quest is stale, from the last lookup alone", async () => {
	const dir = tempDir();
	const env = { HOME: dir, XDG_STATE_HOME: join(dir, "state") };
	const cwd = initRepository();
	writeFileSync(join(cwd, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	const asked: string[] = [];
	/** GitHub, whose latest release is `tag` and has `ahead` commits the asking build lacks. */
	const github = (tag: string, ahead = 0) =>
		(async (url: string) => {
			asked.push(url);
			if (url.includes("/compare/")) return Response.json({ ahead_by: ahead });
			const location = `https://github.com/kixel-ai/quest/releases/tag/${tag}`;
			return new Response(null, { status: 302, headers: { location } });
		}) as unknown as typeof fetch;

	const install = spyOn(upgrades, "installation");
	const binary = { current: "0.9.1", compiled: true };
	install.mockReturnValue({ ...binary, path: "/usr/local/bin/quest" });
	expect(await staleRelease(env, github("v0.10.0"), "0.9.1")).toContain(
		"quest 0.9.1 is older than the latest release, v0.10.0",
	);
	expect(cachedStale(env, "0.9.1")).toContain("quest upgrade");
	// The same build can run from a different install after the last lookup.
	for (const [path, command] of [
		["/nix/store/hash-quest/bin/quest", "nix profile upgrade quest"],
		["C:\\Users\\me\\mise\\installs\\quest\\1\\quest.exe", "mise upgrade github:kixel-ai/quest"],
	] as const) {
		install.mockReturnValue({ ...binary, path });
		const notice = cachedStale(env, "0.9.1");
		expect(notice).toContain(command);
		expect(notice).not.toContain("quest upgrade");
		expect(await staleRelease(env, github("v0.10.0"), "0.9.1")).toBe(notice);
	}
	// An upgrade makes the last answer another build's.
	expect(cachedStale(env, "0.10.0")).toBeNull();
	expect(await staleRelease(env, github("v0.10.0"), "0.10.0")).toBeNull();
	expect(await staleRelease(env, github("v0.10.0"), "0.11.0")).toBeNull();

	// A flake build is a commit, compared once a release.
	asked.length = 0;
	expect(await staleRelease(env, github("v0.10.0", 3), "8125f85")).toContain("8125f85 is older");
	expect(await staleRelease(env, github("v0.10.0", 3), "8125f85")).toContain("8125f85 is older");
	expect(asked.filter((url) => url.includes("/compare/8125f85...v0.10.0"))).toHaveLength(1);
	expect(await staleRelease(env, github("v0.11.0", 0), "8125f85")).toBeNull();

	// A checkout has no release to compare, and a failed lookup says nothing.
	asked.length = 0;
	expect(await staleRelease(env, github("v0.10.0"), "dev")).toBeNull();
	expect(asked).toEqual([]);
	const down = (async () => {
		throw new TypeError("offline");
	}) as unknown as typeof fetch;
	expect(await staleRelease(env, down, "0.9.1")).toBeNull();

	const start = (source: string) =>
		JSON.parse(hook({ hook_event_name: "SessionStart", cwd, session_id: "s", source }, { env })) as {
			systemMessage?: string;
		};
	expect(start("startup").systemMessage).toBeUndefined();
	spyOn(release, "cachedStale").mockReturnValue("quest is old");
	expect(start("startup").systemMessage).toBe("quest is old");
	expect(start("compact").systemMessage).toBeUndefined();
	expect(start("resume").systemMessage).toBeUndefined();
});

describe.each(["request_user_input", "request_user_input_async"])("a Codex %s call", (tool) => {
	const recommended = { questions: [{ title: "Pick", options: ["A (Recommended)", "B"] }] };
	const unmarked = { questions: [{ title: "Pick", options: ["A", "B"] }] };
	const ROUTE = "quest records route --size S --harness codex --model gpt-6.3-astra --effort high";

	/** A Codex session in `cwd` with fresh state: what the hook answers each call, or null when it stays silent. */
	function session(cwd: string) {
		const env = { XDG_STATE_HOME: tempDir() };
		const call = (tool_name: string, tool_input: object, agent_id?: string) => {
			// As Codex 0.177.4 sends it: a child's calls name its parent's session.
			const base = { hook_event_name: "PreToolUse", cwd, session_id: "parent", turn_id: "t1" };
			const out = hook({ ...base, tool_name, tool_input, ...(agent_id && { agent_id }) }, { env, codex: true });
			return out === "" ? null : JSON.parse(out).hookSpecificOutput;
		};
		return {
			env,
			ask: (agent?: string, input: object = recommended) => call(tool, input, agent),
			route: (command: string, agent?: string) =>
				expect(call("Bash", { command }, agent).permissionDecision).toBe("allow"),
		};
	}
	const inside = () => session(checkout(`${REFERENCE_LINE}\n`));
	const denied = (output: { permissionDecision: string; permissionDecisionReason: string }) => {
		expect(output.permissionDecision).toBe("deny");
		expect(output.permissionDecisionReason).toContain("Hand the question back to your caller");
		expect(output.permissionDecisionReason).toContain("quest pr hold <pr> --checkpoint");
		expect(output.permissionDecisionReason).toContain("list numbered choices");
	};

	test("is denied once the session saved its routing", () => {
		const { ask, route } = inside();
		expect(ask()).toBeNull();
		route(ROUTE);
		denied(ask());
	});

	test("is denied to a native child that saved none", () => {
		denied(inside().ask("child"));
	});

	test("is allowed to a person's session after its child saved its routing", () => {
		const { env, ask, route } = inside();
		route(`${ROUTE} --role implementing`, "child");
		expect(readRouting(env, "codex", "child")).toMatchObject({ size: "S" });
		expect(readRole(env, "codex", "child")).toBe("implementing");
		expect(readRouting(env, "codex", "parent")).toBeNull();
		expect(readRole(env, "codex", "parent")).toBeNull();
		expect(ask()).toBeNull();
		denied(ask("child"));
	});

	test("is allowed to a session with only a role, which must still recommend an option", () => {
		const { env, ask, route } = inside();
		route("quest records route --role coordinating");
		expect(readRole(env, "codex", "parent")).toBe("coordinating");
		expect(ask()).toBeNull();
		expect(ask(undefined, unmarked).permissionDecisionReason).toContain("(Recommended)");
	});

	test("is allowed outside a checkout that uses Quest, with either signal", () => {
		const { env, ask } = session(checkout(null));
		saveRouting(env, "codex", "parent", {
			size: "S",
			picked: { harness: "codex", model: "gpt-6.3-astra", effort: "high" },
			arm: null,
			cohort: null,
			passed: [],
		});
		expect(ask()).toBeNull();
		expect(ask("child")).toBeNull();
	});
});
