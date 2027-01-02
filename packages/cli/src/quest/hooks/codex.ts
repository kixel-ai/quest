// Codex's hooks.

import type { ShellSyntax } from "@kixel-ai/quest-core/command";
import { reachBranch, readRouting, saveRoute } from "../../review/routing";
import { git } from "../../sys/git";
import { checkoutRoot } from "../../sys/path";
import { type RouteOptions, routeCommand, routeOptions } from "../../telemetry/route-command";
import { questRoot, referencesQuest } from "../rules";
import { checkout, hasQuestFiles } from "../setup";
import { CONTEXT_LIMIT, routeCalls, SESSION } from "./shared";
import type { HookDependencies, HookEntry, HookInput } from "./types";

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

/** The shell reader drops redirections and quote syntax. Require the entire source to spell just the
 * unwrapped argv, optionally prefixed by the checkout's Bun invocation. Never execute that source. */
function literalRoute(line: string, argv: string[], syntax: ShellSyntax): boolean {
	const word = /[ \t]*(?:'([^'\r\n]*)'|((?:~\/)?[\w./:=@+\\-]+))(?=[ \t]|$)/y;
	const words: string[] = [];
	let at = 0;
	for (let match = word.exec(line); match; match = word.exec(line)) {
		const [, quoted, bare] = match;
		if (syntax === "posix" ? bare?.includes("\\") : bare?.startsWith("@")) return false;
		// Only the executable can use the conventional ~/.nix-profile path.
		if (bare?.startsWith("~/") && words.length !== 0) return false;
		words.push(quoted ?? bare!);
		at = word.lastIndex;
	}
	if (!/^[ \t]*$/.test(line.slice(at))) return false;
	if (words[0] === "bun" && words[1] === "run" && words[2] === "--silent") words.splice(0, 3);
	return words.length === argv.length && words.every((word, i) => word === argv[i]);
}

/** Handle only the literal routing command. Shell syntax and checkout code stay in the sandbox. */
export function codexRoute(
	value: Partial<HookInput>,
	command: string,
	syntax: ShellSyntax,
	outside: string | null,
	{ env, entry }: HookDependencies,
) {
	try {
		const routes = routeCalls(command, syntax).filter(({ argv }) => {
			const stop = argv.indexOf("--");
			const options = stop === -1 ? argv : argv.slice(0, stop);
			return !options.some((arg) => arg === "--help" || arg === "-h");
		});
		const [route, more] = routes;
		if (!route) return undefined;
		if (more || route.end === null || !literalRoute(command, route.argv, syntax))
			throw new Error(
				"Run the routing command alone with literal arguments. Start with quest, its executable path or bun run --silent quest, without other wrappers or assignments.",
			);
		const globals = route.argv.slice(1, -route.args.length - 2);
		if (globals.includes("--root=") || globals.includes("")) throw new Error("--root requires a directory");
		// A native child shares the parent's session_id and has its own agent_id.
		const session = value.agent_id || value.session_id;
		if (typeof session !== "string" || session === "") throw new Error("the Codex hook has no session_id");
		const parser = routeCommand()
			.helpOption(false)
			.exitOverride()
			.configureOutput({ writeOut: () => {}, writeErr: () => {} })
			.action(() => {});
		parser.parse(route.args, { from: "user" });
		saveRoute(env, "codex", session, routeOptions(parser.opts<RouteOptions>(), "codex"), entry);
		// Outside Git, checkoutRoot returns cwd even when its instructions already carry the reference.
		const root = outside === null ? null : checkoutRoot(outside);
		const skipped = root !== null && hasQuestFiles(checkout(root)) && !referencesQuest(root);
		const confirmation = skipped
			? "echo 'Quest recorded session routing. Most hooks and session records skip this checkout until quest init adds the Quests: reference line.'"
			: "echo 'Quest recorded session routing.'";
		return {
			permissionDecision: "allow",
			updatedInput: { ...value.tool_input, command: confirmation },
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
