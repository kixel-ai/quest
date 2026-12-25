// `quest setup`'s user-level Claude Code settings, and `quest hook`, which handles its hooks.

import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { REFERENCE_LINE } from "@kixel-ai/quest-core/init";
import { clearLoop, saveLoop, takeLoop } from "../src/pr/loop";
import { CONTEXT_PACKS, contextPacks } from "../src/quest/context";
import { AGY_HOOK_COMMAND, AGY_HOOK_NAME, AGY_HOOKS, agyHook } from "../src/quest/hooks/agy";
import { BASH_MAX_TIMEOUT_MS, CLAUDE_ENV, CLAUDE_HOOKS, settingsPath } from "../src/quest/hooks/claude";
import { CODEX_HOOK_COMMAND, CODEX_HOOKS, CODEX_POLL_RULE } from "../src/quest/hooks/codex";
import { compactedNotice, hook, LOADED_NOTE, RUNAWAY_ROTATION_NOTICE, resumeNotice } from "../src/quest/hooks/dispatch";
import { hookState, setup, targets } from "../src/quest/hooks/settings";
import { CONTEXT_LIMIT, HOOK_COMMAND, PACKS_HOOK_COMMAND } from "../src/quest/hooks/shared";
import type { Target } from "../src/quest/hooks/types";
import { CHECKED_CONTEXT, RULES, USER_ASKED } from "../src/quest/rules";
import { init } from "../src/quest/setup";
import { CONTEXT } from "../src/quest/skills";
import { noteBranch, readRole, readRouting, readStarted, saveRole, saveStarted } from "../src/review/routing";
import * as sysGit from "../src/sys/git";
import { cacheRunawaySessions } from "../src/telemetry/health";
import * as release from "../src/telemetry/release";
import { cachedStale, staleRelease } from "../src/telemetry/release";
import { initRepository, onTestEnd, run, tempDir } from "./fixture";

afterEach(() => {
	mock.restore();
});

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
	const groups: Record<string, unknown[]> = {};
	for (const { event, matcher, command = HOOK_COMMAND, settings: extra } of CLAUDE_HOOKS) {
		groups[event] ??= [];
		groups[event]!.push({
			...(matcher ? { matcher } : {}),
			hooks: [{ type: "command", command, ...extra }],
		});
	}
	expect(settings.hooks).toEqual(groups);
	expect(settings.hooks.SubagentStart).toEqual([
		{ hooks: [ours] },
		{ hooks: [{ type: "command", command: PACKS_HOOK_COMMAND }] },
	]);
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
	expect(settings.hooks.SessionStart).toHaveLength(3);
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
		{ matcher: "Bash|AskUserQuestion|mcp__t3-code__delegate_task", hooks: [ours] },
	]);
	expect(settings.hooks.SessionStart).toEqual([
		{ matcher: CLAUDE_HOOKS[0]!.matcher, hooks: [ours] },
		{ matcher: CLAUDE_HOOKS[0]!.matcher, hooks: [{ type: "command", command: PACKS_HOOK_COMMAND }] },
	]);
	expect(setup({ ...claude(path), hooks: [{ event: "Stop" }] })).toEqual([`${path}: installed Quest's hooks`]);
	expect(Object.keys(read(path).hooks)).toEqual(["PreToolUse", "Stop"]);
});

test("Codex's hooks file gets its hooks and their settings, but no timeout", () => {
	const path = join(tempDir(), "hooks.json");
	const codex: Target = { kind: "codex", name: "Codex", path, hooks: CODEX_HOOKS };
	expect(setup(codex)).toEqual([`${path}: installed Quest's hooks`]);
	const settings = read(path);
	expect(settings.env).toBeUndefined();
	expect(settings.hooks.PreToolUse).toEqual([
		{ matcher: "Bash|request_user_input|request_user_input_async|mcp__t3_code__delegate_task", hooks: [codexOurs] },
	]);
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
		PreToolUse: [{ matcher: "run_command|ask_question|call_mcp_tool", hooks: [handler] }],
		Stop: [handler],
	};
	writeFileSync(path, JSON.stringify(theirs));
	expect(setup(agy)).toEqual([`${path}: installed Quest's hooks`]);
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
	// T3 Code runs agy with each profile as its Gemini directory, so each profile's config gets the hook too.
	const profiles = join(home, ".t3", "userdata", "providers", "antigravity");
	mkdirSync(join(profiles, "b", "config"), { recursive: true });
	mkdirSync(join(profiles, "a", "config"), { recursive: true });
	mkdirSync(join(profiles, "unlaunched"));
	writeFileSync(join(profiles, "stray.json"), "{}");
	const agy = (env: NodeJS.ProcessEnv) =>
		targets(env)
			.filter((target) => target.kind === "agy")
			.map((target) => target.path);
	expect(agy(env)).toEqual([
		join(home, ".gemini", "config", "hooks.json"),
		join(profiles, "a", "config", "hooks.json"),
		join(profiles, "b", "config", "hooks.json"),
	]);
	const t3Home = join(home, "t3");
	mkdirSync(join(t3Home, "userdata", "providers", "antigravity", "c", "config"), { recursive: true });
	expect(agy({ ...env, T3CODE_HOME: t3Home })).toEqual([
		join(home, ".gemini", "config", "hooks.json"),
		join(t3Home, "userdata", "providers", "antigravity", "c", "config", "hooks.json"),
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

test.each([false, true])("setup strips obsolete worktree hooks and keeps other handlers (remove=%s)", (remove) => {
	const path = join(tempDir(), "settings.json");
	const target = claude(path);
	setup(target);
	const settings = read(path);
	const other = { type: "command", command: "my-hook" };
	const stale = { type: "command", command: "/bin/quest worktree hook" };
	settings.hooks.WorktreeCreate = [{ hooks: [other, stale] }];
	settings.hooks.WorktreeRemove = [{ hooks: [stale] }];
	settings.hooks.SessionEnd.push({ hooks: [{ ...stale, timeout: 60 }] });
	writeFileSync(path, JSON.stringify(settings));
	expect(hookState(target)).toBe("drifted");
	setup(target, { remove });
	expect(read(path).hooks.WorktreeCreate).toEqual([{ hooks: [other] }]);
	expect(read(path).hooks.WorktreeRemove).toBeUndefined();
	expect(readFileSync(path, "utf8")).not.toContain("quest worktree hook");
	expect(hookState(target)).toBe(remove ? "missing" : "current");
	expect(setup(target, { remove })).toEqual([]);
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
		hookSpecificOutput: { hookEventName: event, additionalContext: LOADED_NOTE + CONTEXT },
	});
	// No root manifest names a language, so the packs hook adds nothing.
	expect(hook({ hook_event_name: event, cwd, source: "compact" }, { env: {}, packs: true })).toBe("");
});

test.each(["SessionStart", "SubagentStart"])(
	"%s adds the primary language packs for the root's manifests: Claude Code's in a hook of its own, Codex's beside the rules",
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
		expect(JSON.parse(hook(input, { env: {}, packs: true }))).toEqual({
			hookSpecificOutput: { hookEventName: event, additionalContext: packs },
		});
		expect(JSON.parse(hook(input)).hookSpecificOutput.additionalContext).toBe(LOADED_NOTE + CONTEXT);
		expect(JSON.parse(hook(input, { env: {}, codex: true })).hookSpecificOutput.additionalContext).toBe(
			`${LOADED_NOTE}${CONTEXT}\n${CODEX_POLL_RULE}\n${packs}`,
		);
		expect(hook({ ...input, cwd: checkout(null) }, { env: {}, packs: true })).toBe("");
	},
);

test("the rules and every primary language pack each fit Claude Code's per-hook context cap", () => {
	// The stub note's longest form, as a checkout with drifted stubs adds it.
	const note = 450;
	expect(LOADED_NOTE.length + CONTEXT.length + note).toBeLessThan(CONTEXT_LIMIT);
	const languages = CONTEXT_PACKS.filter((pack) => pack.manifests).map((pack) => pack.name);
	expect(languages).toEqual(["nix", "python", "rust", "ts"]);
	expect(contextPacks(languages).length).toBeLessThan(CONTEXT_LIMIT);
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

/** Hook dependencies writing to a fresh state directory, with `cat` and `ls` on PATH. */
function sampled() {
	// Stub programs, since a host such as NixOS keeps neither in /bin or /usr/bin; Windows launches by extension.
	const bin = tempDir();
	const stub = process.platform === "win32" ? ".cmd" : "";
	for (const program of ["cat", "ls"]) writeFileSync(join(bin, program + stub), "#!/bin/sh\n", { mode: 0o755 });
	const env = { XDG_STATE_HOME: tempDir(), XDG_CONFIG_HOME: tempDir(), PATH: bin };
	return { env };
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
		expect(hook({ ...call, agent_id: "child", tool_input: { command: "quest records flush" } }, deps)).toBe("");
		expect(
			JSON.parse(hook({ ...call, agent_id: "child", tool_input: { command: `cd repo && ${command}` } }, deps))
				.hookSpecificOutput.updatedInput.command,
		).toBe(`cd repo && ${command} --claude-session 'child'`);
		expect(
			JSON.parse(hook({ ...call, agent_id: "child", tool_input: { command: `bash -c "${command}"` } }, deps))
				.hookSpecificOutput.permissionDecision,
		).toBe("deny");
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

test("Claude's Bash hook names each concurrent child to quest records route, never to quest review", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const call = { hook_event_name: "PreToolUse", cwd, session_id: "parent", tool_use_id: "t1", tool_name: "Bash" };
	for (const command of ["quest records route", "quest --root . records route"])
		for (const agent of ["a1", "a2"])
			expect(
				JSON.parse(hook({ ...call, agent_id: agent, tool_input: { command } }, deps)).hookSpecificOutput.updatedInput
					.command,
			).toBe(`${command} --claude-session '${agent}'`);
	for (const command of ["quest status 7", "quest review --base origin/main"])
		expect(hook({ ...call, tool_input: { command } }, deps)).not.toContain("updatedInput");
	// A call from a directory outside any checkout is named too.
	const outside = {
		...call,
		cwd: tempDir(),
		agent_id: "a1",
		tool_input: { command: `quest --root ${cwd} records route` },
	};
	expect(JSON.parse(hook(outside, deps)).hookSpecificOutput).toEqual({
		hookEventName: "PreToolUse",
		updatedInput: { command: `quest --root ${cwd} records route --claude-session 'a1'` },
	});
	expect(hook({ ...outside, tool_input: { command: "quest status 7" } }, deps)).toBe("");
});

test("Claude's Bash hook names each routing call in place, denies one in sh -c, and never allows one", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const call = { hook_event_name: "PreToolUse", cwd, session_id: "parent", agent_id: "child", tool_name: "Bash" };
	const output = (command: string, at = cwd) => hook({ ...call, cwd: at, tool_input: { command } }, deps);
	for (const command of ["sh -c 'quest records route --size S'", "bash -c 'quest records route'"]) {
		const { permissionDecision, permissionDecisionReason } = JSON.parse(output(command)).hookSpecificOutput;
		expect(permissionDecision).toBe("deny");
		expect(permissionDecisionReason).toContain("`quest records route ...`");
		// Denied from outside any checkout too, where no repository rule runs.
		expect(JSON.parse(output(command, tempDir())).hookSpecificOutput.permissionDecision).toBe("deny");
	}
	// Each `@` is where the session's argument lands in a pipeline, list, substitution, or multiline script.
	for (const marked of [
		"quest records route@ | head -5",
		"quest records route@ 2>&1 | tail -1",
		"cd repo && quest records route@",
		`${USER_ASKED} quest records route@; echo done`,
		"echo $(quest records route@)",
		'echo "$(quest records route@)" && quest records route@ | tail',
		"quest records route --size <(printf S)@ 2> >(tee log) | tail",
		"cd repo\nquest records route@\nquest records route \\\n  --size S@ 2>&1 | tail\n",
		"bun run --silent quest records route --size S@ | cat",
		"~/.nix-profile/bin/quest records route@ 2>&1 | tail -5",
		'"$HOME/.nix-profile/bin/quest" records route@ | cat',
	]) {
		const { hookSpecificOutput } = JSON.parse(output(marked.replaceAll("@", "")));
		expect(hookSpecificOutput.updatedInput.command).toBe(marked.replaceAll("@", " --claude-session 'child'"));
		expect(hookSpecificOutput).not.toHaveProperty("permissionDecision");
	}
	// Help, other quest commands, and mere mentions run as before.
	for (const command of [
		"quest records route --help | head",
		"quest status 7 | head",
		"quest records flush && echo ok",
		"echo quest review | cat",
		"grep -n 'quest records route' README.md",
		// A review never reads the session.
		`${USER_ASKED} quest review --accept ok && echo ok`,
		"sh -c 'quest review --base origin/main'",
		"quest review --reviewers --json | jq .harnesses",
	])
		expect(output(command)).toBe("");
	// Standalone calls, with inline assignments, env, and redirects, are routed without granting permission.
	for (const command of [
		"quest records route",
		`${USER_ASKED} quest records route`,
		"QUEST_GATE_STAGE=finish quest records route",
		`env ${USER_ASKED} quest records route`,
		"quest records route 2>&1",
		"quest records route > writer.txt",
		"(quest records route)",
		"quest.exe records route",
	]) {
		const result = JSON.parse(output(command)).hookSpecificOutput;
		expect(result.updatedInput.command).toContain("--claude-session 'child'");
		expect(result).not.toHaveProperty("permissionDecision");
	}
});

/** Fails a test whose branch note could not be kept. */
const unwarned = (message: string) => {
	throw new Error(message);
};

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
		experiments: { "m-writer-effort": "B" },
		passed: [{ harness: "claude", model: "claude-opus-5-5", effort: "high", reason: "logged-out" }],
	});
	expect(readRouting(env, "codex", "parent")).toBeNull();
	// A role alone is recorded without a routing, and one beside a routing with it.
	expect(readRole(env, "codex", "child")).toBeNull();
	for (const [session, role] of [
		["child", "coordinating"],
		["lone", "planning"],
	] as const) {
		const input = { command: `quest records route --role ${role}` };
		const answer = hook({ ...call, session_id: session, tool_input: input }, { ...deps, env, codex: true });
		expect(JSON.parse(answer).hookSpecificOutput.permissionDecision).toBe("allow");
		expect(readRole(env, "codex", session)).toBe(role);
	}
	expect(readRouting(env, "codex", "child")?.arm).toBe("B");
	expect(readRouting(env, "codex", "lone")).toBeNull();
	run(`${command} --role iterating`);
	expect(readRole(env, "codex", "child")).toBe("iterating");
	// The entry in either compact form, its harness the hook's own when unnamed.
	const entry = '{"harness":"codex","model":"gpt-6.3-astra","effort":"medium","routeCommand":"quest records route"}';
	for (const [session, flags] of [
		["bare", "--model gpt-6.3-astra --effort medium"],
		["entry", "--entry codex/gpt-6.3-astra/medium"],
		["json", `--json '${entry}'`],
	] as const) {
		const input = { command: `quest records route --size S ${flags}` };
		const answer = hook({ ...call, session_id: session, tool_input: input }, { ...deps, env, codex: true });
		expect(JSON.parse(answer).hookSpecificOutput.permissionDecision).toBe("allow");
		expect(readRouting(env, "codex", session)?.picked).toEqual({
			harness: "codex",
			model: "gpt-6.3-astra",
			effort: "medium",
		});
	}
	for (const invalid of [
		"--role boss",
		"--role planning --size M",
		"",
		"--size S --entry claude/claude-opus-5-6/medium",
		`--size S --json '${entry}'x`,
		`--size S --json '${entry}'\necho extra`,
		`--size S --json '${entry}' && echo extra`,
		`--size S --json "${entry}"`,
	])
		expect(JSON.parse(run(`quest records route ${invalid}`)).hookSpecificOutput.permissionDecision).toBe("deny");
	expect(readRole(env, "codex", "child")).toBe("iterating");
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
	expect(hook({ ...call, tool_input: { command: "git push origin refs/heads/a:refs/heads/a" } }, deps)).toBe("");
	expect(hook({ ...call, cwd: checkout(null) }, deps)).toBe("");
	expect(() => hook({ hook_event_name: "PreToolUse", cwd }, deps)).toThrow("tool_name");
});

test("PreToolUse gives a leading push its refspec in Claude Code and Codex, and Antigravity runs it as is", () => {
	const root = initRepository();
	writeFileSync(join(root, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	execFileSync("git", ["-C", root, "symbolic-ref", "HEAD", "refs/heads/a"]);
	const deps = sampled();
	const pushed = "git push origin refs/heads/a:refs/heads/a";
	const run = (command: string, codex = false) => {
		const tool_input = { command, description: "Push" };
		const call = { hook_event_name: "PreToolUse", cwd: root, session_id: "s1", tool_name: "Bash", tool_input };
		return JSON.parse(hook(call, { ...deps, codex })).hookSpecificOutput;
	};
	const updatedInput = { command: pushed, description: "Push" };
	// Claude Code keeps asking its own permission; Codex refuses a rewrite without an allow.
	expect(run("git push")).toEqual({ hookEventName: "PreToolUse", updatedInput });
	expect(run("git push", true)).toEqual({ hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput });
	expect(run("git push && quest records route").updatedInput.command).toBe(
		`${pushed} && quest records route --claude-session 's1'`,
	);
	expect(agyHook(agyInput(root, "run_command", { CommandLine: "git push" }))).toBe("");
	// On the default branch, every harness denies it until the user asks.
	execFileSync("git", ["-C", root, "symbolic-ref", "HEAD", "refs/heads/main"]);
	const reason = run("git push").permissionDecisionReason;
	expect(reason).toStartWith(RULES.base);
	expect(run("git push", true).permissionDecisionReason).toBe(reason);
	expect(agyDenial(agyHook(agyInput(root, "run_command", { CommandLine: "git push" })))).toBe(reason);
	expect(run(`${USER_ASKED} git push`).updatedInput.command).toBe(
		`${USER_ASKED} git push origin refs/heads/main:refs/heads/main`,
	);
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
		expect(ask(tool, ["(Recommended) Keep it", "Drop it"], extra)).toBe("");
	}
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

test("T3 delegation requires an explicit route remotely or from Antigravity in repositories with a quest tree", () => {
	const cwd = checkout(null);
	const root = dirname(dirname(cwd));
	const remote = { environmentId: "remote" };
	const route = { providerInstanceId: "antigravity", model: "gemini" };
	const agy = { ANTIGRAVITY_CONVERSATION_ID: "c1" };
	const reason = "Set both target.providerInstanceId and target.model when delegating remotely or from Antigravity.";
	const call = (args: Record<string, unknown>, env: NodeJS.ProcessEnv, denied: boolean) => {
		for (const [codex, tool_name] of [
			[false, "mcp__t3-code__delegate_task"],
			[true, "mcp__t3_code__delegate_task"],
		] as const) {
			const result = hook({ hook_event_name: "PreToolUse", cwd, tool_name, tool_input: args }, { env, codex });
			if (denied)
				expect(JSON.parse(result).hookSpecificOutput).toMatchObject({
					permissionDecision: "deny",
					permissionDecisionReason: reason,
				});
			else expect(result).toBe("");
		}
		const result = agyHook(
			agyInput(cwd, "call_mcp_tool", { ServerName: "t3-code", ToolName: "delegate_task", Arguments: args }),
			env,
		);
		if (denied) expect(agyDenial(result)).toBe(reason);
		else expect(result).toBe("");
	};
	writeFileSync(join(root, "AGENTS.md"), REFERENCE_LINE);
	call({ target: remote }, agy, false);
	rmSync(join(root, "AGENTS.md"));
	mkdirSync(join(root, "quest"));
	writeFileSync(join(root, "quest", "README.md"), "# Quests");
	call({}, {}, false);
	call({}, agy, true);
	call({ target: remote }, {}, true);
	call({ target: { ...remote, model: route.model } }, {}, true);
	call({ target: { ...remote, providerInstanceId: route.providerInstanceId } }, {}, true);
	call({ target: { ...remote, ...route } }, agy, false);
	call({ target: route }, agy, false);
	expect(
		agyHook(agyInput(cwd, "call_mcp_tool", { ServerName: "other", ToolName: "delegate_task", Arguments: {} }), agy),
	).toBe("");
	expect(
		agyHook(agyInput(cwd, "call_mcp_tool", { ServerName: "t3-code", ToolName: "task_status", Arguments: {} }), agy),
	).toBe("");
});

test("no harness delegates at max effort, locally or remotely, in a repository using Quest", () => {
	const cwd = checkout(REFERENCE_LINE);
	const root = dirname(dirname(cwd));
	const reason = "Never delegate at `max` effort; use a stronger model instead.";
	const route = { providerInstanceId: "p", model: "m" };
	const reasons = (target: Record<string, unknown>, at = cwd) => {
		const args = { target };
		const results = [
			hook({ hook_event_name: "PreToolUse", cwd: at, tool_name: "mcp__t3-code__delegate_task", tool_input: args }),
			hook(
				{ hook_event_name: "PreToolUse", cwd: at, tool_name: "mcp__t3_code__delegate_task", tool_input: args },
				{ env: {}, codex: true },
			),
		].map((result) =>
			result === "" ? null : (JSON.parse(result).hookSpecificOutput.permissionDecisionReason as string),
		);
		const agy = agyHook(
			agyInput(at, "call_mcp_tool", { ServerName: "t3-code", ToolName: "delegate_task", Arguments: args }),
			{ ANTIGRAVITY_CONVERSATION_ID: "c1" },
		);
		return [...results, agy === "" ? null : agyDenial(agy)];
	};
	const all = (value: string | null) => [value, value, value];
	const check = () => {
		for (const id of ["effort", "reasoningEffort", "thought_level"]) {
			for (const options of [
				{ [id]: "max" },
				[
					{ id: "fast", value: true },
					{ id, value: "max" },
				],
			]) {
				expect(reasons({ ...route, options })).toEqual(all(reason));
				expect(reasons({ ...route, environmentId: "remote", options })).toEqual(all(reason));
			}
			expect(reasons({ ...route, options: { [id]: "xhigh" } })).toEqual(all(null));
			expect(reasons({ ...route, options: [{ id, value: "xhigh" }] })).toEqual(all(null));
		}
		for (const options of [undefined, null, "max", [null, "max"], { label: "max" }])
			expect(reasons({ ...route, options })).toEqual(all(null));
	};
	check();
	// Either the reference line or a quest tree is enough; with neither, the call is left alone.
	rmSync(join(root, "quest"), { recursive: true });
	check();
	rmSync(join(root, "AGENTS.md"));
	expect(reasons({ ...route, options: { effort: "max" } })).toEqual(all(null));
	mkdirSync(join(root, "quest"));
	writeFileSync(join(root, "quest", "README.md"), "# Quests");
	check();
});

test("all PreToolUse hooks block per-job gh log downloads in Quest checkouts", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const blocked = [
		"gh run view --repo owner/repo --job 123 --log",
		'for id in 1 2; do gh run view --log-failed -j "$id"; done',
		'while read id; do (command gh run view --job="$id" --log); done',
		"sh -c 'gh -R owner/repo run view -j123 --log'",
		"env gh run view -vj123 --log=true",
		"gh run --job 123 view --log",
	];
	const allowed = [
		"gh run view 123 --log-failed",
		"gh run view --job 123",
		"gh run view --job 123 --log --help",
		"gh run view --job 123 --log=false",
		"gh run view --job 123 && gh run view 456 --log",
		`${USER_ASKED} sh -c 'gh run view -j 123 --log'`,
	];
	for (const command of [...blocked, ...allowed]) {
		const expected = blocked.includes(command) ? RULES.ghJobLogs : "";
		const call = {
			hook_event_name: "PreToolUse",
			cwd,
			tool_name: "Bash",
			tool_input: { command },
		};
		for (const codex of [false, true]) {
			const result = hook(call, { ...deps, codex });
			expect(result && JSON.parse(result).hookSpecificOutput.permissionDecisionReason, command).toBe(expected);
		}
		const agy = agyHook(agyInput(cwd, "run_command", { CommandLine: command }));
		expect(agy && agyDenial(agy), command).toBe(expected);
	}
});

test("PreToolUse denies a gh body file that ignores redirected stdin, across hosts", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const heredoc = "<<'EOF'\nbody\nEOF";
	const blocked = [
		`gh pr edit 21 --body-file /tmp/prbody ${heredoc}`,
		`gh pr create --title "-F x" --body-file="$TMPDIR/body.md" ${heredoc}`,
		`gh issue comment 3 -F body.md ${heredoc}`,
		`gh -R owner/repo issue create -Fbody.md ${heredoc}`,
		`gh pr create -dF body.md ${heredoc}`,
		"gh pr review 3 -c -F body.md <<< text",
		"gh pr comment 3 -F old.md < new.md",
		`gh pr edit 3 -F - --body-file body.md ${heredoc}`,
		`cd repo && url=$(gh pr create -F 'my body.md' ${heredoc}\n)`,
		`sh -c "gh pr edit 3 -F body.md < new.md"`,
	];
	const allowed = [
		`gh pr edit 21 --body-file - ${heredoc}`,
		`gh pr edit 21 --body-file=- ${heredoc}`,
		`gh pr edit 21 -F- ${heredoc}`,
		`gh pr edit 21 -F /dev/stdin ${heredoc}`,
		"gh pr edit 21 --body-file /tmp/pr-21.md",
		"xargs -n1 gh issue comment -F body.md < issues.txt",
		"gh pr edit 21 --body-file /tmp/pr-21.md < /dev/null",
		"gh pr edit 21 --body-file /tmp/pr-21.md > out 2>&1",
		`cat > /tmp/pr-21.md ${heredoc}\ngh pr edit 21 --body-file /tmp/pr-21.md`,
		`gh pr create --body-file body.md --title "$(cat ${heredoc}\n)"`,
		`gh pr create --title "-F x" --body-file - ${heredoc}`,
		`gh api repos/owner/repo/pulls -F draft=true --input - ${heredoc}`,
		`gh workflow run pr -F key=value --json ${heredoc}`,
	];
	for (const command of [...blocked, ...allowed]) {
		const expected = blocked.includes(command) ? RULES.ghBodyFile : "";
		const call = { hook_event_name: "PreToolUse", cwd, tool_name: "Bash", tool_input: { command } };
		for (const codex of [false, true]) {
			const result = hook(call, { ...deps, codex });
			expect(result && JSON.parse(result).hookSpecificOutput.permissionDecisionReason, command).toBe(expected);
		}
		const agy = agyHook(agyInput(cwd, "run_command", { CommandLine: command }));
		expect(agy && agyDenial(agy), command).toBe(expected);
	}
});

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
		"quest gate admit &",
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

test("PreToolUse checks a command that reaches into a Quest repository from outside one, in every harness", () => {
	const quest = checkout(`${REFERENCE_LINE}\n`).replaceAll("\\", "/");
	const other = checkout(null).replaceAll("\\", "/");
	const cwd = checkout(null);
	const env = sampled().env;
	const savedHome = process.env.HOME;
	onTestEnd(async () => {
		if (savedHome === undefined) delete process.env.HOME;
		else process.env.HOME = savedHome;
	});
	process.env.HOME = dirname(quest);
	const spawned = spyOn(sysGit, "git");
	const denials = (command: string, args: Record<string, unknown> = {}) => {
		const call = { hook_event_name: "PreToolUse", cwd, session_id: "s1", tool_name: "Bash", tool_input: { command } };
		const agy = agyHook(agyInput(cwd, "run_command", { CommandLine: command, ...args }), env);
		return {
			claude: hook(call, { env }).includes('"deny"'),
			codex: hook(call, { env, codex: true }).includes('"deny"'),
			agy: agy !== "" && agyDenial(agy) !== "",
		};
	};
	const all = (denied: boolean) => ({ claude: denied, codex: denied, agy: denied });
	for (const command of [
		`git -C ${quest} rebase main`,
		`git -C ${dirname(quest)} -C deep rebase main`,
		`cd ${quest} && git rebase main`,
		`cd -P "${quest}" && git status && git rebase main`,
		`cd ${dirname(quest)} && cd deep && git rebase main`,
		`cd ${quest} && (cd ${other} && ls); git rebase main`,
		"cd ~/deep && git rebase main",
		"cd && git rebase main",
		`bash -c "cd ${quest} && git rebase main"`,
		`cd ${quest} && bash -c "git rebase main"`,
		`cd ${quest} && gh run view 1 --job 2 --log`,
		`cd ${quest} && quest gate pkill node`,
		`quest --root ${quest} check && pkill node`,
		`quest --root=${quest} check && pkill node`,
		...(process.platform === "win32"
			? [`cd ${quest.replace(/^([a-z]):/i, (_, drive: string) => `/${drive.toLowerCase()}`)} && git rebase main`]
			: []),
	])
		expect([command, denials(command)]).toEqual([command, all(true)]);
	for (const command of [
		"git rebase main",
		`git -C ${other} rebase main`,
		`cd ${other} && git push --force origin a`,
		`quest --root ${other} check && pkill node`,
		"cd $repo && git rebase main",
		// Nothing here runs git, gh, or quest.
		`cd ${quest} && pkill node`,
		`cd ${quest} && git status`,
		`echo "git -C ${quest}"; git rebase main`,
	])
		expect([command, denials(command)]).toEqual([command, all(false)]);
	// Antigravity's call can start in a directory of its own.
	expect(denials("git rebase main", { Cwd: quest })).toEqual({ claude: false, codex: false, agy: true });
	expect(spawned).not.toHaveBeenCalled();
});

test("PreToolUse judges a push from outside a Quest repository by the default branch of the one it reaches", () => {
	const quest = initRepository();
	writeFileSync(join(quest, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	execFileSync("git", ["-C", quest, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);
	const cwd = checkout(null);
	const at = quest.replaceAll("\\", "/");
	for (const [branch, denied] of [
		["trunk", true],
		["topic", false],
	] as const)
		for (const enter of [`cd ${at} && git commit -am x`, `cd -P ${at}`, `cd ${at}`]) {
			const command = `${enter} && git push origin HEAD:refs/heads/${branch}`;
			const call = { hook_event_name: "PreToolUse", cwd, session_id: "s1", tool_name: "Bash", tool_input: { command } };
			expect([command, hook(call, sampled()).includes('"deny"')]).toEqual([command, denied]);
			expect([command, agyHook(agyInput(cwd, "run_command", { CommandLine: command })) !== ""]).toEqual([
				command,
				denied,
			]);
		}
});

test("Antigravity's PreToolUse checks its question dialogs", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const call = (name: string, args: Record<string, unknown>) => agyHook(agyInput(cwd, name, args));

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
	failed(agyInput(cwd, "ask_question", { Question: "Which?" }), "ask_question has no questions argument");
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

test("PostToolUse events, which an older setup installed, print nothing and write nothing", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const deps = sampled();
	const call = { cwd, session_id: "s1", tool_use_id: "t1", tool_name: "Bash", tool_input: { command: "ls" } };
	for (const event of ["PostToolUse", "PostToolUseFailure"])
		expect(hook({ ...call, hook_event_name: event, tool_response: { exitCode: 1 } }, deps)).toBe("");
	expect(readdirSync(deps.env.XDG_STATE_HOME)).toEqual([]);
	for (const entries of [CLAUDE_HOOKS, CODEX_HOOKS])
		expect(entries.map((entry) => entry.event)).not.toContain("PostToolUse");
});

/** A background task as Claude Code lists it in a Stop hook's input. */
const shell = (id: string, command: string) => ({ id, type: "shell", status: "running", description: id, command });

test.each([
	["Stop", "transcript_path"],
	["SubagentStop", "agent_transcript_path"],
])("%s refuses while a gated command or wait the agent started runs in the background", (event, key) => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const transcript = join(tempDir(), "agent.jsonl");
	writeFileSync(
		transcript,
		["b1", "b4", "b5", "b7", "b8", "b9", "b10", "c1", "c2", "c3", "c4", "c6"]
			.map((id) => `{"content":"Command running in background with ID: ${id}. Output is being written to: x"}\n`)
			.join(""),
	);
	const gate = shell("b1", "cd repo && quest gate just test > .tmp/test.log 2>&1");
	const admit = shell("b4", "quest gate --root . admit");
	const wait = shell("b5", "bun run --silent quest wait 806 --since 2026-11-21T00:00:00Z");
	// The global --root, in each spelling, still names the command.
	const rooted = shell("b9", "quest --root .worktrees/a --root='a b' --root a\\ b wait 807");
	const nested = shell("c2", "cd x && bash -c '/nix/store/q/bin/quest gate quest wait 808'");
	const loop = shell("c3", 'for target in check test; do quest gate just "$target"; done');
	const escaped = shell("c4", "/bin/bash -lc 'quest gate -- admit'");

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
			// Another agent's gate.
			shell("b2", 'quest --root "a b" gate just check'),

			// This agent's commands that it need not block on.
			shell("b3", "npm run dev"),
			admit,
			wait,
			shell("b7", "quest gate admit"),
			shell("b8", "quest waiting"),
			shell("b10", "bun run --silent quest wait --decisions"),
			rooted,
			// A quoted argument runs nothing.
			shell("c1", "tail -F .tmp/a.log | grep 'quest wait 806'"),
			nested,
			loop,
			escaped,
			pinned,
			{ id: "a1", type: "subagent", status: "running", description: "review" },
		],
	};
	// A user's own state, so a flush's failure on this host is never said here; this checkout has no origin.
	// No CLAUDE_CODE_ENTRYPOINT, as an Agent SDK session, so waits hold its Stop too.
	const deps = sampled();
	const output = JSON.parse(hook(stop, deps));
	expect(output.decision).toBe("block");
	expect(output.reason.split("\n").filter((line: string) => line.startsWith("- "))).toEqual([
		`- ${gate.command}`,
		`- ${wait.command}`,
		`- ${rooted.command}`,
		`- ${nested.command}`,
		`- ${loop.command}`,
		`- ${escaped.command}`,
		`- ${pinned.command}`,
	]);
	// Without a transcript, every running gate counts as the agent's, but no wait does.
	const unowned = JSON.parse(hook({ ...stop, [key]: "" }, deps)).reason;
	expect(unowned).toContain("just check");
	expect(unowned).toContain(nested.command);
	expect(unowned).toContain(loop.command);
	expect(unowned).toContain(pinned.command);
	for (const task of [admit, wait, rooted]) expect(unowned).not.toContain(task.command);
	const gates = new Set(["b1", "b2", "c2", "c3", "c4", "c6"]);
	const ungated = { ...stop, background_tasks: stop.background_tasks.filter((task) => !gates.has(task.id)) };
	expect(hook({ ...ungated, [key]: "" }, deps)).toBe("");
	// A running wait alone still holds the agent that started it.
	expect(JSON.parse(hook(ungated, deps)).reason).toContain(wait.command);
	// It lets the turn end once they end, and outside a repository that uses Quest.
	const owned = new Set(["b1", "b5", "b9", "c2", "c3", "c4", "c6"]);
	expect(hook({ ...stop, background_tasks: stop.background_tasks.filter((task) => !owned.has(task.id)) }, deps)).toBe(
		"",
	);
	expect(hook({ ...stop, cwd: checkout(null) }, deps)).toBe("");
	expect(() => hook({ hook_event_name: event, cwd }, deps)).toThrow("background_tasks");
	// Print mode holds like any unattended session.
	const entry = (CLAUDE_CODE_ENTRYPOINT: string) => ({ ...deps, env: { ...deps.env, CLAUDE_CODE_ENTRYPOINT } });
	expect(JSON.parse(hook(ungated, entry("sdk-cli"))).reason).toContain(wait.command);
	expect(JSON.parse(hook(stop, entry("sdk-cli"))).reason).toContain(gate.command);
	for (const attended of ["cli", "t3-code"].map(entry)) {
		// A subagent's background commands stop when it ends, even in an attended session.
		if (event === "SubagentStop") {
			const held = JSON.parse(hook(stop, attended)).reason;
			expect(held).toContain(gate.command);
			expect(held).toContain(wait.command);
			continue;
		}
		// An attended session's Stop ends on long gates and waits, since the harness wakes it when each ends.
		expect(hook(stop, attended)).toBe("");
		expect(hook({ ...stop, [key]: "" }, attended)).toBe("");
	}
});

test("PreToolUse adds no context to reads and edits an older setup still sends it", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	writeFileSync(join(cwd, "lib.rs"), "");
	for (const [tool_name, tool_input] of [
		["Read", { file_path: join(cwd, "lib.rs") }],
		["Edit", { file_path: "/tmp/x.rs", old_string: "a", new_string: `b ${EM_DASH}` }],
		["apply_patch", { command: "*** Begin Patch\n*** Add File: /tmp/x.ts\n+x\n*** End Patch" }],
	] as const)
		expect(
			hook(
				{ hook_event_name: "PreToolUse", cwd, session_id: "s1", tool_use_id: "t1", tool_name, tool_input },
				sampled(),
			),
		).toBe("");
});

test("hook refuses malformed input and events it does not handle", () => {
	expect(() => hook({ cwd: "/" })).toThrow("hook_event_name");
	expect(() => hook({ hook_event_name: "Notification", cwd: "/" })).toThrow("quest setup");
});

test("quest context prints the rules for a hookless harness, lists its packs, and prints them by name", () => {
	const root = tempDir();
	expect(run("--root", root, "context").stdout).toBe(`${CONTEXT}\n${CHECKED_CONTEXT}`);
	const list = run("--root", root, "context", "--list").stdout;
	expect(list).toContain("pr - Pull request hygiene");
	expect(list).toContain("rust - Rust crate conventions");
	expect(run("--root", root, "context", "Rust", "perf").stdout).toBe(contextPacks(["perf", "rust"]));
	expect(run("--root", root, "context", "pr").stdout).toStartWith("## PR hygiene\n");
	const missing = run("--root", root, "context", "nope");
	expect(missing.code).toBe(2);
	expect(missing.stderr).toContain("no context pack named nope");
	expect(run("--root", root, "context", "--list", "rust").stderr).toContain("--list takes no names");
});

test("Stop hook emits a rotation notice when the session is cached as runaway and ignores stale or other sessions", () => {
	const dir = tempDir();
	const env = { HOME: dir, XDG_STATE_HOME: join(dir, "state") };
	const cwd = initRepository();
	writeFileSync(join(cwd, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	const transcript = join(dir, "rollout.jsonl");
	writeFileSync(transcript, "");
	const stop = {
		hook_event_name: "Stop",
		cwd,
		session_id: "sess-runaway",
		transcript_path: transcript,
		turn_id: "t1",
	};

	// Uncached: no rotation notice.
	expect(hook(stop, { env, codex: true })).toBe("");
	const pre = {
		hook_event_name: "PreToolUse",
		cwd,
		session_id: "sess-runaway",
		tool_name: "Bash",
		tool_input: { command: "echo hi" },
	};
	expect(hook(pre, { env, codex: true })).toBe("");

	// Cached fresh: delivers the notice to the model (PreToolUse + resumed SessionStart additionalContext)
	// and to the human (Stop systemMessage), and never to another session.
	cacheRunawaySessions(env, { count: 1, sessions: [{ harness: "codex", session: "sess-runaway" }] });
	const warned = JSON.parse(hook(stop, { env, codex: true })) as { systemMessage: string };
	expect(warned.systemMessage).toContain(RUNAWAY_ROTATION_NOTICE);
	expect(hook({ ...stop, session_id: "sess-other" }, { env, codex: true })).toBe("");
	const preWarned = JSON.parse(hook(pre, { env, codex: true })) as {
		hookSpecificOutput: { hookEventName: string; additionalContext: string };
	};
	expect(preWarned.hookSpecificOutput).toEqual({
		hookEventName: "PreToolUse",
		additionalContext: RUNAWAY_ROTATION_NOTICE,
	});
	expect(hook({ ...pre, session_id: "sess-other" }, { env, codex: true })).toBe("");
	const resumed = JSON.parse(
		hook({ hook_event_name: "SessionStart", cwd, session_id: "sess-runaway", source: "resume" }, { env, codex: true }),
	) as { hookSpecificOutput: { additionalContext: string } };
	expect(resumed.hookSpecificOutput.additionalContext).toContain(RUNAWAY_ROTATION_NOTICE);

	// Stale cache (>2h old): ignored.
	cacheRunawaySessions(
		env,
		{ count: 1, sessions: [{ harness: "codex", session: "sess-runaway" }] },
		Date.now() - 3 * 60 * 60_000,
	);
	expect(hook(stop, { env, codex: true })).toBe("");
	expect(hook(pre, { env, codex: true })).toBe("");
});

test("a compaction asks only the coordinator that owns the loop to rotate, and tells an attending user how", async () => {
	const dir = tempDir();
	const env = { HOME: dir, XDG_STATE_HOME: join(dir, "state") };
	const cwd = initRepository();
	writeFileSync(join(cwd, "AGENTS.md"), `${REFERENCE_LINE}\n`);
	const transcript = join(dir, "session.jsonl");
	writeFileSync(transcript, "");
	const loop = { command: "/quest-yolo m0", delegates: [], decisions: [], picks: [], afk: null, retries: {} };
	const base = { cwd, transcript_path: transcript };
	const start = (session_id: string, source: string, extra: object = {}, packs = false) => {
		const text = hook({ ...base, hook_event_name: "SessionStart", session_id, source, ...extra }, { env, packs });
		return text === "" ? "" : (JSON.parse(text).hookSpecificOutput.additionalContext as string);
	};
	/** With null tasks, a harness that lists none, as Codex. */
	const stop = (tasks: object[] | null = [], entry = "cli") => {
		const input = {
			...base,
			hook_event_name: "Stop",
			session_id: "lead",
			...(tasks ? { background_tasks: tasks } : { turn_id: "t" }),
		};
		return hook(input, { env: { ...env, CLAUDE_CODE_ENTRYPOINT: entry } });
	};
	const lead = { harness: "claude", session: "lead", pid: null };
	await saveLoop(cwd, lead, loop);

	// Only a compaction of the session itself counts, once however many hooks its start runs.
	expect(start("lead", "resume")).not.toContain("has compacted");
	start("lead", "compact", { agent_id: "child" });
	start("lead", "compact", {}, true);
	expect(stop()).toBe("");
	expect(start("lead", "compact")).toContain(compactedNotice(1));
	expect(start("lead", "resume")).toContain(compactedNotice(1));
	expect(start("worker", "compact")).not.toContain("has compacted");

	expect(JSON.parse(stop()).systemMessage).toBe(resumeNotice("compacted once", "/quest-yolo resume"));
	const task = (command: string) => [{ id: "t1", type: "shell", command }];
	expect(JSON.parse(stop(task("quest wait --decisions"))).systemMessage).toContain("/quest-yolo resume");
	expect(stop(task("quest merge 1 --land abc"))).toBe("");
	expect(stop([], "sdk-cli")).toBe("");
	expect(stop(null)).toBe("");
	const delegates = [{ thread: "t1", environment: null, target: "quest/m0/a.md" }];
	for (const busy of [{ afk: "2026-12-24T00:00:00Z" }, { delegates }]) {
		await saveLoop(cwd, lead, { ...loop, ...busy });
		expect(stop()).toBe("");
	}
	// Handed off, it is the fresh session's to continue, not the user's.
	await saveLoop(cwd, lead, loop, { handOff: true });
	expect(stop()).toBe("");

	// One that never compacted is told once it runs past its budget.
	const long = { harness: "claude", session: "long", pid: null };
	await takeLoop(cwd, lead);
	await clearLoop(cwd, lead);
	await saveLoop(cwd, long, loop);
	const ended = () =>
		hook(
			{ ...base, hook_event_name: "Stop", session_id: "long", background_tasks: [] },
			{ env: { ...env, CLAUDE_CODE_ENTRYPOINT: "cli" } },
		);
	expect(ended()).toBe("");
	for (let round = 2; round <= 25; round++) await saveLoop(cwd, long, loop);
	expect(JSON.parse(ended()).systemMessage).toBe(
		resumeNotice("run its loop for 0 minutes, 25 rounds", "/quest-yolo resume"),
	);

	// A checkpoint that cannot be read is reported, and the rules still load.
	writeFileSync(join(cwd, ".git", "quest", "loop.json"), "{");
	const broken = JSON.parse(
		hook({ ...base, hook_event_name: "SessionStart", session_id: "lead", source: "compact" }, { env }),
	);
	expect(broken.hookSpecificOutput.additionalContext).toContain(CONTEXT);
	expect(broken.systemMessage).toContain("cannot tell whether this coordinator should rotate");
});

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

	expect(await staleRelease(env, github("v0.10.0"), "0.9.1")).toContain(
		"quest 0.9.1 is older than the latest release, v0.10.0",
	);
	expect(cachedStale(env, "0.9.1")).toContain("quest upgrade");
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
