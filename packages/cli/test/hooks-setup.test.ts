// The settings and hook entries `quest setup` writes for each harness.

import { afterEach, expect, mock, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REFERENCE_LINE } from "@kixel-ai/quest-core/init";
import { AGY_HOOK_COMMAND, AGY_HOOK_NAME, AGY_HOOKS } from "../src/quest/hooks/agy";
import { BASH_MAX_TIMEOUT_MS, CLAUDE_ENV, CLAUDE_HOOKS, settingsPath } from "../src/quest/hooks/claude";
import { CODEX_HOOK_COMMAND, CODEX_HOOKS } from "../src/quest/hooks/codex";
import { hookState, setup, targets } from "../src/quest/hooks/settings";
import { CONTEXT_LIMIT, HOOK_COMMAND } from "../src/quest/hooks/shared";
import type { Target } from "../src/quest/hooks/types";
import { RULES } from "../src/quest/rules";
import { readRole } from "../src/review/routing";
import { tempDir } from "./fixture";
import { agyInput, checkout, claude } from "./hooks-fixture";

afterEach(() => {
	mock.restore();
});
const ours = { type: "command", command: HOOK_COMMAND };
const codexOurs = { type: "command", command: CODEX_HOOK_COMMAND };
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

test("settings live in CLAUDE_CONFIG_DIR when set, else ~/.claude", () => {
	expect(settingsPath({ CLAUDE_CONFIG_DIR: "/profiles/work" })).toBe(join("/profiles/work", "settings.json"));
	expect(settingsPath({ HOME: "/home/user", USERPROFILE: "/home/user" })).toBe(
		join("/home/user", ".claude", "settings.json"),
	);
});

test("setup detects Claude Code on PATH or by an existing profile", () => {
	const home = tempDir();
	const env = { HOME: home, USERPROFILE: home };
	expect(targets(env)).toEqual([]);
	const bin = tempDir();
	writeFileSync(join(bin, process.platform === "win32" ? "claude.exe" : "claude"), "", { mode: 0o755 });
	expect(targets({ ...env, PATH: bin }).map((target) => target.kind)).toEqual(["claude"]);
	mkdirSync(join(home, ".claude"));
	expect(targets(env).map((target) => target.path)).toEqual([settingsPath(env)]);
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
	expect(settings.hooks.SubagentStart).toEqual([{ hooks: [ours] }]);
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
				SessionStart: [
					{ matcher: "startup", hooks: [ours] },
					{ matcher: "startup", hooks: [{ type: "command", command: "quest hook --packs" }] },
				],
				PreToolUse: [{ matcher: "Bash", hooks: [theirs, ours] }],
			},
		}),
	);
	expect(setup(claude(path))).toContain(`${path}: installed Quest's hooks`);
	const settings = read(path);
	expect(settings.hooks.PreToolUse).toEqual([
		{ matcher: "Bash", hooks: [theirs] },
		{ matcher: "Bash|PowerShell|AskUserQuestion|mcp__t3-code__delegate_task", hooks: [ours] },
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
	expect(settings.hooks.PreToolUse).toEqual([
		{ matcher: "Bash|request_user_input|request_user_input_async|mcp__t3_code__delegate_task", hooks: [codexOurs] },
	]);
	expect(settings.hooks.SessionStart).toEqual([
		{ matcher: CODEX_HOOKS[0]!.matcher, hooks: [{ ...codexOurs, additionalContextLimit: CONTEXT_LIMIT }] },
	]);
	for (const event of ["Stop", "SubagentStop", "SessionEnd"])
		expect(settings.hooks[event]).toEqual([{ hooks: [codexOurs] }]);
	expect(setup(codex)).toEqual([]);
	// The command an earlier version installed is replaced, not run beside the new one.
	writeFileSync(path, JSON.stringify(settings).replaceAll(CODEX_HOOK_COMMAND, "quest hook --codex"));
	expect(hookState(codex)).toBe("drifted");
	expect(setup(codex)).toEqual([`${path}: installed Quest's hooks`]);
	expect(read(path)).toEqual(settings);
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
	// So is one running the command an earlier version installed.
	const legacy = JSON.stringify({ [AGY_HOOK_NAME]: installed, ...theirs }).replaceAll(
		AGY_HOOK_COMMAND,
		"quest hook --agy",
	);
	writeFileSync(path, legacy);
	expect(hookState(agy)).toBe("drifted");
	expect(setup(agy)).toEqual([`${path}: installed Quest's hooks`]);
	expect(read(path)).toEqual({ [AGY_HOOK_NAME]: installed, ...theirs });
	expect(hookState(agy)).toBe("current");
	writeFileSync(path, legacy);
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

test("setup configures Antigravity independently of other agents where its config directory exists", () => {
	const home = tempDir();
	const env = { HOME: home, USERPROFILE: home };
	expect(targets(env)).toEqual([]);
	mkdirSync(join(home, ".gemini", "config"), { recursive: true });
	expect(targets(env).map((target) => [target.kind, target.path])).toEqual([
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

test("quest hook --harness agy prints nothing to let a call through, since Antigravity denies on an empty object", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const hookRun = (command: string, ...flags: string[]) =>
		spawnSync(process.execPath, ["--no-env-file", "packages/cli/src/bin.ts", "hook", ...flags], {
			input: agyInput(cwd, "run_command", { CommandLine: command }),
			encoding: "utf8",
		});
	// Hooks an earlier setup installed still run --agy.
	for (const flags of [["--harness", "agy"], ["--agy"]]) {
		const allowed = hookRun("ls", ...flags);
		expect([allowed.status, allowed.stdout, allowed.stderr]).toEqual([0, "", ""]);
		const denied = hookRun("pkill node", ...flags);
		expect(denied.status).toBe(0);
		expect(JSON.parse(denied.stdout)).toEqual({ decision: "deny", reason: RULES.pkill });
	}
	for (const flags of [
		["--agy", "--codex"],
		["--agy", "--harness", "agy"],
		["--codex", "--harness", "claude"],
		["--harness", "codex", "--packs"],
		["--codex", "--packs"],
		["--harness", "gemini"],
	])
		expect([flags, hookRun("ls", ...flags).status]).toEqual([flags, 2]);
});

test("quest hook takes Codex's events by --harness codex or the older --codex, and Claude Code's by default", () => {
	const cwd = checkout(`${REFERENCE_LINE}\n`);
	const input = {
		hook_event_name: "PreToolUse",
		cwd,
		session_id: "s1",
		tool_use_id: "t1",
		tool_name: "Bash",
		tool_input: { command: "quest records route --role coordinating --harness codex" },
	};
	const hookRun = (...flags: string[]) => {
		const env = { ...process.env, XDG_STATE_HOME: tempDir() };
		const run = spawnSync(process.execPath, ["--no-env-file", "packages/cli/src/bin.ts", "hook", ...flags], {
			input: JSON.stringify(input),
			encoding: "utf8",
			env,
		});
		return [run.status, readRole(env, "codex", "s1")];
	};
	// Only Codex's hook saves the role itself.
	expect(hookRun("--harness", "codex")).toEqual([0, "coordinating"]);
	expect(hookRun("--codex")).toEqual([0, "coordinating"]);
	expect(hookRun()).toEqual([0, null]);
	expect(hookRun("--harness", "claude")).toEqual([0, null]);
});
