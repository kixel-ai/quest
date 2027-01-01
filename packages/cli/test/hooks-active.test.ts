// Whether the agent calling `quest context` is confirmed to run Quest's hooks.

import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hooksActive } from "../src/quest/hooks/active";
import { AGY_HOOKS } from "../src/quest/hooks/agy";
import { CODEX_HOOK_COMMAND, CODEX_HOOKS } from "../src/quest/hooks/codex";
import { setup } from "../src/quest/hooks/settings";
import { agentProcesses } from "../src/sys/session";
import { tempDir } from "./fixture";
import { claude } from "./hooks-fixture";

/** A home whose agents all have Quest's hooks, and one T3 Code Antigravity profile that has none. */
function host() {
	const home = tempDir();
	const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, CLAUDE_PID: "50", PATH: "" };
	const profile = join(home, ".t3", "userdata", "providers", "antigravity", "p1");
	const agyHooks = (dir: string) => ({
		kind: "agy" as const,
		name: "Antigravity",
		path: join(dir, "config", "hooks.json"),
		hooks: AGY_HOOKS,
	});
	const codexPath = join(home, ".codex", "hooks.json");
	for (const dir of [".claude", ".codex", ".gemini/config"]) mkdirSync(join(home, dir), { recursive: true });
	mkdirSync(join(profile, "config"), { recursive: true });
	setup(claude(join(home, ".claude", "settings.json")));
	setup({ kind: "codex", name: "Codex", path: codexPath, hooks: CODEX_HOOKS });
	setup(agyHooks(join(home, ".gemini")));
	const root = tempDir();
	const list = (trustStatus: string) => async () =>
		CODEX_HOOKS.map(({ event }, i) => ({
			key: String(i),
			eventName: event,
			command: CODEX_HOOK_COMMAND,
			sourcePath: codexPath,
			source: "user",
			enabled: true,
			currentHash: "",
			trustStatus,
		}));
	/** Whether the hooks are active for a command under `above`, nearest first. */
	const active = (above: { pid: number; command: string[] }[], extra: NodeJS.ProcessEnv = {}, trust = "trusted") => {
		const all = { ...env, ...extra };
		return hooksActive(all, root, { agents: agentProcesses(all, above), list: list(trust) });
	};
	return { home, root, profile, active, install: (dir: string) => setup(agyHooks(dir)) };
}

const claudeCode = (...args: string[]) => ({ pid: 50, command: ["claude", ...args] });
const codex = (...args: string[]) => ({ pid: 60, command: ["/opt/bin/codex", ...args] });
const agy = (...args: string[]) => ({ pid: 70, command: ["/opt/bin/agy", ...args] });

test("a T3 Code Antigravity session's hooks are its profile's, never the home directory's", async () => {
	const { home, profile, active, install } = host();
	const t3 = { T3CODE_THREAD_ID: "t" };
	expect(await active([agy()])).toBe(true);
	expect(await active([agy("acp", "--gemini-dir", profile)], t3)).toBe(false);
	expect(await active([agy("acp")], t3)).toBe(false);
	expect(await active([agy("acp", "--gemini-dir", "p1")])).toBe(false);
	install(profile);
	expect(await active([agy("acp", "--gemini-dir", profile)], t3)).toBe(true);
	expect(await active([agy("acp", `--gemini-dir=${profile}`)], t3)).toBe(true);
	writeFileSync(join(home, ".gemini", "config", "hooks.json"), "{");
	expect(await active([agy()])).toBe(false);
});

test("the nearest agent decides, whatever session it inherits, and no agent confirms nothing", async () => {
	const { home, active } = host();
	writeFileSync(join(home, ".gemini", "config", "hooks.json"), "{}");
	const named = { ANTIGRAVITY_CONVERSATION_ID: "a", CLAUDE_CODE_SESSION_ID: "c" };
	expect(await active([codex("exec"), agy()], named)).toBe(true);
	expect(await active([agy(), codex("exec")], named)).toBe(false);
	expect(await active([agy(), claudeCode()], named)).toBe(false);
	expect(await active([{ pid: 90, command: ["/bin/bash"] }], named)).toBe(false);
});

test("Codex's hooks count only once Codex trusts them", async () => {
	const { active } = host();
	expect(await active([codex("app-server")])).toBe(true);
	expect(await active([codex("app-server")], {}, "untrusted")).toBe(false);
	expect(await active([codex("exec", "--ignore-user-config")])).toBe(false);
	expect(await active([codex("--disable", "hooks")])).toBe(false);
	expect(await active([codex()], { CODEX_HOME: tempDir() })).toBe(false);
});

test("Claude Code's hooks count unless its flags or settings turn them off", async () => {
	const { root, active } = host();
	expect(await active([claudeCode()])).toBe(true);
	expect(await active([claudeCode("--setting-sources=user,project", "--settings", '{"a":1}')])).toBe(true);
	for (const args of [
		["--bare"],
		["--safe-mode"],
		["--setting-sources", ""],
		["--setting-sources=project"],
		["--settings", "/tmp/settings.json"],
		["--settings", '{"disableAllHooks":true}'],
	])
		expect(await active([claudeCode(...args)])).toBe(false);
	expect(await active([claudeCode()], { CLAUDE_CONFIG_DIR: tempDir() })).toBe(false);
	const local = join(root, ".claude", "settings.local.json");
	mkdirSync(dirname(local));
	writeFileSync(local, '{"disableAllHooks":true}');
	expect(await active([claudeCode()])).toBe(false);
});
