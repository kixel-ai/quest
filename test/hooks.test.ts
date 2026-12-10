// `quest setup`'s user-level Claude Code settings, and `quest hook`, which handles its hooks.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect, test } from "bun:test";

import { REFERENCE_LINE } from "../packages/core/src/core";
import {
	AGY_HOOKS,
	AGY_HOOK_COMMAND,
	AGY_HOOK_NAME,
	BASH_MAX_TIMEOUT_MS,
	CLAUDE_ENV,
	CLAUDE_HOOKS,
	CODEX_HOOKS,
	CODEX_HOOK_COMMAND,
	CONTEXT_LIMIT,
	HOOK_COMMAND,
	type Target,
	WORKTREE_COMMAND,
	WORKTREE_HOOKS,
	agyHook,
	hook,
	settingsPath,
	setup,
	startContext,
	targets,
} from "../packages/cli/src/hooks";
import { CHECKED_CONTEXT, RULES, USER_ASKED } from "../packages/cli/src/rules";
import { init } from "../packages/cli/src/setup";
import { CONTEXT } from "../packages/cli/src/skills";
import { contextPacks, discoverRules, parseRule } from "../packages/cli/src/context";
import { readCalls } from "../packages/cli/src/calls";
import { readRouting } from "../packages/cli/src/routing";
import { logDirectory } from "../packages/cli/src/waits";
import { initRepository, run, tempDir } from "./fixture";
import { git } from "../packages/cli/src/git";
import { noteClaim, readStarted, saveStarted } from "../packages/cli/src/routing";

const EM_DASH = String.fromCharCode(0x2014);
const ours = { type: "command", command: HOOK_COMMAND };
const codexOurs = { type: "command", command: CODEX_HOOK_COMMAND };
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const claude = (path: string): Target => ({ kind: "claude", name: "Claude Code", path, hooks: CLAUDE_HOOKS });

test("settings live in CLAUDE_CONFIG_DIR when set, else ~/.claude", () => {
	expect(settingsPath({ CLAUDE_CONFIG_DIR: "/profiles/work" })).toBe(join("/profiles/work", "settings.json"));
	expect(settingsPath({ HOME: "/home/user", USERPROFILE: "/home/user" })).toBe(
		join("/home/user", ".claude", "settings.json"),
	);
});

test("setup creates the settings file with the timeout and every hook, then changes nothing", () => {
	const path = join(tempDir(), "profile", "settings.json");
	expect(setup(claude(path))).toEqual([
		`${path}: installed Quest's hooks`,
		`${path}: env.BASH_MAX_TIMEOUT_MS=${BASH_MAX_TIMEOUT_MS}`,
		`${path}: env.BASH_DEFAULT_TIMEOUT_MS=${BASH_MAX_TIMEOUT_MS}`,
	]);
	const settings = read(path);
	expect(settings.env).toEqual(CLAUDE_ENV);
	for (const { event, matcher, settings: extra } of CLAUDE_HOOKS)
		expect(settings.hooks[event]).toEqual([{ ...(matcher ? { matcher } : {}), hooks: [{ ...ours, ...extra }] }]);
	expect(settings.hooks.SessionEnd).toEqual([{ hooks: [{ ...ours, timeout: 60 }] }]);
	const written = readFileSync(path, "utf8");
	expect(written.endsWith("}\n")).toBe(true);
	expect(setup(claude(path))).toEqual([]);
	expect(readFileSync(path, "utf8")).toBe(written);
});

test("setup replaces a different timeout, and removal leaves the user's own", () => {
	const path = join(tempDir(), "settings.json");
	writeFileSync(path, JSON.stringify({ env: { FOO: "1", BASH_MAX_TIMEOUT_MS: "600000" } }));
	expect(setup(claude(path))).toContain(`${path}: env.BASH_MAX_TIMEOUT_MS=${BASH_MAX_TIMEOUT_MS} (was "600000")`);
	expect(read(path).env).toEqual({ FOO: "1", ...CLAUDE_ENV });
	expect(setup(claude(path), { remove: true })).toEqual([
		`${path}: removed Quest's hooks`,
		`${path}: removed env.BASH_MAX_TIMEOUT_MS`,
		`${path}: removed env.BASH_DEFAULT_TIMEOUT_MS`,
	]);
	expect(read(path)).toEqual({ env: { FOO: "1" } });

	writeFileSync(path, JSON.stringify({ env: { BASH_MAX_TIMEOUT_MS: "600000", BASH_DEFAULT_TIMEOUT_MS: "1000" } }));
	expect(setup(claude(path), { remove: true })).toEqual([]);
	expect(read(path)).toEqual({ env: { BASH_MAX_TIMEOUT_MS: "600000", BASH_DEFAULT_TIMEOUT_MS: "1000" } });
});

test("setup keeps other settings and hooks in place", () => {
	const path = join(tempDir(), "settings.json");
	const theirs = { hooks: [{ type: "command", command: "dev-shell-hook claude", timeout: 600 }] };
	writeFileSync(path, JSON.stringify({ theme: "dark", hooks: { SessionStart: [theirs] }, env: { A: "1" } }));
	setup(claude(path));
	const settings = read(path);
	expect(Object.keys(settings)).toEqual(["theme", "hooks", "env"]);
	expect(settings.hooks.SessionStart[0]).toEqual(theirs);
	expect(settings.hooks.SessionStart).toHaveLength(2);
	expect(setup(claude(path), { remove: true })).toHaveLength(3);
	expect(read(path)).toEqual({ theme: "dark", hooks: { SessionStart: [theirs] }, env: { A: "1" } });
});

test("setup replaces an earlier version's entries, including one sharing a group", () => {
	const path = join(tempDir(), "settings.json");
	const theirs = { type: "command", command: "other" };
	writeFileSync(
		path,
		JSON.stringify({
			hooks: {
				SessionStart: [{ matcher: "startup", hooks: [ours] }],
				PreToolUse: [{ matcher: "Bash", hooks: [theirs, ours] }],
			},
		}),
	);
	expect(setup(claude(path))).toContain(`${path}: installed Quest's hooks`);
	const settings = read(path);
	expect(settings.hooks.PreToolUse).toEqual([
		{ matcher: "Bash", hooks: [theirs] },
		{ matcher: CLAUDE_HOOKS[2]!.matcher, hooks: [ours] },
	]);
	expect(settings.hooks.SessionStart).toEqual([{ matcher: CLAUDE_HOOKS[0]!.matcher, hooks: [ours] }]);
	expect(setup({ ...claude(path), hooks: [{ event: "Stop" }] })).toEqual([`${path}: installed Quest's hooks`]);
	expect(Object.keys(read(path).hooks)).toEqual(["PreToolUse", "Stop"]);
});

test("Codex's hooks file gets its hooks and their settings, but no timeout", () => {
	const path = join(tempDir(), "hooks.json");
	const codex: Target = { kind: "codex", name: "Codex", path, hooks: CODEX_HOOKS };
	expect(setup(codex)).toEqual([`${path}: installed Quest's hooks`]);
	const settings = read(path);
	expect(settings.env).toBeUndefined();
	expect(settings.hooks.SessionStart).toEqual([
		{ matcher: CODEX_HOOKS[0]!.matcher, hooks: [{ ...codexOurs, additionalContextLimit: CONTEXT_LIMIT }] },
	]);
	for (const event of ["Stop", "SubagentStop", "SessionEnd"])
		expect(settings.hooks[event]).toEqual([{ hooks: [codexOurs] }]);
	expect(setup(codex)).toEqual([]);
	// A changed handler setting is an earlier version's entry, replaced.
	expect(setup({ ...codex, hooks: [{ event: "SessionStart", settings: { additionalContextLimit: 1 } }] })).toEqual([
		`${path}: installed Quest's hooks`,
	]);
	expect(setup(codex, { remove: true })).toEqual([`${path}: removed Quest's hooks`]);
	expect(read(path)).toEqual({});
});

test("setup configures Codex only where its home exists", () => {
	const home = tempDir();
	const env = {
		HOME: home,
		USERPROFILE: home,
		CLAUDE_CONFIG_DIR: join(home, "claude"),
		CODEX_HOME: join(home, "codex"),
	};
	expect(targets(env).map((target) => target.name)).toEqual(["Claude Code"]);
	mkdirSync(env.CODEX_HOME);
	expect(targets(env).map((target) => target.path)).toEqual([
		join(home, "claude", "settings.json"),
		join(home, "codex", "hooks.json"),
	]);
});

test("Antigravity's hooks file gets Quest's named hook in place, keeping the others, with no timeout", () => {
	const path = join(tempDir(), "hooks.json");
	const agy: Target = { kind: "agy", name: "Antigravity", path, hooks: AGY_HOOKS };
	const theirs = { "lint-checker": { PostToolUse: [{ matcher: "run_command", hooks: [{ command: "./lint.sh" }] }] } };
	const handler = { type: "command", command: AGY_HOOK_COMMAND };
	const installed = {
		SessionStart: [handler],
		PreToolUse: [{ matcher: "run_command|write_file|edit_file|ask_question", hooks: [handler] }],
		Stop: [handler],
	};
	writeFileSync(path, JSON.stringify(theirs));
	expect(setup(agy, { worktrees: true })).toEqual([`${path}: installed Quest's hooks`]);
	expect(read(path)).toEqual({ ...theirs, [AGY_HOOK_NAME]: installed });
	expect(setup(agy)).toEqual([]);
	// An earlier version's entry is replaced where it stands, and a flat event lists its handlers directly.
	writeFileSync(path, JSON.stringify({ [AGY_HOOK_NAME]: { Stop: [] }, ...theirs }));
	expect(setup(agy)).toEqual([`${path}: installed Quest's hooks`]);
	expect(Object.keys(read(path))).toEqual([AGY_HOOK_NAME, "lint-checker"]);
	expect(read(path)[AGY_HOOK_NAME]).toEqual(installed);
	expect(setup(agy, { remove: true })).toEqual([`${path}: removed Quest's hooks`]);
	expect(read(path)).toEqual(theirs);
	expect(setup(agy, { remove: true })).toEqual([]);

	writeFileSync(path, JSON.stringify({ [AGY_HOOK_NAME]: [] }));
	expect(() => setup(agy)).toThrow(`${path}: ${AGY_HOOK_NAME} is not an object`);
	expect(read(path)).toEqual({ [AGY_HOOK_NAME]: [] });
	// A hook of the user's own under Quest's name is neither replaced nor removed.
	const own = { [AGY_HOOK_NAME]: { PreToolUse: [{ matcher: "*", hooks: [{ command: "./mine.sh" }] }] } };
	writeFileSync(path, JSON.stringify(own));
	for (const remove of [false, true]) expect(() => setup(agy, { remove })).toThrow("rename it");
	expect(read(path)).toEqual(own);
});

test("setup configures Antigravity only where its config directory exists", () => {
	const home = tempDir();
	const env = {
		HOME: home,
		USERPROFILE: home,
		CLAUDE_CONFIG_DIR: join(home, "claude"),
		CODEX_HOME: join(home, "codex"),
	};
	expect(targets(env).map((target) => target.kind)).toEqual(["claude"]);
	mkdirSync(join(home, ".gemini", "config"), { recursive: true });
	expect(targets(env).map((target) => [target.kind, target.path])).toEqual([
		["claude", join(home, "claude", "settings.json")],
		["agy", join(home, ".gemini", "config", "hooks.json")],
	]);
	// With no home named, setup stops rather than writing the account's own, where os.homedir() would look.
	const { HOME: _home, USERPROFILE: _profile, ...homeless } = env;
	expect(() => targets(homeless)).toThrow(`${process.platform === "win32" ? "USERPROFILE" : "HOME"} is unset`);
});

test("removing Quest's only settings drops the hooks and env keys", () => {
	const path = join(tempDir(), "settings.json");
	writeFileSync(path, JSON.stringify({ theme: "dark" }));
	setup(claude(path));
	setup(claude(path), { remove: true });
	expect(read(path)).toEqual({ theme: "dark" });
	expect(setup(claude(path), { remove: true })).toEqual([]);
});

test("setup installs the worktree hooks on request, keeps them on rerun, and replaces pasted ones", () => {
	const path = join(tempDir(), "settings.json");
	const pasted = { type: "command", command: `command -v quest >/dev/null || exit 1; ${WORKTREE_COMMAND}` };
	const worktree = { type: "command", command: WORKTREE_COMMAND };
	writeFileSync(
		path,
		JSON.stringify({
			hooks: { WorktreeCreate: [{ hooks: [pasted] }], SessionEnd: [{ hooks: [{ ...pasted, timeout: 60 }] }] },
		}),
	);
	setup(claude(path));
	const settings = read(path);
	expect(settings.hooks.WorktreeCreate).toEqual([{ hooks: [worktree] }]);
	expect(settings.hooks.SessionEnd).toEqual([
		{ hooks: [{ ...ours, timeout: 60 }] },
		{ hooks: [{ ...worktree, timeout: 60 }] },
	]);
	expect(settings.hooks.SessionStart).toEqual([
		{ matcher: CLAUDE_HOOKS[0]!.matcher, hooks: [ours] },
		{ hooks: [worktree] },
	]);
	expect(Object.keys(settings.hooks).sort()).toEqual(
		[...new Set([...CLAUDE_HOOKS, ...WORKTREE_HOOKS].map((h) => h.event))].sort(),
	);
	expect(setup(claude(path))).toEqual([]);
	expect(setup(claude(path), { worktrees: true })).toEqual([]);

	expect(setup(claude(path), { worktrees: false })).toEqual([`${path}: installed Quest's hooks`]);
	expect(Object.keys(read(path).hooks)).toEqual(CLAUDE_HOOKS.map((h) => h.event));
	expect(setup(claude(path))).toEqual([]);
	expect(setup(claude(path), { worktrees: true })).toEqual([`${path}: installed Quest's hooks`]);
	setup(claude(path), { remove: true });
	expect(read(path)).toEqual({});

	const codex = join(tempDir(), "hooks.json");
	setup({ kind: "codex", name: "Codex", path: codex, hooks: CODEX_HOOKS }, { worktrees: true });
	expect(Object.keys(read(codex).hooks)).toEqual(CODEX_HOOKS.map((h) => h.event));
});

test.each([
	["invalid JSON", "{ nope"],
	["a JSON array", "[]"],
	["env that is not an object", '{"env": "x"}'],
	["env that is not an object, with valid hooks", '{"env": [], "hooks": {}}'],
	["hooks that are not an object", '{"hooks": []}'],
	["hooks that are malformed, with a valid env", '{"env": {}, "hooks": {"SessionStart": [1]}}'],
	["an event that is not an array", '{"hooks": {"SessionStart": {}}}'],
	["a group without handlers", '{"hooks": {"SessionStart": [{"matcher": "startup"}]}}'],
])("setup refuses settings with %s and leaves them unchanged", (_, content) => {
	const path = join(tempDir(), "settings.json");
	writeFileSync(path, content);
	expect(() => setup(claude(path))).toThrow(path);
	expect(() => setup(claude(path), { remove: true })).toThrow(path);
	expect(readFileSync(path, "utf8")).toBe(content);
});

/** A checkout whose root instructions hold `instructions`, with a nested working directory. */
function checkout(instructions: string | null): string {
	const dir = tempDir();
	mkdirSync(join(dir, ".git"));
	mkdirSync(join(dir, "src", "deep"), { recursive: true });
	if (instructions !== null) {
		writeFileSync(join(dir, "AGENTS.md"), instructions);
		if (instructions.includes(REFERENCE_LINE)) init(dir);
	}
	return join(dir, "src", "deep");
}

test.each(["SessionStart", "SubagentStart"])("%s adds the rules in a repository that uses Quest", (event) => {
	const cwd = checkout(`# Agents\n\n${REFERENCE_LINE}\n`);
	expect(JSON.parse(hook({ hook_event_name: event, cwd, source: "compact" }))).toEqual({
		hookSpecificOutput: { hookEventName: event, additionalContext: CONTEXT },
	});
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
		hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: CONTEXT },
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
		hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: CONTEXT },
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
	expect(noteClaim({ ...env, CODEX_THREAD_ID: "x1" }, "quest/m0/b", 1)).toBe(true);
	expect(noteClaim({ ...env, CODEX_THREAD_ID: "x1", CLAUDE_CODE_SESSION_ID: "c1" }, "quest/m0/c")).toBe(false);
	expect(noteClaim({ ...env, CLAUDE_CODE_SESSION_ID: "c1" }, "quest/m0/c")).toBe(false);
	expect(noteClaim({ ...env, CODEX_THREAD_ID: "unknown" }, "quest/m0/c")).toBe(false);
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

/** Hook dependencies writing to a fresh state directory, sampling a fixed counter, with `cat` and `ls` on PATH. */
function sampled(usage = 5_000) {
	// Stub programs, since a host such as NixOS keeps neither in /bin or /usr/bin; Windows launches by extension.
	const bin = tempDir();
	const stub = process.platform === "win32" ? ".cmd" : "";
	for (const program of ["cat", "ls"]) writeFileSync(join(bin, program + stub), "#!/bin/sh\n", { mode: 0o755 });
	const env = { XDG_STATE_HOME: tempDir(), XDG_CONFIG_HOME: tempDir(), PATH: bin };
	const sample = () => ({ at: "2026-11-15T10:00:00.000Z", cgroup: "/app.slice/agent.scope", usage });
	return { env, sample, lines: () => readCalls(Date.parse("2026-11-15T00:00:00Z"), env) };
}

test.each(["quest", "bun run --silent quest", "quest --root 'path with ; # inside'", "~/.nix-profile/bin/quest"])(
	"Claude's Bash hook supplies the native child's session ID for %s records route",
	(executable) => {
		const cwd = checkout(`${REFERENCE_LINE}\n`);
		const deps = sampled();
		const command = `${executable} records route --size M --harness claude --model claude-opus-5-5 --effort high`;
		const call = {
			hook_event_name: "PreToolUse",
			cwd,
			session_id: "parent",
			tool_use_id: "t1",
			tool_name: "Bash",
			tool_input: { command, description: "Record routing" },
		};
		expect(hook({ ...call, agent_id: "child", tool_input: { command: "quest records sender" } }, deps)).toBe("");
		expect(hook({ ...call, agent_id: "child", tool_input: { command: `cd repo && ${command}` } }, deps)).toBe("");
		expect(hook({ ...call, agent_id: "child", tool_input: { command: `bash -c "${command}"` } }, deps)).toBe("");
		for (const agent of [undefined, "child"]) {
			for (const suffix of ["", ";", " # record routing", "; # record routing", "\n# record routing\n"]) {
				const original = { ...call.tool_input, command: `${command}${suffix}` };
				expect(JSON.parse(hook({ ...call, agent_id: agent, tool_input: original }, deps))).toEqual({
					hookSpecificOutput: {
						hookEventName: "PreToolUse",
						updatedInput: {
							...original,
							command: `${command} --claude-session '${agent ?? "parent"}'${suffix}`,
						},
					},
				});
			}
		}
	},
);

test("Claude's Bash hook names each concurrent child to quest implementer and quest review", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const call = { hook_event_name: "PreToolUse", cwd, session_id: "parent", tool_use_id: "t1", tool_name: "Bash" };
	for (const command of ["quest implementer", "quest review --base origin/main", "quest --root . review"])
		for (const agent of ["a1", "a2"])
			expect(
				JSON.parse(hook({ ...call, agent_id: agent, tool_input: { command } }, deps)).hookSpecificOutput
					.updatedInput.command,
			).toBe(`${command} --claude-session '${agent}'`);
	expect(hook({ ...call, tool_input: { command: "quest status 7" } }, deps)).not.toContain("updatedInput");
	// A review of a checkout run from a directory outside any, as for a contributor's PR, is named too.
	const outside = { ...call, cwd: tempDir(), agent_id: "a1", tool_input: { command: `quest --root ${cwd} review` } };
	expect(JSON.parse(hook(outside, deps)).hookSpecificOutput).toEqual({
		hookEventName: "PreToolUse",
		updatedInput: { command: `quest --root ${cwd} review --claude-session 'a1'` },
	});
	expect(hook({ ...outside, tool_input: { command: "quest status 7" } }, deps)).toBe("");
});

test("Codex's trusted hook saves only a literal route for the calling session", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const env = { ...deps.env, CODEX_THREAD_ID: "parent" };
	const command = "quest records route --size M --harness codex --model gpt-6.2-sol --effort xhigh";
	const call = {
		hook_event_name: "PreToolUse",
		cwd,
		session_id: "child",
		turn_id: "turn",
		tool_use_id: "tool",
		tool_name: "Bash",
	};
	const run = (command: string) => hook({ ...call, tool_input: { command } }, { ...deps, env, codex: true });
	for (const invalid of [
		`${command} && echo extra`,
		`${command} --model $(echo model)`,
		`${command} --claude-session parent`,
		`${command} --harness claude`,
		`${command} --arm B`,
		`${command} --help`,
	])
		expect(JSON.parse(run(invalid)).hookSpecificOutput.permissionDecision).toBe("deny");
	expect(run(`echo ${command}`)).toBe("");
	expect(readRouting(env, "codex", "child")).toBeNull();
	const args = "--arm B --cohort m-writer-effort --passed claude/claude-opus-5-5/high=logged-out";
	expect(JSON.parse(run(`bun run --silent ${command} ${args}`)).hookSpecificOutput).toEqual({
		hookEventName: "PreToolUse",
		permissionDecision: "allow",
		updatedInput: { command: "echo 'Quest recorded session routing.'" },
	});
	expect(readRouting(env, "codex", "child")).toEqual({
		size: "M",
		picked: { harness: "codex", model: "gpt-6.2-sol", effort: "xhigh" },
		arm: "B",
		cohort: "m-writer-effort",
		passed: [{ harness: "claude", model: "claude-opus-5-5", effort: "high", reason: "logged-out" }],
	});
	expect(readRouting(env, "codex", "parent")).toBeNull();
});

test("PreToolUse denies a call that breaks a checked rule, only where the repository uses Quest", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const call = {
		hook_event_name: "PreToolUse",
		cwd,
		session_id: "s1",
		tool_use_id: "t1",
		tool_name: "Bash",
		tool_input: { command: "git push" },
	};
	const output = JSON.parse(hook(call, deps));
	expect(output.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
	expect(output.hookSpecificOutput.permissionDecisionReason).toContain("refspec");
	// A denied call never runs, so nothing samples it.
	expect(deps.lines()).toEqual([]);
	expect(hook({ ...call, tool_input: { command: "git push origin refs/heads/a:refs/heads/a" } }, deps)).toBe("");
	expect(hook({ ...call, cwd: checkout(null) }, deps)).toBe("");
	expect(deps.lines().map((l) => l.kind)).toEqual(["start"]);
	expect(() => hook({ hook_event_name: "PreToolUse", cwd }, deps)).toThrow("tool_name");
});

test("PreToolUse denies a question dialog that recommends no option, in Claude Code and Codex", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const ask = (tool_name: string, labels: string[], extra = {}) =>
		hook(
			{
				hook_event_name: "PreToolUse",
				cwd,
				session_id: "s1",
				tool_use_id: "t1",
				tool_name,
				tool_input: {
					questions: [{ question: "Which?", header: "Pick", options: labels.map((label) => ({ label })) }],
				},
				...extra,
			},
			deps,
		);
	const codex = { turn_id: "turn-1" };
	for (const [tool, extra] of [
		["AskUserQuestion", {}],
		["request_user_input", codex],
		["request_user_input_async", codex],
	] as const) {
		const output = JSON.parse(ask(tool, ["Keep it", "Drop it"], extra));
		expect(output.hookSpecificOutput).toEqual({
			hookEventName: "PreToolUse",
			permissionDecision: "deny",
			permissionDecisionReason: RULES.recommend,
		});
		expect(ask(tool, ["Keep it (Recommended)", "Drop it"], extra)).toBe("");
	}
	// A dialog is no shell call, so nothing samples it.
	expect(deps.lines()).toEqual([]);
});

/** An Antigravity PreToolUse input, shaped as agy 1.5.25 sends it. */
function agyInput(cwd: string, name: string, args: Record<string, unknown>): string {
	return JSON.stringify({
		conversationId: "c1",
		rootConversationId: "c1",
		cwd,
		workspacePaths: [cwd],
		hookEventName: "PreToolUse",
		lastUserInput: "Do the task.",
		modelName: "gemini-4-neon-low",
		stepIdx: 2,
		toolCall: { id: "call_1", name, args },
		transcriptPath: "/home/u/.gemini/antigravity-cli/brain/c1/.system_generated/logs/transcript_full.jsonl",
		artifactDirectoryPath: "/home/u/.gemini/antigravity-cli/brain/c1",
	});
}

const agyDenial = (output: string) => {
	const parsed = JSON.parse(output);
	expect(Object.keys(parsed)).toEqual(["decision", "reason"]);
	expect(parsed.decision).toBe("deny");
	return parsed.reason as string;
};

test("Antigravity's PreToolUse denies exactly what Claude Code's does, naming the same rules", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const commands = [
		"ls -la",
		"git status",
		"git push origin refs/heads/a:refs/heads/a",
		"pkill node",
		"killall bun",
		"git push --force origin refs/heads/a:refs/heads/a",
		"git rebase main",
		`${USER_ASKED} git rebase main`,
		"git push origin a",
		"stress-ng --cpu 8",
		"echo x > /tmp/notes.txt",
		`git commit -m "a ${EM_DASH} b"`,
		"quest agent start . &",
		"cargo test",
	];
	let denied = 0;
	for (const command of commands) {
		const claude = hook(
			{
				hook_event_name: "PreToolUse",
				cwd,
				session_id: "s1",
				tool_use_id: "t1",
				tool_name: "Bash",
				tool_input: { command },
			},
			deps,
		);
		const reasons = claude === "" ? "" : (JSON.parse(claude).hookSpecificOutput.permissionDecisionReason as string);
		const agy = agyHook(agyInput(cwd, "run_command", { CommandLine: command, WaitMsBeforeAsync: 5000 }));
		expect([command, agy === "" ? "" : agyDenial(agy)]).toEqual([command, reasons]);
		if (agy !== "") denied++;
	}
	// The list exercises both outcomes.
	expect(denied).toBeGreaterThan(4);
	expect(denied).toBeLessThan(commands.length);
});

test("Antigravity's PreToolUse checks its file writes, edits, and question dialogs", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const call = (name: string, args: Record<string, unknown>) => agyHook(agyInput(cwd, name, args));
	const file = join(cwd, "notes.md");
	writeFileSync(file, `kept ${EM_DASH} here\n`);

	expect(call("write_file", { Path: file, Content: "plain\n", Overwrite: true })).toBe("");
	expect(call("write_file", { Path: file, Content: `kept ${EM_DASH} here\nmore\n`, Overwrite: true })).toBe("");
	expect(agyDenial(call("write_file", { Path: file, Content: `a ${EM_DASH} b\n`, Append: true }))).toBe(RULES.emDash);
	expect(agyDenial(call("write_file", { Path: "/tmp/scratch.txt", Content: "x" }))).toBe(RULES.tmp);
	expect(call("edit_file", { Path: file, Target: `kept ${EM_DASH}`, Replacement: `still ${EM_DASH}` })).toBe("");
	expect(agyDenial(call("edit_file", { Path: file, Target: "here", Replacement: `${EM_DASH} there` }))).toBe(
		RULES.emDash,
	);
	expect(
		agyDenial(
			call("edit_file", {
				Path: file,
				Edits: [
					{ Target: "kept", Replacement: "held" },
					{ Target: "here", Replacement: `there ${EM_DASH}` },
				],
			}),
		),
	).toBe(RULES.emDash);
	expect(agyDenial(call("edit_file", { Path: "/tmp/x.md", Target: "a", Replacement: "b" }))).toBe(RULES.tmp);

	const ask = (options: string[]) => call("ask_question", { questions: [{ question: "Which?", options }] });
	expect(agyDenial(ask(["Keep it", "Drop it"]))).toBe(RULES.recommend);
	expect(ask(["Keep it (Recommended)", "Drop it"])).toBe("");
	// Antigravity's own tool description puts the mark first.
	expect(ask(["(Recommended) Keep it", "Drop it"])).toBe("");
	// Reading is never checked.
	expect(call("read_file", { Path: "/tmp/x" })).toBe("");
});

test("Antigravity's PreToolUse lets everything through outside Quest, and denies when it cannot check", () => {
	const outside = checkout(null);
	expect(agyHook(agyInput(outside, "run_command", { CommandLine: "pkill node" }))).toBe("");
	// A payload Quest cannot read passes outside Quest too.
	expect(agyHook(JSON.stringify({ hookEventName: "PreToolUse", cwd: outside, tool_call: {} }))).toBe("");
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const failed = (text: string, why: string) => {
		const reason = agyDenial(agyHook(text));
		expect(reason).toStartWith("quest hook --agy failed, so it denies this call: ");
		expect(reason).toContain(why);
	};
	failed("{ nope", "JSON");
	failed(
		JSON.stringify({ hookEventName: "PostToolUse", cwd }),
		"handles only SessionStart, PreToolUse, and Stop, not PostToolUse",
	);
	failed(JSON.stringify({ hookEventName: "PreToolUse", cwd }), "toolCall.name");
	// Antigravity before 1.5.4 names no cwd, so no repository can be told apart.
	failed(JSON.stringify({ toolCall: { name: "run_command", args: {} } }), "upgrade Antigravity to 1.5.4 or later");
	// A renamed argument would let the call through unchecked.
	failed(agyInput(cwd, "run_command", { Command: "pkill node" }), "run_command has no CommandLine argument");
	failed(
		agyInput(cwd, "edit_file", { Path: "a", TargetContent: "x" }),
		"edit_file has no Edits|Replacement argument",
	);
	failed(
		JSON.stringify({ hookEventName: "PreToolUse", cwd, toolCall: { name: "run_command", args: [] } }),
		"toolCall.args",
	);
});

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
	expect(noteClaim({ ...env, ANTIGRAVITY_CONVERSATION_ID: "c1" }, "quest/m0/b", 1)).toBe(true);
	expect(noteClaim({ ...env, ANTIGRAVITY_CONVERSATION_ID: "c1", CODEX_THREAD_ID: "x1" }, "quest/m0/c")).toBe(false);
	expect(readStarted(env, "agy", "c1")!.branches!.map((b) => b.name)).toEqual(["quest/m0/a", "quest/m0/b"]);
	// Outside Quest nothing is kept; an input naming no conversation fails for Antigravity to log, letting it stop.
	expect(event("SessionStart", { cwd: checkout(null), conversationId: "c2" })).toBe("");
	expect(readStarted(env, "agy", "c2")).toBeNull();
	expect(() => event("Stop", { conversationId: undefined })).toThrow("conversationId and transcriptPath");
});

test("quest hook --agy prints nothing to let a call through, since Antigravity denies on an empty object", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const hookRun = (command: string, ...flags: string[]) =>
		spawnSync(process.execPath, ["--no-env-file", "packages/cli/src/bin.ts", "hook", "--agy", ...flags], {
			input: agyInput(cwd, "run_command", { CommandLine: command }),
			encoding: "utf8",
		});
	const allowed = hookRun("ls");
	expect([allowed.status, allowed.stdout, allowed.stderr]).toEqual([0, "", ""]);
	const denied = hookRun("pkill node");
	expect(denied.status).toBe(0);
	expect(JSON.parse(denied.stdout)).toEqual({ decision: "deny", reason: RULES.pkill });
	expect(hookRun("ls", "--codex").status).not.toBe(0);
});

test("the tool hooks sample each shell call's start and return, naming its session, agent, and background task", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const claude = { cwd, session_id: "s1", agent_id: "a1", tool_use_id: "t1", tool_name: "Bash" };
	const command = `cat > x <<'EOF'\n${"y".repeat(300)}\nEOF`;
	expect(hook({ ...claude, hook_event_name: "PreToolUse", tool_input: { command } }, deps)).toBe("");
	expect(
		hook(
			{
				...claude,
				hook_event_name: "PostToolUseFailure",
				tool_input: { command },
				tool_response: { backgroundTaskId: "b7" },
			},
			deps,
		),
	).toBe("");
	const codex = { cwd, session_id: "c1", turn_id: "u1", tool_use_id: "t2", tool_name: "Bash" };
	hook({ ...codex, hook_event_name: "PreToolUse", tool_input: { command: "ls -la hunter2" } }, deps);
	hook(
		{ ...codex, hook_event_name: "PostToolUse", tool_input: { command: "ls -la hunter2" }, tool_response: "ok" },
		deps,
	);
	// Edits are no shell calls.
	hook({ ...claude, hook_event_name: "PostToolUse", tool_name: "Write", tool_input: {} }, deps);
	const sample = { at: "2026-11-15T10:00:00.000Z", cgroup: "/app.slice/agent.scope", usage: 5_000 };
	expect(deps.lines()).toEqual([
		{
			kind: "start",
			harness: "claude",
			session: "s1",
			agent: "a1",
			call: "t1",
			command: "cat",
			...sample,
		},
		{ kind: "end", harness: "claude", session: "s1", agent: "a1", call: "t1", task: "b7", ...sample },
		{ kind: "start", harness: "codex", session: "c1", agent: null, call: "t2", command: "ls", ...sample },
		{ kind: "end", harness: "codex", session: "c1", agent: null, call: "t2", task: null, ...sample },
	]);
	expect(() =>
		hook({ ...claude, tool_use_id: undefined, hook_event_name: "PostToolUse", tool_input: {} }, deps),
	).toThrow("tool_use_id");
});

test("Codex shell exits come only from structured foreground responses", () => {
	const input = {
		cwd: checkout(`${REFERENCE_LINE}\n`),
		session_id: "session",
		turn_id: "turn",
		tool_name: "Bash",
		hook_event_name: "PostToolUse",
	};
	const deps = { ...sampled(), codex: true };
	const exits: unknown[] = [];
	for (const [call, response] of [
		["plain", '{"exitCode":17}'],
		["background", { backgroundTaskId: "task", exitCode: 17 }],
		["structured", { exit_code: 17 }],
	] as const) {
		hook({ ...input, tool_use_id: call, tool_response: response }, deps, (exit) => exits.push(exit));
	}
	expect(exits).toEqual([{ harness: "codex", session: "session", call: "structured", exit: 17 }]);
});

/** A background task as Claude Code lists it in a Stop hook's input. */
const shell = (id: string, command: string) => ({ id, type: "shell", status: "running", description: id, command });

test.each([
	["Stop", "transcript_path"],
	["SubagentStop", "agent_transcript_path"],
])("%s refuses while a gate, agent turn, or wait the agent started runs in the background", (event, key) => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const transcript = join(tempDir(), "agent.jsonl");
	writeFileSync(
		transcript,
		["b1", "b4", "b5", "b7", "b8", "b9", "c1", "c2", "c3", "c4", "c5", "c6"]
			.map((id) => `{"content":"Command running in background with ID: ${id}. Output is being written to: x"}\n`)
			.join(""),
	);
	const gate = shell("b1", "cd repo && quest gate just test > .tmp/test.log 2>&1");
	const agent = shell("b4", "quest agent start .worktrees/a --prompt 'go' > .tmp/a.log");
	const wait = shell("b5", "bun run --silent quest wait 806 --since 2026-11-21T00:00:00Z");
	// The global --root, in each spelling, still names the command.
	const rooted = shell("b9", "quest --root .worktrees/a --root='a b' --root a\\ b wait 807");
	const nested = shell("c2", "cd x && bash -c '/nix/store/q/bin/quest gate quest wait 808'");
	const loop = shell("c3", 'for target in check test; do quest gate just "$target"; done');
	const login = shell("c4", "/bin/bash -lc 'quest agent resume .worktrees/a'");
	const collect = shell("c5", "quest agent wait .worktrees/a");
	const pinned = shell("c6", "taskset -c 0 quest gate just test");
	const stop = {
		hook_event_name: event,
		cwd,
		session_id: "s1",
		transcript_path: transcript,
		[key]: transcript,
		stop_hook_active: true,
		background_tasks: [
			gate,
			// Another agent's gate and agent turn.
			shell("b2", 'quest --root "a b" gate just check'),
			shell("b6", "quest agent resume .worktrees/b --prompt 'more'"),
			// This agent's commands that it need not block on.
			shell("b3", "npm run dev"),
			agent,
			wait,
			shell("b7", "quest agent stop .worktrees/a"),
			shell("b8", "quest waiting"),
			rooted,
			// A quoted argument runs nothing.
			shell("c1", "tail -F .tmp/a.log | grep 'quest wait 806'"),
			nested,
			loop,
			login,
			collect,
			pinned,
			{ id: "a1", type: "subagent", status: "running", description: "review" },
		],
	};
	// A user's own state, so a sender's failure on this host is never said here; this checkout has no origin.
	// No CLAUDE_CODE_ENTRYPOINT, as an Agent SDK session, so agent turns and waits hold its Stop too.
	const deps = sampled();
	const output = JSON.parse(hook(stop, deps));
	expect(output.decision).toBe("block");
	// Every turn end records the shell tasks still running, so a background call's end is known.
	expect(deps.lines()[0]).toMatchObject({
		kind: "stop",
		harness: "claude",
		session: "s1",
		running: ["b1", "b2", "b6", "b3", "b4", "b5", "b7", "b8", "b9", "c1", "c2", "c3", "c4", "c5", "c6"],
	});
	expect(output.reason.split("\n").filter((line: string) => line.startsWith("- "))).toEqual([
		`- ${gate.command}`,
		`- ${agent.command}`,
		`- ${wait.command}`,
		`- ${rooted.command}`,
		`- ${nested.command}`,
		`- ${loop.command}`,
		`- ${login.command}`,
		`- ${collect.command}`,
		`- ${pinned.command}`,
	]);
	// Without a transcript, every running gate counts as the agent's, but no agent turn or wait does.
	const unowned = JSON.parse(hook({ ...stop, [key]: "" }, deps)).reason;
	expect(unowned).toContain("just check");
	expect(unowned).toContain(nested.command);
	expect(unowned).toContain(loop.command);
	expect(unowned).toContain(pinned.command);
	for (const task of [agent, wait, rooted, login, collect]) expect(unowned).not.toContain(task.command);
	const gates = new Set(["b1", "b2", "c2", "c3", "c6"]);
	const ungated = { ...stop, background_tasks: stop.background_tasks.filter((task) => !gates.has(task.id)) };
	expect(hook({ ...ungated, [key]: "" }, deps)).toBe("");
	// A running agent turn or wait alone still holds the agent that started it.
	expect(JSON.parse(hook(ungated, deps)).reason).toContain(wait.command);
	// It lets the turn end once they end, and outside a repository that uses Quest.
	const owned = new Set(["b1", "b4", "b5", "b9", "c2", "c3", "c4", "c5", "c6"]);
	expect(hook({ ...stop, background_tasks: stop.background_tasks.filter((task) => !owned.has(task.id)) }, deps)).toBe(
		"",
	);
	expect(hook({ ...stop, cwd: checkout(null) }, deps)).toBe("");
	expect(() => hook({ hook_event_name: event, cwd }, deps)).toThrow("background_tasks");
	// Print mode (`quest agent`'s workers) holds like any unattended session.
	const entry = (CLAUDE_CODE_ENTRYPOINT: string) => ({ ...deps, env: { ...deps.env, CLAUDE_CODE_ENTRYPOINT } });
	expect(JSON.parse(hook(ungated, entry("sdk-cli"))).reason).toContain(wait.command);
	for (const attended of ["cli", "t3-code"].map(entry)) {
		if (event === "SubagentStop") {
			expect(JSON.parse(hook(ungated, attended)).reason).toContain(wait.command);
			continue;
		}
		// An attended session's Stop ends on agent turns and waits, since the harness wakes it when each ends.
		const ends = JSON.parse(hook(stop, attended)).reason;
		expect(ends).toContain(gate.command);
		for (const task of [agent, wait, rooted, login, collect]) expect(ends).not.toContain(task.command);
		expect(hook(ungated, attended)).toBe("");
	}
});

test("PreToolUse lazily injects matching topic packs once per session and resets on compact", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const edit = (file_path: string, extra = {}) =>
		hook(
			{
				hook_event_name: "PreToolUse",
				cwd,
				session_id: "s-packs",
				tool_use_id: "t1",
				tool_name: "Edit",
				tool_input: { file_path, old_string: "a", new_string: "b" },
				...extra,
			},
			deps,
		);
	const read = (session_id: string, file_path: string) =>
		hook(
			{
				hook_event_name: "PreToolUse",
				cwd,
				session_id,
				tool_use_id: "t0",
				tool_name: "Read",
				tool_input: { file_path },
			},
			deps,
		);
	// First Rust edit injects the rust pack; a second Rust edit injects nothing.
	expect(JSON.parse(edit("src/lib.rs"))).toEqual({
		hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(["rust"]) },
	});
	expect(edit("src/main.rs")).toBe("");
	// A session ID of `..` claims inside the state directory and a reset never removes its parent.
	expect(JSON.parse(edit("src/lib.rs", { session_id: ".." }))).toEqual({
		hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(["rust"]) },
	});
	hook({ hook_event_name: "SessionStart", cwd, session_id: "..", source: "startup" }, deps);
	expect(edit("src/lib.rs", { session_id: ".." })).not.toBe("");
	expect(existsSync(logDirectory("context", deps.env))).toBe(true);
	expect(edit("src/main.rs")).toBe("");
	// A Read in a session whose Edit already loaded the pack injects nothing.
	expect(read("s-packs", "src/other.rs")).toBe("");
	// A first Read injects the pack, and neither a later Read nor an Edit repeats it.
	for (const [session_id, file, pack] of [
		["s-read-rs", "src/lib.rs", ["rust"]],
		["s-read-ts", "src/app.ts", ["ts"]],
		["s-read-ffi", "rs/moq-ffi/src/lib.rs", ["rust", "uniffi"]],
		["s-read-py", "scripts/tool.py", ["python"]],
		["s-read-pyproject", "pyproject.toml", ["python"]],
		["s-read-sh", "scripts/check.sh", ["shell"]],
		["s-read-envrc", ".envrc", ["shell"]],
		["s-read-githook", ".githooks/pre-push", ["shell"]],
		["s-read-workflow", ".github/workflows/ci.yml", ["ci"]],
		["s-read-quest-toml", "quest.toml", ["ci"]],
		["s-read-docs", "docs/getting-started.md", ["docs"]],
		["s-read-doc", "doc/guide.md", ["docs"]],
	] as const) {
		expect(JSON.parse(read(session_id, file))).toEqual({
			hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(pack) },
		});
		expect(read(session_id, file)).toBe("");
		expect(edit(file, { session_id })).toBe("");
	}
	// A Read of a file no pack covers injects nothing, including reading AGENTS.md/SKILL.md (prompting fires on writes).
	expect(read("s-read-md", "README.md")).toBe("");
	expect(read("s-read-agents", "AGENTS.md")).toBe("");
	expect(read("s-read-skill", ".claude/skills/foo/SKILL.md")).toBe("");
	// Settings JSON takes no prose prompting rules.
	expect(edit(".claude/settings.json", { session_id: "s-edit-settings" })).toBe("");
	// Editing or writing instruction or skill files injects the prompting pack once.
	for (const [session_id, file] of [
		["s-edit-agents", "sub/AGENTS.md"],
		["s-edit-agents-override", "sub/AGENTS.override.md"],
		["s-edit-review", "REVIEW.md"],
		["s-edit-skill", "skills/foo/SKILL.md"],
		["s-edit-rule", ".claude/rules/custom.md"],
		["s-edit-agents-rule", ".agents/rules/style.md"],
		["s-edit-repo-rule", ".agents/repo-rules/kixel.md"],
		["s-edit-asset-skill", "assets/skills/run.md"],
		["s-edit-asset-audit", "assets/audits/instructions.md"],
	] as const) {
		expect(JSON.parse(edit(file, { session_id }))).toEqual({
			hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(["prompting"]) },
		});
		expect(edit(file, { session_id })).toBe("");
	}
	// Relative edit paths resolve against the hook's working directory before directory matching.
	expect(JSON.parse(edit("run.md", { session_id: "s-edit-rel-skill", cwd: join(cwd, "assets", "skills") }))).toEqual({
		hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(["prompting"]) },
	});
	// Ancestor directories outside the checkout root do not trigger directory-based packs like uniffi.
	const ffiAncestor = join(tempDir(), "ffi", "site");
	mkdirSync(join(ffiAncestor, ".git"), { recursive: true });
	writeFileSync(join(ffiAncestor, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	expect(JSON.parse(edit("src/app.ts", { session_id: "s-ffi-ancestor", cwd: ffiAncestor }))).toEqual({
		hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(["ts"]) },
	});
	// A UniFFI Rust edit injects only the unseen uniffi pack.
	expect(JSON.parse(edit("rs/moq-ffi/src/lib.rs"))).toEqual({
		hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(["uniffi"]) },
	});
	// A PR Bash command injects the pr pack once (including the checkout's `bun run --silent quest` launcher).
	const prCall = {
		hook_event_name: "PreToolUse",
		cwd,
		session_id: "s-packs",
		tool_use_id: "t2",
		tool_name: "Bash",
		tool_input: { command: "bun run --silent quest pr list" },
	};
	expect(hook({ ...prCall, session_id: "s-bun-other", tool_input: { command: "bun run test" } }, deps)).toBe("");
	expect(JSON.parse(hook(prCall, deps))).toEqual({
		hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(["pr"]) },
	});
	expect(hook(prCall, deps)).toBe("");
	// Wrapped and workflow PR commands (`bash -c`, `env`, `quest start|iterate|status`) inject the pr pack once.
	for (const [session_id, command] of [
		["s-sh-pr", "env FOO=1 bash -c 'gh pr list'"],
		["s-start-pr", "quest start quest/m0/foo.md"],
		["s-iterate-pr", "quest iterate 42"],
		["s-status-pr", "quest status 42"],
	] as const) {
		expect(JSON.parse(hook({ ...prCall, session_id, tool_input: { command } }, deps))).toEqual({
			hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(["pr"]) },
		});
	}
	// Codex apply_patch injects ts on TypeScript files.
	expect(
		JSON.parse(
			hook(
				{
					hook_event_name: "PreToolUse",
					cwd,
					session_id: "s-packs",
					turn_id: "turn-1",
					tool_use_id: "t3",
					tool_name: "apply_patch",
					tool_input: { command: "*** Begin Patch\n*** Update File: src/app.ts\n-a\n+b\n*** End Patch" },
				},
				deps,
			),
		),
	).toEqual({
		hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(["ts"]) },
	});
	// Nix files, justfiles, and `nix`, `nix-*`, or `just` commands, or any command `nix` wraps, inject the nix pack.
	const nixPack = { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(["nix"]) } };
	expect(JSON.parse(edit("flake.nix", { session_id: "s-nix-flake" }))).toEqual(nixPack);
	expect(JSON.parse(edit("nix/shell.nix", { session_id: "s-nix-file" }))).toEqual(nixPack);
	expect(JSON.parse(edit("Justfile", { session_id: "s-nix-just" }))).toEqual(nixPack);
	for (const [session_id, command] of [
		["s-nix-build", "nix build .#quest"],
		["s-nix-dev", "nix develop -c cargo build"],
		["s-nix-legacy", "nix-shell --run make"],
		["s-nix-gate", "quest gate just test"],
	] as const) {
		expect(JSON.parse(hook({ ...prCall, session_id, tool_input: { command } }, deps))).toEqual(nixPack);
	}
	expect(
		JSON.parse(
			hook(
				{ ...prCall, session_id: "s-nix-pr", tool_input: { command: "nix develop --command quest pr list" } },
				deps,
			),
		),
	).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(["nix", "pr"]) } });
	expect(hook({ ...prCall, session_id: "s-nix-not", tool_input: { command: "echo just nix" } }, deps)).toBe("");
	// Benchmark paths and commands (including taskset-pinned benchmarks) inject the perf pack once without false positives.
	const perfPack = { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(["perf"]) } };
	for (const [session_id, file, packs] of [
		["s-perf-benches", "benches/codec.rs", ["perf", "rust"]],
		["s-perf-dot-bench", "src/parser.bench.ts", ["perf", "ts"]],
		["s-perf-dash-bench", "scripts/gate-bench.sh", ["perf", "shell"]],
	] as const) {
		expect(JSON.parse(read(session_id, file))).toEqual({
			hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(packs) },
		});
		expect(edit(file, { session_id })).toBe("");
	}
	expect(JSON.parse(edit("decode.rs", { session_id: "s-perf-rel", cwd: join(cwd, "benches") }))).toEqual({
		hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(["perf", "rust"]) },
	});
	// Ancestor directories and files outside the checkout (such as Cargo registry sources) do not trigger the perf pack.
	const benchAncestor = join(tempDir(), "benches", "site");
	mkdirSync(join(benchAncestor, ".git"), { recursive: true });
	writeFileSync(join(benchAncestor, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	expect(JSON.parse(edit("src/app.ts", { session_id: "s-perf-ancestor", cwd: benchAncestor }))).toEqual({
		hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(["ts"]) },
	});
	expect(JSON.parse(read("s-perf-outside", join(tempDir(), "criterion", "benches", "main.rs")))).toEqual({
		hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(["rust"]) },
	});
	// Non-benchmark paths do not trigger the perf pack.
	expect(JSON.parse(edit("src/workbench/perf.ts", { session_id: "s-perf-not-src" }))).toEqual({
		hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(["ts"]) },
	});
	expect(read("s-perf-not-sql", "packages/server/migrations/0016_pr_benchmark.sql")).toBe("");
	expect(read("s-perf-not-quest", "quest/m1/benchmark/README.md")).toBe("");
	for (const [session_id, command] of [
		["s-perf-hyperfine", "hyperfine ./a ./b"],
		["s-perf-abs", "/usr/bin/perf stat ./bin"],
		["s-perf-cargo", "cargo +nightly --locked bench --bench codec"],
		["s-perf-cargo-fg", "cargo flamegraph --bench codec"],
		["s-perf-script", "scripts/gate-bench.sh overhead"],
		["s-perf-taskset", "taskset -c 2 hyperfine ./bin"],
	] as const) {
		expect(JSON.parse(hook({ ...prCall, session_id, tool_input: { command } }, deps))).toEqual(perfPack);
		expect(hook({ ...prCall, session_id, tool_input: { command } }, deps)).toBe("");
	}
	expect(
		JSON.parse(
			hook(
				{
					...prCall,
					session_id: "s-nix-perf",
					tool_input: { command: "nix develop -c taskset -c 2 hyperfine ./bin" },
				},
				deps,
			),
		),
	).toEqual({
		hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(["nix", "perf"]) },
	});
	for (const [session_id, command] of [
		["s-perf-not-echo", "echo perf hyperfine cargo bench scripts/gate-bench.sh"],
		["s-perf-not-test", "cargo test perf_regression"],
		["s-perf-not-pid", "taskset -pc 0,2 700"],
		["s-perf-not-prefix", "performance-check ./bin"],
	] as const) {
		expect(hook({ ...prCall, session_id, tool_input: { command } }, deps)).toBe("");
	}
	// Resume preserves injected packs; compact resets them so they re-inject on next matching edit.
	hook({ hook_event_name: "SessionStart", cwd, session_id: "s-packs", source: "resume" }, deps);
	expect(edit("src/lib.rs")).toBe("");
	hook({ hook_event_name: "SessionStart", cwd, session_id: "s-packs", source: "compact" }, deps);
	expect(JSON.parse(edit("src/lib.rs"))).toEqual({
		hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: contextPacks(["rust"]) },
	});
});

test("hook refuses malformed input and events it does not handle", () => {
	expect(() => hook({ cwd: "/" })).toThrow("hook_event_name");
	expect(() => hook({ hook_event_name: "Notification", cwd: "/" })).toThrow("quest setup");
});

/** Write each of `files`, a path to its contents, or a link to its target when the contents start with `-> `. */
function plant(files: Record<string, string>): void {
	for (const [path, contents] of Object.entries(files)) {
		mkdirSync(dirname(path), { recursive: true });
		if (contents.startsWith("-> ")) symlinkSync(contents.slice(3), path);
		else writeFileSync(path, contents);
	}
}

/** A checkout using Quest with the standard rule files a user and the repository keep, and hooks to call in it. */
function ruled() {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const root = join(cwd, "..", "..");
	const home = tempDir();
	plant({
		[join(home, ".claude", "rules", "always.md")]: "# User always\n",
		[join(home, ".claude", "rules", "rust.md")]: '---\npaths:\n  - "**/*.rs"\n---\n# User rust\n',
		[join(home, ".agents", "rules", "docs.md")]: "---\npaths: docs/**\n---\n# Agents docs\n",
		[join(root, ".claude", "rules", "web", "ts.md")]: '---\npaths: ["src/**/*.{ts,tsx}"]\n---\n# Repo ts\n',
		// The usual mirror for harnesses that read `.agents`, which must not load anything twice.
		[join(root, ".agents", "rules")]: "-> ../.claude/rules",
	});
	const env = { ...sampled().env, HOME: home };
	const call = (input: Record<string, unknown>, codex: boolean) => {
		const output = hook({ cwd, session_id: "s1", tool_use_id: "t1", ...input }, { env, codex });
		return output === "" ? "" : (JSON.parse(output).hookSpecificOutput.additionalContext as string);
	};
	// Codex's hooks run `quest hook --codex`, since its SessionStart input looks like Claude Code's.
	const start = (codex: boolean, source = "startup") => call({ hook_event_name: "SessionStart", source }, codex);
	const claude = (tool_name: string, file_path: string) =>
		call({ hook_event_name: "PreToolUse", tool_name, tool_input: { file_path } }, false);
	const codex = (tool_name: string, tool_input: Record<string, unknown>) =>
		call({ hook_event_name: "PreToolUse", tool_name, tool_input, turn_id: "u1" }, true);
	const patch = (header: string) =>
		codex("apply_patch", { command: `*** Begin Patch\n*** ${header}\n*** End Patch` });
	return { cwd, root, home, env, start, claude, codex, patch };
}

test("Codex gets every rule file: unconditional ones at session start, path-scoped ones once per session", () => {
	const { root, start, codex, patch } = ruled();
	expect(start(true)).toBe(`${CONTEXT}\n# User always\n`);
	expect(codex("Bash", { command: "ls" })).toBe("");
	// A user rule named like a built-in pack loads beside it, not instead of it.
	expect(patch("Update File: src/lib.rs")).toBe(`${contextPacks(["rust"])}\n# User rust\n`);
	expect(patch("Update File: src/other.rs")).toBe("");
	// Relative globs match the checkout-relative path, braces included, from a cwd below the root, deletions too.
	expect(patch("Delete File: ../app.tsx")).toBe(`${contextPacks(["ts"])}\n# Repo ts\n`);
	expect(patch(`Add File: ${join(root, "docs", "guide.md")}`)).toBe(`${contextPacks(["docs"])}\n# Agents docs\n`);
	// Compaction summarizes the rules away, so they load again; resuming keeps them.
	start(true, "resume");
	expect(patch("Update File: src/lib.rs")).toBe("");
	start(true, "compact");
	expect(patch("Update File: src/lib.rs")).toBe(`${contextPacks(["rust"])}\n# User rust\n`);
});

test("Claude Code gets only the rule files outside .claude/rules, which it loads itself", () => {
	const { home, start, claude } = ruled();
	expect(start(false)).toBe(CONTEXT);
	expect(claude("Read", "src/lib.rs")).toBe(contextPacks(["rust"]));
	expect(claude("Edit", "../app.ts")).toBe(contextPacks(["ts"]));
	expect(claude("Read", "../../docs/guide.md")).toBe(`${contextPacks(["docs"])}\n# Agents docs\n`);
	// A relative glob never matches a file outside the checkout.
	expect(claude("Read", join(tempDir(), "docs", "x.md"))).toBe("");
	plant({
		[join(home, ".agents", "rules", "plain.md")]: "# Agents always\n",
		// A user's `.agents/rules` file that is a copy of a Claude Code one stays Claude Code's.
		[join(home, ".agents", "rules", "copy.md")]: `-> ${join(home, ".claude", "rules", "always.md")}`,
	});
	expect(start(false)).toBe(`${CONTEXT}\n# Agents always\n`);
	// An absolute glob matches an absolute path anywhere.
	const notes = tempDir();
	plant({ [join(home, ".agents", "rules", "notes.md")]: `---\npaths: ${join(notes, "**")}\n---\n# Notes\n` });
	expect(claude("Read", join(notes, "a.txt"))).toBe("# Notes\n");
});

test("rule discovery counts a linked copy once and keeps the repository's to tracked files inside its checkout", () => {
	const { root, home, env } = ruled();
	const outside = tempDir();
	plant({
		[join(outside, "secret.md")]: "# Secret\n",
		[join(outside, "rules", "leak.md")]: "# Leaked dir\n",
		[join(root, "docs", "shared.md")]: "# Shared\n",
		[join(root, "docs", "private.md")]: "# Private\n",
		[join(home, ".agents", "rules", "dangling.md")]: `-> ${join(outside, "missing.md")}`,
		[join(root, ".claude", "rules", "secret.md")]: `-> ${join(outside, "secret.md")}`,
		[join(root, ".claude", "rules", "outside")]: `-> ${join(outside, "rules")}`,
		[join(root, ".claude", "rules", "shared.md")]: "-> ../../docs/shared.md",
		[join(root, ".claude", "rules", "private.md")]: "-> ../../docs/private.md",
		[join(root, ".claude", "rules", "loop")]: "-> .",
		[join(root, ".claude", "rules", "cycle-a.md")]: "-> cycle-b.md",
		[join(root, ".claude", "rules", "cycle-b.md")]: "-> cycle-a.md",
	});
	// Until git can read the checkout, it cannot vouch for a linked rule.
	expect(discoverRules(root, env).find((rule) => rule.name === "shared")).toMatchObject({
		error: expect.stringContaining("links to a file git cannot check"),
	});
	git(root, ["init", "-q"]);
	git(root, ["add", "docs/shared.md"]);
	const found = discoverRules(root, env).map((rule) => [rule.name, rule.native, "error" in rule ? rule.error : "ok"]);
	expect(found).toEqual([
		["always", true, "ok"],
		["rust", true, "ok"],
		["cycle-a", true, expect.stringContaining("cannot read")],
		["cycle-b", true, expect.stringContaining("cannot read")],
		["private", true, "links to a file git does not track"],
		["shared", true, "ok"],
		["web/ts", true, "ok"],
		["docs", false, "ok"],
	]);
	// A user's own links may leave their home: they are the user's.
	plant({ [join(home, ".agents", "rules", "notes.md")]: `-> ${join(outside, "secret.md")}` });
	expect(discoverRules(root, env).map((rule) => rule.name)).toContain("notes");
	// A repository whose rules directory itself leaves the checkout keeps none of it.
	const other = join(checkout(`${REFERENCE_LINE}\n`), "..", "..");
	plant({ [join(other, ".claude", "rules")]: `-> ${join(outside, "rules")}` });
	expect(discoverRules(other, { HOME: tempDir() })).toEqual([]);
	// Claude Code handles its own rule files, so their read errors go unreported there.
	const { start } = ruled();
	expect(start(false)).toBe(CONTEXT);
	// A reverse mirror, `.claude/rules -> ../.agents/rules`, still loads a rule git does not track yet,
	// since `.agents/rules` reaches it without a link; Claude Code reaches it first, so it stays its own.
	const reverse = join(checkout(`${REFERENCE_LINE}\n`), "..", "..");
	plant({
		[join(reverse, ".agents", "rules", "new.md")]: "# New\n",
		[join(reverse, ".claude", "rules")]: "-> ../.agents/rules",
	});
	// So does one in a directory the walk first reaches through an alias, `frontend -> web`.
	plant({
		[join(reverse, ".agents", "rules", "web", "page.md")]: "# Page\n",
		[join(reverse, ".agents", "rules", "frontend")]: "-> web",
	});
	git(reverse, ["init", "-q"]);
	expect(discoverRules(reverse, { HOME: tempDir() }).map((rule) => [rule.name, rule.native, "body" in rule])).toEqual(
		[
			["new", true, true],
			["web/page", true, true],
		],
	);
});

test("rule frontmatter takes standard paths globs and reports what it cannot read", () => {
	expect(parseRule("# Plain\n")).toEqual({ paths: [], repos: [], body: "# Plain\n" });
	expect(parseRule("---\n---\n# Empty\n")).toEqual({ paths: [], repos: [], body: "# Empty\n" });
	expect(parseRule("---\r\ndescription: x\r\n---\r\n# CRLF\r\n")).toEqual({
		paths: [],
		repos: [],
		body: "# CRLF\r\n",
	});
	expect(parseRule('---\npaths: "*.rs"\n---\nbody')).toEqual({ paths: ["*.rs"], repos: [], body: "body" });
	expect(parseRule("---\npaths:\n  - a/**\n  - b/*.ts\n---\n")).toEqual({
		paths: ["a/**", "b/*.ts"],
		repos: [],
		body: "",
	});
	expect(parseRule("---\npaths: [a\n---\n")).toHaveProperty("error");
	expect(parseRule("---\npaths: [1]\n---\n")).toEqual({ error: "`paths` is not a glob or a list of globs" });
	expect(parseRule("---\n- a\n---\n")).toEqual({ error: "frontmatter is not a YAML mapping" });
	expect(parseRule("---\npaths: a\n")).toEqual({ error: "frontmatter has no closing `---` line" });
	expect(parseRule("\uFEFF---\npaths: a\n---\nbody")).toEqual({ paths: ["a"], repos: [], body: "body" });
	// A malformed rule file is counted at session start and skipped, never failing the hook.
	const { home, start, patch } = ruled();
	plant({ [join(home, ".agents", "rules", "bad.md")]: "---\npaths: [\n---\n# Bad\n" });
	expect(start(true)).toBe(
		`${CONTEXT}\nQuest skipped 1 rule file it could not read; \`quest context --list\` says why.\n\n# User always\n`,
	);
	expect(patch("Update File: src/lib.rs")).not.toContain("# Bad");
});

test("a start context keeps within the limit, naming the unconditional rules that do not fit", () => {
	const rule = (name: string, size: number) => ({
		name,
		path: `/rules/${name}.md`,
		real: `/rules/${name}.md`,
		native: false,
		paths: [],
		repos: [],
		body: "x".repeat(size),
	});
	const head = "h".repeat(5_000);
	const fits = startContext(head, [rule("a", 2_000), rule("b", 2_000)]);
	expect(fits).toBe(`${head}\n${"x".repeat(2_000)}\n\n${"x".repeat(2_000)}\n`);
	const over = startContext(head, [rule("a", 3_000), rule("big", 4_000), rule("c", 1_000)]);
	expect(over.length).toBeLessThanOrEqual(CONTEXT_LIMIT);
	expect(over).toContain(`\n${"x".repeat(3_000)}\n\n${"x".repeat(1_000)}\n`);
	expect(over).toEndWith("These rules did not fit in this context; `quest context <name>` prints one: rule:big.\n");
	// When even the names do not fit, it points to the list.
	const crowded = startContext("h".repeat(CONTEXT_LIMIT - 100), [rule("n".repeat(200), 500)]);
	expect(crowded.length).toBeLessThanOrEqual(CONTEXT_LIMIT);
	expect(crowded).toEndWith("`quest context --list` lists them.\n");
});

test("quest context lists the rule files and prints one as rule:<name>, apart from its namesake pack", () => {
	const { root } = ruled();
	plant({
		[join(process.env.HOME!, ".claude", "rules", "rust.md")]: '---\npaths: ["**/*.rs"]\n---\n# User rust\n',
		[join(process.env.HOME!, ".claude", "rules", "always.md")]: "# User always\n",
		[join(root, ".claude", "rules", "bad.md")]: "---\npaths: [\n",
	});
	const list = run("--root", root, "context", "--list");
	expect(list.code).toBe(0);
	expect(list.stdout).toContain("perf - Benchmark vetting");
	expect(list.stdout).toContain("rust - Rust crate conventions");
	expect(list.stdout).toContain(
		`\nrule:rust - ${join(process.env.HOME!, ".claude", "rules", "rust.md")} (paths: **/*.rs)\n`,
	);
	expect(list.stdout).toContain(
		`\nrule:web/ts - ${join(root, ".claude", "rules", "web", "ts.md")} (paths: src/**/*.{ts,tsx})\n`,
	);
	expect(list.stdout).toContain(
		`\nrule:bad - ${join(root, ".claude", "rules", "bad.md")} (skipped: frontmatter has no closing \`---\` line)\n`,
	);
	expect(run("--root", root, "context", "rust").stdout).toBe(contextPacks(["rust"]));
	expect(run("--root", root, "context", "perf").stdout).toBe(contextPacks(["perf"]));
	expect(run("--root", root, "context", "rust", "rule:rust").stdout).toBe(`${contextPacks(["rust"])}\n# User rust\n`);
	expect(run("--root", root, "context", "rule:web/ts").stdout).toBe("# Repo ts\n");
	// Without a name, it prints the unconditional rules for agents whose harness runs no hook, skipped ones counted.
	expect(run("--root", root, "context").stdout).toBe(
		`${CONTEXT}\n${CHECKED_CONTEXT}\nQuest skipped 1 rule file it could not read; \`quest context --list\` says why.\n\n# User always\n`,
	);
	// A readable namesake prints even when another of the name cannot be read.
	plant({ [join(root, ".claude", "rules", "always.md")]: "---\npaths: [\n" });
	expect(run("--root", root, "context", "rule:always").stdout).toBe("# User always\n");
	const bad = run("--root", root, "context", "rule:bad");
	expect(bad.code).toBe(2);
	expect(bad.stderr).toContain("frontmatter has no closing");
	expect(run("--root", root, "context", "rule:nope").stderr).toContain("no rule named rule:nope");
	expect(run("--root", root, "context", "nope").stderr).toContain("rule files take `rule:<name>`");
});

/** A `ruled` checkout whose GitHub `origin` is `url`, with `~/.agents/repo-rules` holding `files`. */
function repoRuled(url: string | null, files: Record<string, string>) {
	const ruledCheckout = ruled();
	git(ruledCheckout.root, ["init", "-q"]);
	if (url !== null) git(ruledCheckout.root, ["remote", "add", "origin", url]);
	plant(
		Object.fromEntries(
			Object.entries(files).map(([name, text]) => [
				join(ruledCheckout.home, ".agents", "repo-rules", name),
				text,
			]),
		),
	);
	return ruledCheckout;
}

test("rule frontmatter requires repos under ~/.agents/repo-rules and refuses it elsewhere", () => {
	expect(parseRule("---\nrepos: Kixel-AI/quest\n---\nbody", true)).toEqual({
		paths: [],
		repos: ["Kixel-AI/quest"],
		body: "body",
	});
	expect(parseRule("---\nrepos: [a/*, b/c]\npaths: src/**\n---\n", true)).toEqual({
		paths: ["src/**"],
		repos: ["a/*", "b/c"],
		body: "",
	});
	const missing = { error: "`repos` is required under ~/.agents/repo-rules" };
	expect(parseRule("# Plain\n", true)).toEqual(missing);
	expect(parseRule("---\n---\n", true)).toEqual(missing);
	expect(parseRule("---\npaths: a\n---\n", true)).toEqual(missing);
	const malformed = { error: "`repos` is not an `owner/repo` or `owner/*`, or a non-empty list of them" };
	for (const repos of ["[]", "quest", "a/b/c", "'*/quest'", "a/q*", "[1]", "https://github.com/a/b"])
		expect(parseRule(`---\nrepos: ${repos}\n---\n`, true)).toEqual(malformed);
	expect(parseRule("---\nrepos: a/b\n---\n")).toEqual({ error: "`repos` is read only under ~/.agents/repo-rules" });
	expect(parseRule("---\nrepos:\n---\n")).toEqual({ error: "`repos` is read only under ~/.agents/repo-rules" });
});

test("~/.agents/repo-rules load only where repos names the checkout's GitHub origin", () => {
	const files = {
		"exact.md": "---\nrepos: KIXEL-AI/Quest\n---\n# Exact\n",
		"org.md": "---\nrepos: [other/x, kixel-ai/*]\n---\n# Org\n",
		"elsewhere.md": "---\nrepos: moq-dev/moq\n---\n# Elsewhere\n",
		"docs.md": "---\nrepos: kixel-ai/quest\npaths: docs/**\n---\n# Scoped docs\n",
		"bad.md": "# No repos\n",
	};
	const { root, home, start, claude } = repoRuled("git@github.com:kixel-ai/quest.git", files);
	const skipped = "\nQuest skipped 1 rule file it could not read; `quest context --list` says why.\n";
	expect(start(false)).toBe(`${CONTEXT}${skipped}\n# Exact\n\n# Org\n`);
	expect(start(true)).toBe(`${CONTEXT}${skipped}\n# User always\n\n# Exact\n\n# Org\n`);
	// `repos:` composes with `paths:`: both must match.
	expect(claude("Read", "../../docs/guide.md")).toBe(`${contextPacks(["docs"])}\n# Agents docs\n\n# Scoped docs\n`);
	// Misplaced `repos:` in any other rules directory is an error, never a global rule.
	plant({
		[join(home, ".agents", "rules", "leak.md")]: "---\nrepos: kixel-ai/quest\n---\n# Leak\n",
		[join(home, ".claude", "rules", "leak2.md")]: "---\nrepos: kixel-ai/quest\n---\n# Leak\n",
		[join(root, ".claude", "rules", "leak3.md")]: "---\nrepos: kixel-ai/quest\n---\n# Leak\n",
	});
	const env = { HOME: home };
	const errors = discoverRules(root, env).flatMap((rule) => ("error" in rule ? [[rule.name, rule.error]] : []));
	expect(errors).toEqual([
		["leak2", "`repos` is read only under ~/.agents/repo-rules"],
		["leak3", "`repos` is read only under ~/.agents/repo-rules"],
		["leak", "`repos` is read only under ~/.agents/repo-rules"],
		["bad", "`repos` is required under ~/.agents/repo-rules"],
	]);
	const repoRules = (r: string, e: NodeJS.ProcessEnv) =>
		discoverRules(r, e).flatMap((rule) => (rule.path.includes("repo-rules") && "body" in rule ? [rule.name] : []));
	expect(repoRules(root, env)).toEqual(["docs", "exact", "org"]);
	// Without a GitHub origin, no `repos:` rule matches.
	expect(repoRules(repoRuled(null, files).root, env)).toEqual([]);
	expect(repoRules(repoRuled("https://gitlab.com/kixel-ai/quest.git", files).root, env)).toEqual([]);
	expect(repoRules(repoRuled("https://github.com/kixel-ai/other", files).root, env)).toEqual(["org"]);
});

test("quest context lists repos scopes and inlines matching unconditional rules within the limit", () => {
	const { root } = repoRuled("https://github.com/kixel-ai/quest.git", {});
	const home = process.env.HOME!;
	plant({
		[join(home, ".agents", "repo-rules", "quest.md")]: "---\nrepos: kixel-ai/quest\npaths: src/**\n---\n# Q\n",
		[join(home, ".agents", "repo-rules", "org.md")]: "---\nrepos: kixel-ai/*\n---\n# Org rule\n",
		[join(home, ".agents", "repo-rules", "moq.md")]: "---\nrepos: moq-dev/moq\n---\n# Moq\n",
		[join(home, ".agents", "repo-rules", "big.md")]: `---\nrepos: kixel-ai/*\n---\n${"x".repeat(CONTEXT_LIMIT)}\n`,
	});
	try {
		const list = run("--root", root, "context", "--list").stdout;
		expect(list).toContain(
			`\nrule:quest - ${join(home, ".agents", "repo-rules", "quest.md")} (repos: kixel-ai/quest; paths: src/**)\n`,
		);
		expect(list).toContain(
			`\nrule:org - ${join(home, ".agents", "repo-rules", "org.md")} (repos: kixel-ai/*; always)\n`,
		);
		expect(list).not.toContain("rule:moq");
		const printed = run("--root", root, "context").stdout;
		expect(printed).toStartWith(`${CONTEXT}\n${CHECKED_CONTEXT}`);
		expect(printed).toContain("\n# Org rule\n");
		expect(printed).not.toContain("# Moq");
		expect(printed).not.toContain("# Q\n");
		expect(printed).toEndWith("`quest context <name>` prints one: rule:big.\n");
	} finally {
		rmSync(join(home, ".agents", "repo-rules"), { recursive: true, force: true });
	}
});
