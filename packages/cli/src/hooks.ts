// Quest's settings in the user's own Claude Code, Codex, and Antigravity settings: what
// `quest setup` writes, and `quest hook`, which handles every hook it installs.
// Repositories write no hooks, since their settings would bind every
// contributor, so a user opts in once for all their repositories. Every rule
// hook runs the same command and the handler dispatches on the event, so a new
// hook is one more row in an agent's hooks and one more case in `hook`.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type Repository, questCommand } from "@kixel-ai/quest-core/core";

import { version } from "./version";
import { type StopInput, attended, broken, questRoot, runningTasks, standaloneCommand, usesQuest } from "./rules";
import { stubFindings } from "./setup";
import { CONTEXT } from "./skills";
import {
	type Rule,
	claimSessionPacks,
	contextPacks,
	discoverRules,
	packsForToolCall,
	resetSessionPacks,
	ruleBodies,
	ruleKey,
	rulesForPaths,
	toolPaths,
} from "./context";
import { HOOK_EVENTS } from "./worktree-hook";
import { queue } from "./send";
import { type Sample, logCall, sessionSample, startLine } from "./calls";
import { type ShellExit, logShellExit } from "./shell-exits";
import { runs } from "./program";
import { git } from "./git";
import { readRemote, remoteRepository } from "./github";
import { type RouteOptions, routeCommand, routeOptions } from "./route-command";
import { reachBranch, readStarted, saveRouting, saveStarted } from "./routing";

/** The command Claude Code's rule hooks run. */
export const HOOK_COMMAND = "quest hook";

/** The command Codex's rule hooks run, since its SessionStart input does not name the harness. */
export const CODEX_HOOK_COMMAND = "quest hook --codex";

/** The command Antigravity's rule hook runs, since its input differs from Claude Code's and Codex's. */
export const AGY_HOOK_COMMAND = "quest hook --agy";

/** The command the worktree hooks run; README-pasted entries ending in it are recognized too. */
export const WORKTREE_COMMAND = "quest worktree hook";

/** Claude Code truncates longer hook context to a preview and a file path it never asks Claude to read. */
export const CONTEXT_LIMIT = 10_000;

/**
 * One installed entry: the event, the matcher narrowing it, if any, the
 * command (`HOOK_COMMAND` by default), and the handler's settings beyond its
 * command, such as its timeout.
 */
export interface HookEntry {
	event: string;
	matcher?: string;
	command?: string;
	settings?: Record<string, unknown>;
}

/** When a session starts, resumes, or clears, and after compaction, which summarizes earlier output away; a fork already holds the rules. */
const SESSION = "startup|resume|clear|compact";

// Claude Code caps SessionEnd at 60 seconds, and defaults each hook to 1.5 seconds.
const SESSION_END_TIMEOUT = 60;

/**
 * The entries `quest setup` installs for Claude Code. SessionStart prints the
 * rules; SubagentStart gives each subagent the same rules, since it starts
 * without the session's. PreToolUse blocks the calls that break a rule a
 * program can check, its question dialogs included. PreToolUse and the
 * PostToolUse events also sample each shell call's CPU (see calls.ts). Stop and
 * SubagentStop refuse to end a turn while a gate the agent started still runs
 * in the background, and so do agent turns and waits, except in an attended
 * session's Stop. Stop, SubagentStop and SessionEnd queue records to send.
 */
export const CLAUDE_HOOKS: readonly HookEntry[] = [
	{ event: "SessionStart", matcher: SESSION },
	{ event: "SubagentStart" },
	{ event: "PreToolUse", matcher: "Bash|Read|Write|Edit|MultiEdit|AskUserQuestion" },
	{ event: "PostToolUse", matcher: "Bash" },
	{ event: "PostToolUseFailure", matcher: "Bash" },
	{ event: "Stop" },
	{ event: "SubagentStop" },
	{ event: "SessionEnd", settings: { timeout: SESSION_END_TIMEOUT } },
];

/**
 * The same for Codex, whose shell commands match as Bash, whose file edits
 * are `apply_patch`, and whose question tools are `request_user_input` and its
 * asynchronous twin. Codex spills hook context beyond a token limit, about
 * 2,500 by default, to a file; the rules' character cap bounds their tokens.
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
		matcher: "Bash|apply_patch|request_user_input|request_user_input_async",
		command: CODEX_HOOK_COMMAND,
		settings: { additionalContextLimit: CONTEXT_LIMIT },
	},
	{ event: "PostToolUse", matcher: "Bash", command: CODEX_HOOK_COMMAND },
	{ event: "Stop", command: CODEX_HOOK_COMMAND },
	{ event: "SubagentStop", command: CODEX_HOOK_COMMAND },
	{ event: "SessionEnd", command: CODEX_HOOK_COMMAND },
];

/**
 * The same for Antigravity, whose shell, file write, file edit, and question
 * tools are `run_command`, `write_file`, `edit_file`, and `ask_question`. Its
 * PreToolUse output can only allow, deny, or ask, so it adds no context, and
 * it blocks in every writable mode: `--dangerously-skip-permissions`,
 * `accept-edits`, and the default. SessionStart keeps where each conversation
 * started, and Stop notes the branch it reached and queues its record.
 */
export const AGY_HOOKS: readonly HookEntry[] = [
	{ event: "SessionStart", command: AGY_HOOK_COMMAND },
	{ event: "PreToolUse", matcher: "run_command|write_file|edit_file|ask_question", command: AGY_HOOK_COMMAND },
	{ event: "Stop", command: AGY_HOOK_COMMAND },
];

/** The named hook Quest owns in Antigravity's `hooks.json`, whose top-level keys each name one. */
export const AGY_HOOK_NAME = "quest";

/**
 * A settings file `quest setup` writes: its path, its hooks, and whose it is.
 * Claude Code's also holds the foreground timeouts and takes the worktree
 * hooks; Antigravity's groups hooks under names rather than events.
 */
export interface Target {
	kind: "claude" | "codex" | "agy";
	name: string;
	path: string;
	hooks: readonly HookEntry[];
}

/**
 * The settings `quest setup` configures: Claude Code's always; Codex's
 * `hooks.json` when its home directory exists, in `CODEX_HOME` when set, else
 * `~/.codex`; and Antigravity's `~/.gemini/config/hooks.json` when that
 * directory exists.
 */
export function targets(env: NodeJS.ProcessEnv = process.env): Target[] {
	const found: Target[] = [{ kind: "claude", name: "Claude Code", path: settingsPath(env), hooks: CLAUDE_HOOKS }];
	const codexHome = env.CODEX_HOME || join(home(env), ".codex");
	if (existsSync(codexHome))
		found.push({ kind: "codex", name: "Codex", path: join(codexHome, "hooks.json"), hooks: CODEX_HOOKS });
	const agyConfig = join(home(env), ".gemini", "config");
	if (existsSync(agyConfig))
		found.push({ kind: "agy", name: "Antigravity", path: join(agyConfig, "hooks.json"), hooks: AGY_HOOKS });
	return found;
}

/**
 * The home directory as `env` names it, where Go programs such as agy look: `USERPROFILE` on Windows, even where Git
 * Bash sets `HOME`, else `HOME`. Never Bun's `os.homedir()`, which keeps the `HOME` the process started with and, with
 * none, falls back to the account's own home, so a caller that cleared or replaced `HOME` would get the real one.
 */
function home(env: NodeJS.ProcessEnv): string {
	const name = process.platform === "win32" ? "USERPROFILE" : "HOME";
	const dir = env[name];
	if (!dir) throw new Error(`${name} is unset, so quest cannot find the agents' settings`);
	return dir;
}

/**
 * The entries `quest setup --worktrees` adds, handing Claude Code's worktrees,
 * and the subagent and session lifecycles that hold them, to `quest worktree`.
 */
export const WORKTREE_HOOKS: readonly HookEntry[] = HOOK_EVENTS.map((event) => ({
	event,
	command: WORKTREE_COMMAND,
	...(event === "SessionEnd" ? { settings: { timeout: SESSION_END_TIMEOUT } } : {}),
}));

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

type Json = Record<string, unknown>;

/**
 * Set Quest's settings in `target`'s file: its hooks (in Antigravity's, its
 * named hook), and in Claude Code's
 * `CLAUDE_ENV` and the worktree hooks when `worktrees` is true, or when it is
 * unset and the file already has them. With `remove`, take Quest's hooks out,
 * and each `CLAUDE_ENV` variable that still holds Quest's value. Keeps every other setting and
 * hook, and writes once. Returns a line per change. A file that is not a JSON
 * object, or whose `env` or `hooks` is malformed, throws before anything is
 * written.
 */
export function setup(target: Target, options: { remove?: boolean; worktrees?: boolean } = {}): string[] {
	const { path } = target;
	const { remove = false } = options;
	const original = existsSync(path) ? readFileSync(path, "utf8") : null;
	let settings: unknown = {};
	if (original !== null) {
		try {
			settings = JSON.parse(original);
		} catch (error) {
			throw new Error(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (!isObject(settings)) throw new Error(`${path} does not hold a JSON object`);
	if (target.kind === "agy") {
		const named = withNamedHook(settings, remove ? [] : target.hooks, path);
		if (named === settings) return [];
		write(path, named);
		return [`${path}: ${remove ? "removed" : "installed"} Quest's hooks`];
	}
	const env = settings.env ?? {};
	if (!isObject(env)) throw new Error(`${path}: env is not an object`);
	const claude = target.kind === "claude";
	const worktrees = claude && (options.worktrees ?? hasWorktreeHooks(settings));
	const entries = worktrees ? [...target.hooks, ...WORKTREE_HOOKS] : target.hooks;
	const hooked = withHooks(settings, remove ? [] : entries, path);

	const changes: string[] = [];
	let updated = hooked;
	if (hooked !== settings) changes.push(`${path}: ${remove ? "removed" : "installed"} Quest's hooks`);
	// Only Claude Code's settings hold the timeouts.
	const next: Json = { ...env };
	for (const [key, value] of Object.entries(claude ? CLAUDE_ENV : {})) {
		const current = env[key];
		if (remove) {
			if (current !== value) continue;
			delete next[key];
			changes.push(`${path}: removed env.${key}`);
		} else if (current !== value) {
			next[key] = value;
			const was = current === undefined ? "" : ` (was ${JSON.stringify(current)})`;
			changes.push(`${path}: env.${key}=${value}${was}`);
		} else continue;
		updated = { ...updated, env: next };
		if (Object.keys(next).length === 0) delete updated.env;
	}
	if (changes.length === 0) return [];
	write(path, updated);
	return changes;
}

/** Write `settings` to `path` in place, so a settings file linked from dotfiles stays linked. */
function write(path: string, settings: Json): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
}

/**
 * Antigravity's `settings` with exactly `entries` under Quest's named hook,
 * or `settings` itself when it already has them so. A tool event's handlers
 * sit in a group with its matcher; any other event's are listed directly.
 * Every other named hook stays as it is.
 */
function withNamedHook(settings: Json, entries: readonly HookEntry[], path: string): Json {
	const current = settings[AGY_HOOK_NAME];
	if (current !== undefined && !isObject(current)) throw new Error(`${path}: ${AGY_HOOK_NAME} is not an object`);
	// A handler of the user's own under Quest's name is never replaced or removed.
	const handlers = Object.values(current ?? {})
		.filter(Array.isArray)
		.flat()
		.flatMap((item: unknown) => (isObject(item) && Array.isArray(item.hooks) ? item.hooks : [item]));
	if (handlers.some((handler) => !isObject(handler) || handler.command !== AGY_HOOK_COMMAND))
		throw new Error(
			`${path}: the hook named ${AGY_HOOK_NAME} runs commands other than \`${AGY_HOOK_COMMAND}\`; rename it`,
		);
	const named: Json = {};
	for (const { event, matcher, command = HOOK_COMMAND, settings: extra } of entries) {
		const handler = { type: "command", command, ...extra };
		const item = matcher === undefined ? handler : { matcher, hooks: [handler] };
		named[event] = [...((named[event] as unknown[] | undefined) ?? []), item];
	}
	const { [AGY_HOOK_NAME]: _, ...others } = settings;
	// Spread over the original, Quest's name keeps its place in the file.
	const updated = entries.length > 0 ? { ...settings, [AGY_HOOK_NAME]: named } : others;
	return JSON.stringify(updated) === JSON.stringify(settings) ? settings : updated;
}

/**
 * `settings` with exactly `entries` as Quest's hooks, each in its own matcher
 * group after the event's other groups, or `settings` itself when it already
 * has them so. Entries other tools or the user wrote stay where they are; a
 * group or event Quest's removal empties goes with it.
 */
function withHooks(settings: Json, entries: readonly HookEntry[], path: string): Json {
	const hooks = settings.hooks ?? {};
	if (!isObject(hooks)) throw new Error(`${path}: hooks is not an object`);
	const kept: Json = {};
	for (const [event, groups] of Object.entries(hooks)) {
		if (!Array.isArray(groups)) throw new Error(`${path}: hooks.${event} is not an array`);
		const left = groups.flatMap((group: unknown) => {
			if (!isObject(group) || !Array.isArray(group.hooks))
				throw new Error(`${path}: hooks.${event} holds a group without a hooks array`);
			const handlers = group.hooks.filter((handler: unknown) => !isOurs(handler));
			if (handlers.length === group.hooks.length) return [group];
			return handlers.length > 0 ? [{ ...group, hooks: handlers }] : [];
		});
		if (left.length > 0 || groups.length === 0) kept[event] = left;
	}
	for (const { event, matcher, command = HOOK_COMMAND, settings: extra } of entries) {
		const group = {
			...(matcher === undefined ? {} : { matcher }),
			hooks: [{ type: "command", command, ...extra }],
		};
		kept[event] = [...((kept[event] as unknown[] | undefined) ?? []), group];
	}
	const updated: Json = { ...settings, hooks: kept };
	if (Object.keys(kept).length === 0) delete updated.hooks;
	return JSON.stringify(updated) === JSON.stringify(settings) ? settings : updated;
}

/** Whether a hook handler is Quest's: one `quest setup` wrote, or a worktree entry pasted from an older README. */
function isOurs(handler: unknown): handler is Json & { command: string } {
	return (
		isObject(handler) &&
		handler.type === "command" &&
		typeof handler.command === "string" &&
		(handler.command === HOOK_COMMAND ||
			handler.command === CODEX_HOOK_COMMAND ||
			handler.command.endsWith(WORKTREE_COMMAND))
	);
}

/** Whether `settings` holds any of Quest's worktree hooks. */
function hasWorktreeHooks(settings: Json): boolean {
	if (!isObject(settings.hooks)) return false;
	return Object.values(settings.hooks).some(
		(groups) =>
			Array.isArray(groups) &&
			groups.some(
				(group) =>
					isObject(group) &&
					Array.isArray(group.hooks) &&
					group.hooks.some((handler) => isOurs(handler) && handler.command.endsWith(WORKTREE_COMMAND)),
			),
	);
}

function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The fields of a Claude Code or Codex hook's JSON input that `quest hook` reads. */
interface HookInput {
	hook_event_name: string;
	cwd: string;
	tool_name?: string;
	tool_input?: Record<string, unknown>;
	session_id?: string;
	/** Null for a session that keeps no transcript. */
	transcript_path?: string | null;
	/** Codex names its turn in every event; Claude Code in none. */
	turn_id?: string;
	/** The tool call a PreToolUse or PostToolUse event is about. */
	tool_use_id?: string;
	/** The subagent whose call it is. */
	agent_id?: string;
	/** SubagentStop: the child's own transcript, when the harness keeps one. */
	agent_transcript_path?: string | null;
	/** SessionStart source: startup, resume, clear, or compact. */
	source?: string;
	/** What the tool returned; Claude Code's Bash names the background task it moved the command to. */
	tool_response?: unknown;
}

/** What `hook` reads beyond its input. */
export interface HookDependencies {
	env: NodeJS.ProcessEnv;
	/** Whether Codex runs the hook (`quest hook --codex`), which loads no rule files itself. */
	codex?: boolean;
	/** The session's cgroup and CPU counter now (see `sessionSample`). */
	sample?: () => Sample;
}

/** What a Stop or SubagentStop refusal tells the agent, after the commands it names. */
const BLOCK_ON_TASKS =
	"Use the harness's wait to finish each command, or stop it if you no longer need the result, then end your turn. A subagent's background commands stop when it ends. A shell watcher holds incoming messages until its command returns.";

/**
 * What `quest hook` prints for the Claude Code or Codex hook event in `input`,
 * or "" when it adds nothing, in a repository whose root instructions carry
 * Quest's reference line. SessionStart and SubagentStart add `quest context`
 * to the session's context, so its agents never run the command themselves.
 * PreToolUse denies a tool call that breaks a rule `broken` checks, giving the
 * rule as the reason; it and the PostToolUse events log a shell call they let
 * through (see calls.ts). Stop and SubagentStop refuse to end the turn while a
 * gate the agent started runs in the background, and so do agent turns and
 * waits, except in an attended session's Stop (see `runningTasks`).
 */
export function hook(
	input: unknown,
	deps: HookDependencies = { env: process.env },
	onExit?: (exit: ShellExit, now: number) => void,
): string {
	const value = input as Partial<HookInput> | null;
	if (typeof value?.hook_event_name !== "string" || typeof value.cwd !== "string")
		throw new Error("expected a Claude Code hook's JSON input with hook_event_name and cwd");
	const event = value.hook_event_name;
	switch (event) {
		case "SessionStart":
		case "SubagentStart": {
			const root = questRoot(value.cwd);
			if (root === null) return "";
			if (typeof value.session_id === "string" && (event === "SubagentStart" || value.source !== "resume"))
				resetSessionPacks(
					value.session_id,
					typeof value.agent_id === "string" ? value.agent_id : null,
					deps.env,
				);
			// The rules load even when the stub comparison cannot read the tree, such as a quest removed mid-walk.
			let note = "";
			try {
				const stubs = stubFindings(root).length;
				if (stubs > 0)
					note = `\nQuest's skill stubs, audit stubs, or managed configs here differ from what quest ${version} plants (\`quest check\` lists ${stubs}): in a PR, run \`quest init\` with the repository's pinned quest, bumping the pin first if it is older. An audit the maintainer declines goes under \`## Skipped audits\` in \`quest/README.md\` instead.\n`;
			} catch {
				// The error can quote checkout-controlled file names, which stay out of the rules.
				note = `\nQuest could not compare the stubs here with quest ${version}'s; run \`quest check\` for why.\n`;
			}
			// Claude Code loads its own rule files; Codex loads none.
			const rules = discoverRules(root, deps.env, { native: deps.codex === true });
			const context = startContext(`${CONTEXT}${note}`, rules);
			// A new session or Claude Code subagent keeps where it started; a resumed or compacted one began before,
			// maybe elsewhere. The session's rules still load when its start cannot be kept; the person is told instead.
			const id =
				event === "SubagentStart"
					? value.agent_id
					: value.source === "resume" || value.source === "compact"
						? undefined
						: value.session_id;
			let kept: string | null = null;
			if (typeof id === "string" && typeof value.transcript_path === "string")
				try {
					keepStart(root, deps.codex === true ? "codex" : "claude", id, value.transcript_path, deps.env);
				} catch (error) {
					kept = `quest: cannot keep where this session started, so its record may name no PR once its checkout is deleted: ${error instanceof Error ? error.message : String(error)}`;
				}
			return JSON.stringify({
				hookSpecificOutput: { hookEventName: event, additionalContext: context },
				...(kept === null ? {} : { systemMessage: kept }),
			});
		}
		case "PreToolUse": {
			if (
				typeof value.tool_name !== "string" ||
				typeof value.tool_input !== "object" ||
				value.tool_input === null
			)
				throw new Error("expected a PreToolUse hook's JSON input with tool_name and tool_input");
			const root = questRoot(value.cwd);
			if (root === null) {
				// A call such as `quest --root <checkout> review` from outside any checkout still names its session.
				const updatedInput = deps.codex ? undefined : claudeRoute(value);
				return updatedInput === undefined
					? ""
					: JSON.stringify({ hookSpecificOutput: { hookEventName: event, updatedInput } });
			}
			const rules = broken({ tool: value.tool_name, input: value.tool_input, cwd: value.cwd });
			if (rules.length === 0) {
				if (value.tool_name === "Bash" && typeof value.tool_input.command === "string") {
					logCall(
						startLine(
							caller(value),
							callId(value),
							value.tool_input.command,
							runs(deps.env, value.cwd),
							sample(deps, value),
						),
						deps.env,
					);
					if (deps.codex) {
						const result = codexRoute(
							value.tool_input,
							value.tool_input.command,
							value.session_id,
							deps.env,
						);
						if (result !== undefined)
							return JSON.stringify({ hookSpecificOutput: { hookEventName: event, ...result } });
					}
				}
				const packs = packsForToolCall(value.tool_name, value.tool_input, value.cwd, root);
				const touched = toolPaths(value.tool_name, value.tool_input);
				const matched =
					touched.length > 0
						? rulesForPaths(
								discoverRules(root, deps.env, { native: deps.codex === true }),
								touched,
								value.cwd,
								root,
							)
						: [];
				const fresh = new Set(
					claimSessionPacks(
						value.session_id,
						typeof value.agent_id === "string" ? value.agent_id : null,
						[...packs, ...matched.map(ruleKey)],
						deps.env,
					),
				);
				const freshPacks = packs.filter((pack) => fresh.has(pack));
				const freshRules = matched.filter((rule) => fresh.has(ruleKey(rule)));
				const context = [
					...(freshPacks.length > 0 ? [contextPacks(freshPacks)] : []),
					...(freshRules.length > 0 ? [ruleBodies(freshRules)] : []),
				].join("\n");
				const updatedInput = deps.codex ? undefined : claudeRoute(value);
				if (context === "" && updatedInput === undefined) return "";
				return JSON.stringify({
					hookSpecificOutput: {
						hookEventName: event,
						...(context && { additionalContext: context }),
						updatedInput,
					},
				});
			}
			const reason = rules.join("\n");
			return JSON.stringify({
				hookSpecificOutput: {
					hookEventName: event,
					permissionDecision: "deny",
					permissionDecisionReason: reason,
				},
			});
		}
		case "PostToolUse":
		case "PostToolUseFailure": {
			if (value.tool_name !== "Bash" || !usesQuest(value.cwd)) return "";
			const response = isObject(value.tool_response) ? value.tool_response : null;
			const task = typeof response?.backgroundTaskId === "string" ? response.backgroundTaskId : null;
			const who = caller(value);
			const call = callId(value);
			const measured = sample(deps, value);
			const now = Date.parse(measured.at);
			logCall({ kind: "end", ...who, call, task, ...measured }, deps.env);
			// Codex can return plain stdout here. Its contents are never a status.
			const exit = response?.exitCode ?? response?.exit_code;
			if (task === null && typeof exit === "number" && Number.isSafeInteger(exit))
				onExit?.({ harness: who.harness, session: who.agent ?? who.session, call, exit }, now);
			return "";
		}
		case "SessionEnd":
			return stopped(value, deps.codex ? "codex" : "claude", deps);
		case "Stop":
		case "SubagentStop": {
			// Codex's stop hooks close the turn, but supply no background command state.
			if (
				deps.codex ||
				(typeof value.turn_id === "string" && !Array.isArray((value as StopInput).background_tasks))
			) {
				if (typeof value.session_id === "string" && usesQuest(value.cwd))
					logCall(
						{
							kind: "stop",
							harness: "codex",
							session: value.session_id,
							...(typeof value.agent_id === "string" && { agent: value.agent_id }),
							running: [],
							at: new Date().toISOString(),
							cgroup: null,
							usage: null,
						},
						deps.env,
					);
				const reached = reachHead(value, deps.env);
				const queued = stopped(value, "codex", deps);
				if (reached === null) return queued;
				const notices = queued === "" ? [] : [(JSON.parse(queued) as { systemMessage: string }).systemMessage];
				return JSON.stringify({ systemMessage: [reached, ...notices].join("\n") });
			}
			if (!Array.isArray((value as StopInput).background_tasks))
				throw new Error(`expected a ${event} hook's JSON input with background_tasks; upgrade Claude Code`);
			// Closes the shell calls Claude Code moved to the background (see `shellGroups`).
			if (typeof value.session_id === "string" && usesQuest(value.cwd))
				logCall(
					{
						kind: "stop",
						harness: "claude",
						session: value.session_id,
						...(typeof value.agent_id === "string" && { agent: value.agent_id }),
						running: (value as StopInput)
							.background_tasks!.filter((task) => task.type === "shell")
							.map((task) => task.id),
						...sample(deps, value),
					},
					deps.env,
				);
			// A subagent's or headless session's background commands end with it; an attended session wakes when they end.
			const waits = event === "SubagentStop" || !attended(deps.env);
			const tasks = runningTasks(value as StopInput, waits);
			if (tasks.length === 0) return stopped(value, "claude", deps);
			const named = tasks.map((command) => `- ${command}`).join("\n");
			return JSON.stringify({
				decision: "block",
				reason: `Quest commands you started still run in the background:\n${named}\n${BLOCK_ON_TASKS}`,
			});
		}
		default:
			throw new Error(`quest hook does not handle ${event}; run \`quest setup\` again to update your hooks`);
	}
}

/** Run the hook and finish writing any opted-in shell status before returning to the harness. */
export async function runHook(input: unknown, deps: HookDependencies): Promise<string> {
	let saved: Promise<void> | undefined;
	const output = hook(input, deps, (exit, now) => {
		saved = logShellExit(exit, now, deps.env);
	});
	await saved;
	return output;
}

/**
 * The arguments `broken` reads from each Antigravity tool it checks, `|` joining alternatives, so a renamed one denies
 * the call instead of letting it through unchecked.
 */
const AGY_ARGUMENTS: Record<string, readonly string[]> = {
	run_command: ["CommandLine"],
	write_file: ["Path", "Content"],
	edit_file: ["Path", "Edits|Replacement"],
	ask_question: ["questions"],
};

/** The fields of Antigravity's hook input that Quest reads; every event carries the conversation's. */
interface AgyHookInput {
	hookEventName?: unknown;
	cwd?: unknown;
	conversationId?: unknown;
	transcriptPath?: unknown;
	toolCall?: { name?: unknown; args?: unknown } | null;
}

/**
 * What `quest hook --agy` prints for the Antigravity hook input in `text`, in a repository that uses Quest, and
 * otherwise nothing. PreToolUse gets a deny naming each rule the call breaks, as `hook` gives Claude Code and Codex.
 * Antigravity runs a call whose hook fails, exits nonzero, or prints something other than JSON, so a PreToolUse
 * failure denies the call instead, naming why, as does any input that names no cwd. It also denies on an empty object
 * or decision, so nothing is printed to let a call through. SessionStart and Stop, which Antigravity lets go on
 * whatever the hook does, print nothing and throw on failure, for Antigravity to log.
 */
export function agyHook(text: string, env: NodeJS.ProcessEnv = process.env): string {
	let value: AgyHookInput | null;
	try {
		value = JSON.parse(text) as AgyHookInput | null;
		// Antigravity before 1.5.4 sends neither field, so no repository can be told apart.
		if (typeof value?.cwd !== "string" || value.hookEventName === undefined)
			throw new Error("the hook's input names no cwd or hookEventName; upgrade Antigravity to 1.5.4 or later");
	} catch (error) {
		return agyDeny(error);
	}
	// Only a repository that uses Quest has its calls checked, or denied when they cannot be, and its sessions kept.
	const root = questRoot(value.cwd);
	if (root === null) return "";
	if (value.hookEventName === "SessionStart" || value.hookEventName === "Stop") {
		agyLifecycle(root, value as AgyHookInput & { cwd: string }, env);
		return "";
	}
	try {
		if (value.hookEventName !== "PreToolUse")
			throw new Error(
				`quest hook --agy handles only SessionStart, PreToolUse, and Stop, not ${String(value.hookEventName)}; run \`quest setup\` again to update your hooks`,
			);
		const call = value.toolCall;
		if (typeof call?.name !== "string" || !isObject(call.args))
			throw new Error(
				"expected an Antigravity PreToolUse hook's JSON input with toolCall.name and toolCall.args",
			);
		const args = call.args;
		const missing = (AGY_ARGUMENTS[call.name] ?? []).filter((key) => !key.split("|").some((k) => k in args));
		if (missing.length > 0)
			throw new Error(`${call.name} has no ${missing.join(" or ")} argument; upgrade Quest for this Antigravity`);
		const rules = broken({ tool: call.name, input: args, cwd: value.cwd });
		return rules.length === 0 ? "" : JSON.stringify({ decision: "deny", reason: rules.join("\n") });
	} catch (error) {
		return agyDeny(error);
	}
}

const agyDeny = (error: unknown) =>
	JSON.stringify({
		decision: "deny",
		reason: `quest hook --agy failed, so it denies this call: ${error instanceof Error ? error.message : String(error)}`,
	});

/**
 * Keep where an Antigravity conversation started, or, at its stop, note the branch it reached, as a Codex stop does,
 * and queue its record, which token-max prices from its transcript. A native subagent is a conversation of its own,
 * so it is kept and queued too. Antigravity shows nothing a Stop hook prints, so the queue's notices wait for a Claude
 * Code or Codex hook, which a user of Antigravity alone never runs.
 */
function agyLifecycle(root: string, value: AgyHookInput & { cwd: string }, env: NodeJS.ProcessEnv): void {
	const session = value.conversationId;
	const transcript = value.transcriptPath;
	if (typeof session !== "string" || session === "" || typeof transcript !== "string" || transcript === "")
		throw new Error(
			`expected an Antigravity ${value.hookEventName} hook's JSON input with conversationId and transcriptPath`,
		);
	if (value.hookEventName === "SessionStart") {
		keepStart(root, "agy", session, transcript, env);
		return;
	}
	// A branch that cannot be noted, as in a directory deleted during the turn, still leaves the record to queue.
	let noted: unknown = null;
	try {
		const branch = git(value.cwd, ["branch", "--show-current"]);
		if (branch !== "") reachBranch(env, "agy", session, branch);
	} catch (error) {
		noted = error;
	}
	queue({ harness: "agy", session, transcript, cwd: value.cwd }, env, { quiet: true });
	if (noted !== null) throw noted;
}

/** Handle only the literal routing command. Shell syntax and checkout code stay in the sandbox. */
function codexRoute(
	input: Record<string, unknown>,
	command: string,
	session: string | undefined,
	env: NodeJS.ProcessEnv,
) {
	const prefix = /^[ \t]*(?:bun[ \t]+run[ \t]+--silent[ \t]+)?quest[ \t]+records[ \t]+route\b/.exec(command);
	if (!prefix) return undefined;
	try {
		const args = command.slice(prefix[0].length);
		if (!/^(?:[ \t]+[a-zA-Z0-9._/:=@+-]+)*[ \t]*$/.test(args))
			throw new Error("give the briefed routing command as one Bash call with literal arguments");
		if (typeof session !== "string" || session === "") throw new Error("the Codex hook has no session_id");
		const parser = routeCommand()
			.helpOption(false)
			.exitOverride()
			.configureOutput({ writeOut: () => {}, writeErr: () => {} })
			.action(() => {});
		parser.parse(
			args
				.trim()
				.split(/[ \t]+/)
				.filter(Boolean),
			{ from: "user" },
		);
		const routing = routeOptions(parser.opts<RouteOptions>());
		if (routing.picked.harness !== "codex") throw new Error("a Codex routing call must give --harness codex");
		saveRouting(env, "codex", session, routing);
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
 * Claude Bash inherits the parent ID. Give the hook's identity to a standalone call of a command that names its own
 * session (routing, the writer `quest implementer` prints, and the writer `quest review` stays no weaker than) as an
 * appended `--claude-session`, so a Bash permission rule matching the command's prefix still matches it.
 */
function claudeRoute(value: Partial<HookInput>): Record<string, unknown> | undefined {
	const input = value.tool_input;
	const command = input?.command;
	const session = value.agent_id || value.session_id;
	if (value.tool_name !== "Bash" || !session || typeof command !== "string") return undefined;
	const call = standaloneCommand(command);
	if (!call || basename(call.argv[0]!) !== "quest") return undefined;
	const [group, action] = questCommand(call.argv.slice(1));
	if (!((group === "records" && action === "route") || group === "implementer" || group === "review"))
		return undefined;

	const quoted = `'${session.replaceAll("'", "'\\''")}'`;
	return { ...input, command: `${command.slice(0, call.end)} --claude-session ${quoted}${command.slice(call.end)}` };
}

/**
 * Keep the GitHub repositories the checkout's origin fetches from and pushes to, as Quest resolves them, and its
 * branch for the session, so its record still names them once the checkout is deleted, for as long as its transcript
 * stays. A checkout whose origin neither fetches from nor pushes to GitHub has no PR for a record to name, so nothing
 * is kept.
 */
function keepStart(root: string, harness: string, session: string, transcript: string, env: NodeJS.ProcessEnv): void {
	// A resumed Claude Code subagent starts again under its agent ID, and its first start is the one its record names.
	if (readStarted(env, harness, session) !== null) return;
	const remote = readRemote(root, "origin");
	if (remote === null) return;
	const name = (named: Repository | null) => (named ? `${named.owner}/${named.repo}`.toLowerCase() : null);
	const origin = name(remoteRepository(remote).repository);
	const push = name(remoteRepository(remote, true).repository);
	const repositories = [...new Set([origin, push].filter((r) => r !== null))];
	if (repositories.length === 0) return;
	const branch = git(root, ["branch", "--show-current"]);
	saveStarted(env, harness, session, {
		origin,
		repositories,
		branch: branch === "" ? null : branch,
		transcript,
	});
}

/**
 * Note the branch a Codex turn ends on in its checkout for the session, since a Codex rollout names only the one it
 * started on. Returns a notice when it cannot, as a stop still ends.
 */
function reachHead(value: Partial<HookInput>, env: NodeJS.ProcessEnv): string | null {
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

/** Points to the rules a start hook's context had no room to name. */
const RULES_POINTER = "\nSome rules here did not fit in this context; `quest context --list` lists them.\n";

/**
 * `head`, such as the rules and any stub note, with a count of the `rules`
 * that cannot be read, then the bodies of the unconditional ones that fit
 * within `CONTEXT_LIMIT`, naming those that do not, or pointing to
 * `quest context --list` when even their names do not fit.
 */
export function startContext(head: string, rules: readonly Rule[]): string {
	const malformed = rules.filter((rule) => "error" in rule).length;
	const fixed =
		malformed > 0
			? `${head}\nQuest skipped ${malformed} rule ${malformed === 1 ? "file" : "files"} it could not read; \`quest context --list\` says why.\n`
			: head;
	const always = rules.filter((rule) => "body" in rule && rule.paths.length === 0);
	const bodies = always.map((rule) => `\n${"body" in rule ? rule.body.trim() : ""}\n`);
	const all = fixed + bodies.join("");
	if (all.length <= CONTEXT_LIMIT) return all;
	let text = fixed;
	const omitted: string[] = [];
	always.forEach((rule, i) => {
		if (text.length + bodies[i]!.length + RULES_POINTER.length <= CONTEXT_LIMIT) text += bodies[i];
		else omitted.push(rule.name);
	});
	const named = `\nThese rules did not fit in this context; \`quest context <name>\` prints one: ${omitted.map((name) => `rule:${name}`).join(", ")}.\n`;
	return text + (text.length + named.length <= CONTEXT_LIMIT ? named : RULES_POINTER);
}

/** Whose tool call `value` is about: Codex names its turn in every event, and Claude Code a sub-agent's ID. */
function caller(value: Partial<HookInput>): { harness: string; session: string; agent: string | null } {
	if (typeof value.session_id !== "string")
		throw new Error(`expected a ${value.hook_event_name} hook's JSON input with session_id`);
	return {
		harness: typeof value.turn_id === "string" ? "codex" : "claude",
		session: value.session_id,
		agent: typeof value.agent_id === "string" ? value.agent_id : null,
	};
}

function callId(value: Partial<HookInput>): string {
	if (typeof value.tool_use_id !== "string" || value.tool_use_id === "")
		throw new Error(`expected a ${value.hook_event_name} hook's JSON input with tool_use_id; upgrade the agent`);
	return value.tool_use_id;
}

/** The session's sample now; Claude Code names its own process, which an agent it starts inherits. */
function sample(deps: HookDependencies, value: Partial<HookInput>): Sample {
	if (deps.sample) return deps.sample();
	const now = Date.now();
	const pid = Number(deps.env.CLAUDE_PID);
	// Without its process ID, Claude Code runs under no name a shell could not share, so nothing is counted.
	const harness =
		typeof value.turn_id === "string"
			? { name: "codex" }
			: Number.isSafeInteger(pid) && pid > 0
				? { pid }
				: undefined;
	if (!harness) return { at: new Date(now).toISOString(), cgroup: null, usage: null };
	const session = typeof value.session_id === "string" ? value.session_id : "";
	return sessionSample(now, { proc: "/proc", cgroups: "/sys/fs/cgroup", self: process.pid, harness, session });
}

/**
 * Queue the session's record for the user's sender. Claude Code's SubagentStop queues the parent so its children
 * are read in the same pass. Stop hooks can report a failure or explain why nothing is sent.
 */
function stopped(value: Partial<HookInput>, harness: string, deps: HookDependencies): string {
	// Codex 0.172 sends the parent's transcript path paired with the child's session ID.
	const child = harness === "codex" && value.hook_event_name === "SubagentStop";
	const session = child ? value.agent_id : value.session_id;
	const transcript = child ? value.agent_transcript_path : value.transcript_path;
	// An ephemeral session, as `codex exec --ephemeral` runs, keeps no transcript, so it has no record to queue.
	if (transcript === null || (child && transcript === "")) return "";
	if (typeof session !== "string" || typeof transcript !== "string")
		throw new Error(
			`expected a ${value.hook_event_name} hook's JSON input with ${child ? "agent_id and agent_transcript_path" : "session_id and transcript_path"}`,
		);
	// Neither harness displays SessionEnd's systemMessage.
	const quiet = value.hook_event_name === "SessionEnd";
	let notices: string[];
	try {
		notices = queue({ harness, session, transcript, cwd: value.cwd! }, deps.env, { quiet }).notices;
	} catch (error) {
		if (quiet) throw error;
		notices = [
			`quest: cannot queue this session's record: ${error instanceof Error ? error.message : String(error)}`,
		];
	}
	return notices.length ? JSON.stringify({ systemMessage: notices.join("\n") }) : "";
}
