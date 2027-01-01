// Claude Code's hooks and settings.

import { basename, join } from "node:path";
import { type ScriptSyntax, simpleCommands } from "@kixel-ai/quest-core/command";
import { programName, questCommand, shellScript, shellScriptSyntax, unwrap } from "@kixel-ai/quest-core/wrappers";
import { ancestors } from "../../sys/session";
import { callSyntax } from "../rules";
import { home, SESSION } from "./shared";
import type { HookDependencies, HookEntry, HookInput } from "./types";

// Claude Code caps SessionEnd at 60 seconds, and defaults each hook to 1.5 seconds.
const SESSION_END_TIMEOUT = 60;

// PreToolUse probes with a t3-code MCP server: Claude Code 2.1.353 preserves the hyphen,
// Codex 0.179.0 normalizes it, and agy 1.5.27 wraps MCP calls in call_mcp_tool.
export const CLAUDE_DELEGATE = "mcp__t3-code__delegate_task";
export const CLAUDE_TOOL_CALL = "mcp__t3-code__tool_call";

/**
 * The entries `quest setup` installs for Claude Code. SessionStart prints the
 * rules and primary language packs in one output within `CONTEXT_LIMIT`;
 * SubagentStart gives each subagent the same rules, since it starts without the
 * session's. PreToolUse blocks the shell calls and question dialogs that break
 * a rule a program can check. Stop and SubagentStop refuse to end a turn while
 * a gate or wait the agent started still runs in the background, except in an
 * attended session's Stop, which wakes when each ends. Stop, SubagentStop and
 * SessionEnd queue records and start a flush.
 */
export const CLAUDE_HOOKS: readonly HookEntry[] = [
	{ event: "SessionStart", matcher: SESSION },
	{ event: "SubagentStart" },
	{
		event: "PreToolUse",
		matcher: `Bash|PowerShell|AskUserQuestion|Edit|Write|MultiEdit|NotebookEdit|${CLAUDE_DELEGATE}|${CLAUDE_TOOL_CALL}`,
	},
	{ event: "Stop" },
	{ event: "SubagentStop" },
	{ event: "SessionEnd", settings: { timeout: SESSION_END_TIMEOUT } },
];

/**
 * Claude Code's cap on a foreground command's timeout: 55 minutes, just under the
 * 1h prompt-cache TTL, so a blocking wait returns while the session's cache is warm.
 */
export const BASH_MAX_TIMEOUT_MS = "3300000";

/**
 * The environment `quest setup` sets in Claude Code's settings: the cap, and the
 * same as the default timeout, so a long foreground command runs to the end
 * without the agent passing a timeout or backgrounding it.
 */
export const CLAUDE_ENV: Readonly<Record<string, string>> = {
	BASH_MAX_TIMEOUT_MS,
	BASH_DEFAULT_TIMEOUT_MS: BASH_MAX_TIMEOUT_MS,
};

/** The user settings file Claude Code reads: in `CLAUDE_CONFIG_DIR` when set, else `~/.claude`. */
export function settingsPath(env: NodeJS.ProcessEnv = process.env): string {
	const dir = env.CLAUDE_CONFIG_DIR || join(home(env), ".claude");
	return join(dir, "settings.json");
}

/**
 * Claude's shells inherit the parent ID. Give the hook's identity to each `quest records route` as an appended
 * `--claude-session`, so a permission rule matching the command's prefix still matches it. A call inside a quoted
 * `sh -c` script has no offset in the command to append at, so it is denied.
 */
export function claudeRoute(value: Partial<HookInput>) {
	const input = value.tool_input;
	const command = input?.command;
	const session = value.agent_id || value.session_id;
	if (value.tool_name !== "Bash" && value.tool_name !== "PowerShell") return undefined;
	if (!session || typeof command !== "string") return undefined;
	const syntax = callSyntax(value.tool_name);
	const ends = routeCalls(command, syntax);
	if (!ends.length) return undefined;
	if (ends.includes(null))
		return {
			permissionDecision: "deny",
			permissionDecisionReason: `quest's hook cannot name this session to a \`quest records route\` inside an \`sh -c\` script. Run \`quest records route ...\` outside that script; pipelines, lists, and multiline commands are fine.`,
		};
	const argument = ` --claude-session '${session.replaceAll("'", syntax === "powershell" ? "''" : "'\\''")}'`;
	// Last first, so each insertion leaves the earlier offsets valid.
	const rewritten = (ends as number[])
		.sort((a, b) => b - a)
		.reduce((line, end) => line.slice(0, end) + argument + line.slice(end), command);
	return { updatedInput: { ...input, command: rewritten } };
}

/** Where the arguments of each `quest records route` that `line` runs end, null for one in an `sh -c` script. */
export function routeCalls(line: string, syntax: ScriptSyntax): (number | null)[] {
	const found: (number | null)[] = [];
	for (const simple of simpleCommands(line, syntax)) {
		const { argv } = unwrap(simple.argv);
		const script = shellScript(argv);
		if (script !== undefined) found.push(...routeCalls(script, shellScriptSyntax(argv)).map(() => null));
		if (programName(argv[0] ?? "") !== "quest") continue;
		const end = argv.indexOf("--");
		const options = end === -1 ? argv : argv.slice(0, end);
		if (options.some((arg) => arg === "--help" || arg === "-h")) continue;
		const [group, action] = questCommand(argv.slice(1));
		if (group === "records" && action === "route") found.push(simple.end);
	}
	return found;
}

/** Claude Code's options that take no value and start no session by themselves. */
const SWITCHES = new Set(["--verbose", "--strict-mcp-config"]);
/** Its options that take exactly one value. */
const VALUED = new Set(["--settings", "--setting-sources", "--plugin-dir"]);
/** Its options whose value this reads only after `=`: as a word of its own, `mcp` would be their value too. */
const JOINED = new Set(["-d", "--debug", "--mcp-config"]);
/** The commands of `claude mcp`, in Claude Code 2.1.354. */
const MCP_COMMANDS = new Set(
	"add add-from-claude-desktop add-json get help list login logout remove reset-project-choices serve".split(" "),
);

/**
 * Whether the Claude Code process running this hook is a `claude mcp` command, which fires SessionEnd but never has a
 * session. Anything it cannot read for certain is not one: an unknown option, a `-p` or `--`, a process it cannot see,
 * as on Windows, or an option's value on macOS, where a space in the value could make `mcp` look like the command. A
 * prompt there reads as separate words too, so `mcp` needs one of its commands after it; only a prompt opening with both
 * is mistaken for one.
 */
export function isClaudeMcp({ env, platform = process.platform, ancestors: above = ancestors }: HookDependencies) {
	if (!/^[1-9]\d*$/.test(env.CLAUDE_PID ?? "")) return false;
	const command = above().find(({ pid }) => pid === Number(env.CLAUDE_PID))?.command;
	if (command === undefined) return false;
	const script = /^(?:node|bun)(?:\.exe)?$/.test(basename(command[0] ?? ""));
	const args = command.slice(script ? 2 : 1);
	for (let at = 0; at < args.length; at++) {
		const arg = args[at]!;
		if (arg === "mcp") return platform !== "darwin" || MCP_COMMANDS.has(args[at + 1] ?? "");
		if (SWITCHES.has(arg)) continue;
		// A bare `--debug` takes the next word as its filter, unless that is an option.
		if ((arg === "-d" || arg === "--debug") && args[at + 1]?.startsWith("-")) continue;
		if (platform === "darwin") return false;
		const equals = arg.indexOf("=");
		const name = equals === -1 ? arg : arg.slice(0, equals);
		if (equals !== -1 && (VALUED.has(name) || JOINED.has(name))) continue;
		if (!VALUED.has(arg)) return false;
		at++;
	}
	return false;
}
