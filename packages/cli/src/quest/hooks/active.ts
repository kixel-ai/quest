// Whether the agent running a command has Quest's hooks checking its calls, so `quest context` can leave out the rules
// they enforce. Anything that cannot be confirmed counts as unhooked: a repeated rule costs tokens, a missing one breaks.

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { type AgentProcess, agentProcesses } from "../../sys/session";
import { codexHooks, type ListedHook, listHooks } from "../codex-hooks";
import { AGY_HOOKS } from "./agy";
import { hookState, targets } from "./settings";
import { home, isObject } from "./shared";

/** What `hooksActive` reads from the host, for tests to replace. */
interface ActiveDependencies {
	/** The agents this command runs under, nearest first. */
	agents?: AgentProcess[];
	/** Codex's `hooks/list`. */
	list?: () => Promise<ListedHook[]>;
}

/**
 * Whether the agent nearest above this process runs the hooks this `quest` installs, from the one settings file that
 * agent reads, for calls in the checkout at `root`.
 */
export async function hooksActive(
	env: NodeJS.ProcessEnv,
	root: string,
	{ agents = agentProcesses(env), list = () => listHooks(env, root) }: ActiveDependencies = {},
): Promise<boolean> {
	// The nearest process alone: an agent another one started inherits its variables, but not its hooks.
	const agent = agents[0];
	if (agent === undefined) return false;
	try {
		switch (agent.harness) {
			case "claude":
				return claudeActive(env, root, agent.command);
			case "codex": {
				// Flags that drop the user's config or its hooks, which Codex's own list would not show.
				if (agent.command.some((arg) => /hooks|^--ignore-user-config$/.test(arg))) return false;
				const target = targets(env).find((each) => each.kind === "codex");
				// Codex silently skips hooks it does not trust, so the file alone confirms nothing.
				return target !== undefined && (await codexHooks(target, list)).kind === "trusted";
			}
			case "agy": {
				const dir = agyDirectory(env, agent.command);
				if (dir === null) return false;
				const path = join(dir, "config", "hooks.json");
				return hookState({ kind: "agy", name: "Antigravity", path, hooks: AGY_HOOKS }) === "current";
			}
		}
	} catch {
		// Malformed or unreadable settings confirm no hook.
		return false;
	}
}

/** Whether Claude Code, started as `command`, loads the user's hooks and nothing it reads turns hooks off. */
function claudeActive(env: NodeJS.ProcessEnv, root: string, command: string[]): boolean {
	const sources = flag(command, "--setting-sources");
	const settings = flag(command, "--settings");
	if (command.includes("--bare") || command.includes("--safe-mode")) return false;
	if (sources !== undefined && !sources.split(",").includes("user")) return false;
	// A settings file's content is not in the command line, as inline JSON's is.
	if (settings !== undefined && !settings.startsWith("{")) return false;
	if (command.some((arg) => arg.includes("disableAllHooks"))) return false;
	const target = targets(env).find((each) => each.kind === "claude");
	if (target === undefined || hookState(target) !== "current") return false;
	const project = ["settings.json", "settings.local.json"].map((name) => join(root, ".claude", name));
	return ![target.path, ...project].some((path) => {
		if (!existsSync(path)) return false;
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		return !isObject(value) || (value.disableAllHooks !== undefined && value.disableAllHooks !== false);
	});
}

/**
 * The directory Antigravity, started as `command`, reads its config from, or null when unknown. T3 Code names a
 * profile's with `--gemini-dir`, so a session of its that shows none is never taken to read the user's own.
 */
function agyDirectory(env: NodeJS.ProcessEnv, command: string[]): string | null {
	const dir = flag(command, "--gemini-dir");
	if (dir !== undefined) return isAbsolute(dir) ? dir : null;
	return env.T3CODE_THREAD_ID || env.GEMINI_HOME ? null : join(home(env), ".gemini");
}

/** The value `command` gives `name`, as `name value` or `name=value`, or undefined when it has none. */
function flag(command: string[], name: string): string | undefined {
	const at = command.map((arg) => arg === name || arg.startsWith(`${name}=`)).lastIndexOf(true);
	if (at === -1) return undefined;
	return command[at] === name ? (command[at + 1] ?? "") : command[at]!.slice(name.length + 1);
}
