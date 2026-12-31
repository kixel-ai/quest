// Codex's hooks.

import { reachBranch, readRouting, saveRoute } from "../../review/routing";
import { git } from "../../sys/git";
import { type RouteOptions, routeCommand, routeOptions } from "../../telemetry/route-command";
import { questRoot } from "../rules";
import { CONTEXT_LIMIT, SESSION } from "./shared";
import type { HookEntry, HookInput } from "./types";

/** The command Codex's rule hooks run, since its SessionStart input does not name the harness. */
export const CODEX_HOOK_COMMAND = "quest hook --harness codex";
export const LEGACY_CODEX_HOOK_COMMAND = "quest hook --codex";
export const CODEX_DELEGATE = "mcp__t3_code__delegate_task";
export const CODEX_TOOL_CALL = "mcp__t3_code__tool_call";

/**
 * The same for Codex, whose shell commands match as Bash, and whose question
 * tools are `request_user_input` and its asynchronous twin. Codex spills hook
 * context beyond a token limit, about 2,500 by default, to a file; raising it
 * to `CONTEXT_LIMIT` tokens holds the rules and language packs in one output.
 */
export const CODEX_HOOKS: readonly HookEntry[] = [
	{
		event: "SessionStart",
		matcher: SESSION,
		command: CODEX_HOOK_COMMAND,
		settings: { additionalContextLimit: CONTEXT_LIMIT },
	},
	{
		event: "PreToolUse",
		matcher: `Bash|request_user_input|request_user_input_async|${CODEX_DELEGATE}|${CODEX_TOOL_CALL}`,
		command: CODEX_HOOK_COMMAND,
	},
	{ event: "Stop", command: CODEX_HOOK_COMMAND },
	{ event: "SubagentStop", command: CODEX_HOOK_COMMAND },
	{ event: "SessionEnd", command: CODEX_HOOK_COMMAND },
];

/** Codex-only exec guidance keeping long builds/tests from burning model turns on 1s empty write_stdin polls. */
export const CODEX_POLL_RULE =
	"Codex shell waits: for long-running commands (`quest gate`, builds, tests, `quest review`, `quest wait`), pass a long `yield_time_ms` (`60000`–`300000`) to `write_stdin` inside an `exec` script whose outer yield is at least as long (and loop `write_stdin` inside one `exec` script until the command outputs or exits); never burn separate model turns polling with `yield_time_ms: 1000`.";

/** The session making a tool call. Codex sends a native child's calls with its parent's `session_id` and its own `agent_id`. */
export const codexCaller = (value: Partial<HookInput>): string | undefined => value.agent_id || value.session_id;

const DELEGATE_QUESTION =
	'This is a delegated session, whose questions nobody is waiting to answer: a pending one keeps its thread from ever settling. Hand the question back to your caller in your final reply, with a recommendation. If it blocks a PR you hold, run `quest pr hold <pr> --checkpoint "<what blocks it>"` first. If a person has taken over this thread, list numbered choices in your reply and end your turn.';

/**
 * Why a delegate may not call a Codex question tool, or null when it may. A native child names itself by `agent_id`,
 * and a briefed worker saved its routing with `quest records route`. A role alone does not make a session a delegate.
 */
export function questionDenied(value: Partial<HookInput>, env: NodeJS.ProcessEnv): string | null {
	if (value.tool_name !== "request_user_input" && value.tool_name !== "request_user_input_async") return null;
	if (value.agent_id) return DELEGATE_QUESTION;
	return value.session_id && readRouting(env, "codex", value.session_id) !== null ? DELEGATE_QUESTION : null;
}

/** Handle only the literal routing command. Shell syntax and checkout code stay in the sandbox. */
export function codexRoute(
	input: Record<string, unknown>,
	command: string,
	session: string | undefined,
	env: NodeJS.ProcessEnv,
	entry?: string[],
) {
	const prefix = /^[ \t]*(?:bun[ \t]+run[ \t]+--silent[ \t]+)?quest[ \t]+records[ \t]+route\b/.exec(command);
	if (!prefix) return undefined;
	try {
		const args = command.slice(prefix[0].length);
		// Single quotes, as around --json's entry, is literal in the shells Codex runs.
		const literal = /[ \t]+(?:'([^'\r\n]*)'|([a-zA-Z0-9._/:=@+-]+))(?=[ \t]|$)/g;
		if (!/^[ \t]*$/.test(args.replace(literal, "")))
			throw new Error("give the briefed routing command as one Bash call with literal arguments");
		if (typeof session !== "string" || session === "") throw new Error("the Codex hook has no session_id");
		const parser = routeCommand()
			.helpOption(false)
			.exitOverride()
			.configureOutput({ writeOut: () => {}, writeErr: () => {} })
			.action(() => {});
		parser.parse(
			[...args.matchAll(literal)].map(([, quoted, bare]) => quoted ?? bare!),
			{ from: "user" },
		);
		saveRoute(env, "codex", session, routeOptions(parser.opts<RouteOptions>(), "codex"), entry);
		return {
			permissionDecision: "allow",
			updatedInput: { ...input, command: "echo 'Quest recorded session routing.'" },
		};
	} catch (error) {
		return {
			permissionDecision: "deny",
			permissionDecisionReason: error instanceof Error ? error.message : String(error),
		};
	}
}

/**
 * Note the branch a Codex turn ends on in its checkout for the session, since a Codex rollout names only the one it
 * started on. Returns a notice when it cannot, as a stop still ends.
 */
export function reachHead(value: Partial<HookInput>, env: NodeJS.ProcessEnv): string | null {
	// Codex 0.172 sends the parent's IDs with a child's, so a SubagentStop names the child by its agent ID.
	const session = value.hook_event_name === "SubagentStop" ? value.agent_id : value.session_id;
	if (typeof session !== "string" || typeof value.cwd !== "string") return null;
	try {
		const root = questRoot(value.cwd);
		if (root === null) return null;
		const branch = git(value.cwd, ["branch", "--show-current"]);
		if (branch !== "") reachBranch(env, "codex", session, branch);
		return null;
	} catch (error) {
		return `quest: cannot note this session's branch, so its record may name no PR: ${error instanceof Error ? error.message : String(error)}`;
	}
}
