// Quest's settings in the user's own Claude Code, Codex, and Antigravity settings: what
// `quest setup` writes, and `quest hook`, which handles every hook it installs.
// Repositories write no hooks, since their settings would bind every
// contributor, so a user opts in once for all their repositories. Every rule
// hook runs the same command and the handler dispatches on the event, so a new
// hook is one more row in an agent's hooks and one more case in `hook`.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { simpleCommands } from "@kixel-ai/quest-core/command";
import type { Repository } from "@kixel-ai/quest-core/forge";
import { programName, questCommand, shellScript, unwrap } from "@kixel-ai/quest-core/wrappers";
import { readRemote, remoteRepository } from "../pr/github";
import { compactedLoop, logCompaction, resumeCommand, spentLoop } from "../pr/loop";
import { reachBranch, readStarted, saveRoute, saveStarted } from "../review/routing";
import { git } from "../sys/git";
import { envSession } from "../sys/session";
import { version } from "../sys/version";
import { isCachedRunawaySession } from "../telemetry/health";
import { queue } from "../telemetry/queue";
import { cachedStale } from "../telemetry/release";
import { type RouteOptions, routeCommand, routeOptions } from "../telemetry/route-command";
import { languageContext } from "./context";
import { attended, broken, checkoutRoot, pinPush, questRoot, runningTasks, type StopInput } from "./rules";
import { stubFindings } from "./setup";
import { CONTEXT } from "./skills";

/** The command Claude Code's rule hooks run. */
export const HOOK_COMMAND = "quest hook";

/** The command Claude Code's language-pack hooks run, since it caps each hook's context at `CONTEXT_LIMIT`. */
export const PACKS_HOOK_COMMAND = "quest hook --packs";

/** The command Codex's rule hooks run, since its SessionStart input does not name the harness. */
export const CODEX_HOOK_COMMAND = "quest hook --codex";

/** The command Antigravity's rule hook runs, since its input differs from Claude Code's and Codex's. */
export const AGY_HOOK_COMMAND = "quest hook --agy";

/** Claude Code truncates longer hook context to a preview and a file path it never asks Claude to read. */
export const CONTEXT_LIMIT = 10_000;

/**
 * One installed entry: the event, the matcher narrowing it, if any, the
 * command (`HOOK_COMMAND` by default), and the handler's settings beyond its
 * command, such as its timeout.
 */
interface HookEntry {
	event: string;
	matcher?: string;
	command?: string;
	settings?: Record<string, unknown>;
}

/** When a session starts, resumes, or clears, and after compaction, which summarizes earlier output away; a fork already holds the rules. */
const SESSION = "startup|resume|clear|compact";

// Claude Code caps SessionEnd at 60 seconds, and defaults each hook to 1.5 seconds.
const SESSION_END_TIMEOUT = 60;

// PreToolUse probes with a t3-code MCP server: Claude Code 2.1.353 preserves the hyphen,
// Codex 0.179.0 normalizes it, and agy 1.5.27 wraps MCP calls in call_mcp_tool.
const CLAUDE_DELEGATE = "mcp__t3-code__delegate_task";
const CODEX_DELEGATE = "mcp__t3_code__delegate_task";

/**
 * The entries `quest setup` installs for Claude Code. SessionStart prints the
 * rules; SubagentStart gives each subagent the same rules, since it starts
 * without the session's. A second hook on each adds the checkout's primary
 * language packs, within its own context cap. PreToolUse blocks the shell
 * calls and question dialogs that break a rule a program can check. Stop and
 * SubagentStop refuse to end a turn while a gate or wait the agent started
 * still runs in the background, except in an attended session's Stop,
 * which wakes when each ends. Stop, SubagentStop and SessionEnd queue records and start a
 * flush.
 */
export const CLAUDE_HOOKS: readonly HookEntry[] = [
	{ event: "SessionStart", matcher: SESSION },
	{ event: "SessionStart", matcher: SESSION, command: PACKS_HOOK_COMMAND },
	{ event: "SubagentStart" },
	{ event: "SubagentStart", command: PACKS_HOOK_COMMAND },
	{ event: "PreToolUse", matcher: `Bash|AskUserQuestion|${CLAUDE_DELEGATE}` },
	{ event: "Stop" },
	{ event: "SubagentStop" },
	{ event: "SessionEnd", settings: { timeout: SESSION_END_TIMEOUT } },
];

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
		matcher: `Bash|request_user_input|request_user_input_async|${CODEX_DELEGATE}`,
		command: CODEX_HOOK_COMMAND,
	},
	{ event: "Stop", command: CODEX_HOOK_COMMAND },
	{ event: "SubagentStop", command: CODEX_HOOK_COMMAND },
	{ event: "SessionEnd", command: CODEX_HOOK_COMMAND },
];

/**
 * The same for Antigravity, whose shell and question tools are `run_command`
 * and `ask_question`. Its
 * PreToolUse output can only allow, deny, or ask, so it adds no context, and
 * it blocks in every writable mode: `--dangerously-skip-permissions`,
 * `accept-edits`, and the default. SessionStart keeps where each conversation
 * started, and Stop notes the branch it reached, queues its record, and starts a flush.
 */
export const AGY_HOOKS: readonly HookEntry[] = [
	{ event: "SessionStart", command: AGY_HOOK_COMMAND },
	{ event: "PreToolUse", matcher: "run_command|ask_question|call_mcp_tool", command: AGY_HOOK_COMMAND },
	{ event: "Stop", command: AGY_HOOK_COMMAND },
];

/** The named hook Quest owns in Antigravity's `hooks.json`, whose top-level keys each name one. */
export const AGY_HOOK_NAME = "quest";

/**
 * A settings file `quest setup` writes: its path, its hooks, and whose it is.
 * Claude Code's also holds the foreground timeouts. Antigravity groups hooks under names.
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
 * `~/.codex`; and Antigravity's `hooks.json` in `~/.gemini/config` and in
 * each T3 Code Antigravity profile's config directory, where they exist.
 */
export function targets(env: NodeJS.ProcessEnv = process.env): Target[] {
	const found: Target[] = [{ kind: "claude", name: "Claude Code", path: settingsPath(env), hooks: CLAUDE_HOOKS }];
	const codexHome = env.CODEX_HOME || join(home(env), ".codex");
	if (existsSync(codexHome))
		found.push({ kind: "codex", name: "Codex", path: join(codexHome, "hooks.json"), hooks: CODEX_HOOKS });
	for (const config of [join(home(env), ".gemini", "config"), ...t3AntigravityConfigs(env)])
		if (existsSync(config))
			found.push({ kind: "agy", name: "Antigravity", path: join(config, "hooks.json"), hooks: AGY_HOOKS });
	return found;
}

/**
 * Each T3 Code Antigravity profile's config directory, existing or not. T3 Code runs `agy acp --gemini-dir <profile>`,
 * so agy reads that profile's `config/hooks.json` rather than `~/.gemini`'s, which T3 Code does not link in.
 * Profiles live in `providers/antigravity/<profile>` under `$T3CODE_HOME/userdata`, or else `~/.t3/userdata`.
 */
function t3AntigravityConfigs(env: NodeJS.ProcessEnv = process.env): string[] {
	const profiles = join(env.T3CODE_HOME || join(home(env), ".t3"), "userdata", "providers", "antigravity");
	if (!existsSync(profiles)) return [];
	return readdirSync(profiles, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(profiles, entry.name, "config"))
		.sort();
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

/** The option ids T3's providers name a model's effort by: Claude's, Codex's, and Antigravity's. */
const EFFORT_OPTIONS = new Set(["effort", "reasoningEffort", "thought_level"]);

/** Whether T3 target options, an object or a list of `{ id, value }`, run the child at `max`. */
function maxEffort(options: unknown): boolean {
	const entries = Array.isArray(options)
		? options.filter(isObject).map(({ id, value }) => [id, value])
		: Object.entries(isObject(options) ? options : {});
	return entries.some(([id, value]) => EFFORT_OPTIONS.has(id as string) && value === "max");
}

/** Why a T3 `delegate_task` call is denied, or null to let it through. */
function delegationDenied(cwd: string, input: unknown, env: NodeJS.ProcessEnv): string | null {
	const target = isObject(input) && isObject(input.target) ? input.target : {};
	// Delegation follows the quest tree even when the checkout lacks the instruction stub used by other rules.
	const tree = existsSync(join(checkoutRoot(cwd), "quest", "README.md"));
	if (maxEffort(target.options) && (tree || questRoot(cwd) !== null))
		return "Never delegate at `max` effort; use a stronger model instead.";
	if (!tree || (!target.environmentId && !envSession(env, "agy"))) return null;
	if ([target.providerInstanceId, target.model].every((field) => typeof field === "string" && field.trim() !== ""))
		return null;
	return "Set both target.providerInstanceId and target.model when delegating remotely or from Antigravity.";
}

/**
 * Set Quest's settings in `target`'s file: its hooks (in Antigravity's, its
 * named hook), and in Claude Code's `CLAUDE_ENV`. With `remove`, take Quest's hooks out,
 * and each `CLAUDE_ENV` variable that still holds Quest's value. Keeps every other setting and
 * hook, and writes once. Returns a line per change. A file that is not a JSON
 * object, or whose `env` or `hooks` is malformed, throws before anything is
 * written.
 */
export function setup(target: Target, options: { remove?: boolean } = {}): string[] {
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
	const hooked = withHooks(settings, remove ? [] : target.hooks, path);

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

/**
 * Whether `target`'s file holds exactly the hooks this `quest` installs (`current`), none of them (`missing`), or
 * others, as an older or newer `quest setup` wrote (`drifted`). A malformed file
 * throws, as `setup` does.
 */
export function hookState(target: Target): "current" | "missing" | "drifted" {
	const { path } = target;
	if (!existsSync(path)) return "missing";
	let settings: unknown;
	try {
		settings = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		throw new Error(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!isObject(settings)) throw new Error(`${path} does not hold a JSON object`);
	if (target.kind === "agy") {
		if (settings[AGY_HOOK_NAME] === undefined) return "missing";
		return withNamedHook(settings, target.hooks, path) === settings ? "current" : "drifted";
	}
	if (withHooks(settings, [], path) === settings) return "missing";
	// Only Quest's own handlers count, not where other tools' groups sit around them: Codex keys trust by a group's
	// index, so advising a rewrite over another tool's appended group would invalidate trust that still holds.
	const installed = Object.entries(settings.hooks as Json).flatMap(([event, groups]) =>
		(groups as Json[]).flatMap((group) =>
			(group.hooks as unknown[]).filter(isOurs).map((handler) => ({ event, matcher: group.matcher, handler })),
		),
	);
	const wanted = target.hooks.map(({ event, matcher, command = HOOK_COMMAND, settings: extra }) => ({
		event,
		matcher,
		handler: { type: "command", command, ...extra },
	}));
	// A stable sort keeps each event's own order, which Codex's trust keys follow.
	const key = (hooks: { event: string }[]) =>
		canonical([...hooks].sort((a, b) => (a.event < b.event ? -1 : a.event > b.event ? 1 : 0)));
	return key(installed) === key(wanted) ? "current" : "drifted";
}

/** `value` as JSON with each object's keys sorted, so a formatter's key order is no difference. */
function canonical(value: unknown): string {
	return JSON.stringify(value, (_, v: unknown) =>
		isObject(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
	);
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
			handler.command === PACKS_HOOK_COMMAND ||
			handler.command === CODEX_HOOK_COMMAND ||
			handler.command.endsWith("quest worktree hook"))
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
	/** The subagent whose call it is. */
	agent_id?: string;
	/** SubagentStop: the child's own transcript, when the harness keeps one. */
	agent_transcript_path?: string | null;
	/** SessionStart source: startup, resume, clear, or compact. */
	source?: string;
}

/** What `hook` reads beyond its input. */
interface HookDependencies {
	env: NodeJS.ProcessEnv;
	/** Whether Codex runs the hook (`quest hook --codex`), whose one start hook adds the language packs too. */
	codex?: boolean;
	/** Whether Claude Code's language-pack hook runs (`quest hook --packs`). */
	packs?: boolean;
	/** Start a records flush in the background once a stop queued a record; absent under test. */
	flush?: () => void;
}

/** Heads the injected rules, so agents do not run `quest context` for them again. */
export const LOADED_NOTE =
	"(`quest context` is already loaded for this session; do not run it again except to print a topic pack.)\n\n";

/** Codex-only exec guidance keeping long builds/tests from burning model turns on 1s empty write_stdin polls. */
export const CODEX_POLL_RULE =
	"Codex shell waits: for long-running commands (`quest gate`, builds, tests, `quest review`, `quest wait`), pass a long `yield_time_ms` (e.g. `60000`–`300000`) to `exec_command` and `write_stdin`, or loop `write_stdin` inside one `exec` script until the command outputs or exits; never burn separate model turns polling with `yield_time_ms: 1000`.";

/** Notice alerting a session whose spend the server flags as runaway. */
export const RUNAWAY_ROTATION_NOTICE =
	"quest: this session's spend is runaway (this-session-runaway rotate). A coordinator rotates per `quest guide Rotation`; any other session wraps up, hands off its state, and continues in a fresh one.";

const times = (count: number) => (count === 1 ? "once" : `${count} times`);

/** What a compacted coordinator's SessionStart tells it. */
export const compactedNotice = (count: number) =>
	`quest: this coordinator has compacted ${times(count)}. \`quest loop\` prints its last saved state; rotate per \`quest guide Rotation\`.`;

/** What the Stop of a coordinator that should rotate tells the user. */
export const resumeNotice = (why: string, command: string) =>
	`quest: this coordinator has ${why}. Continue it in a fresh session with: ${command}`;

/** What a Stop or SubagentStop refusal tells the agent, after the commands it names. */
const BLOCK_ON_TASKS =
	"Use the harness's wait to finish each command, or stop it if you no longer need the result, then end your turn. A subagent's background commands stop when it ends. A shell watcher holds incoming messages until its command returns.";

/**
 * What `quest hook` prints for the Claude Code or Codex hook event in `input`,
 * or "" when it adds nothing, in a repository whose root instructions carry
 * Quest's reference line. SessionStart and SubagentStart add `quest context`
 * to the session's context, so its agents never run the command themselves,
 * and the primary language packs for the manifests at the checkout's root.
 * PreToolUse denies a tool call that breaks a rule `broken` checks, giving the
 * rule as the reason, and rewrites a `git push` that `pinPush` reads to name its
 * refspec. Stop and SubagentStop refuse to end the turn while a gate or wait
 * the agent started runs in the background, except in an attended session's
 * Stop (see `runningTasks`).
 */
export function hook(input: unknown, deps: HookDependencies = { env: process.env }): string {
	const value = input as Partial<HookInput> | null;
	if (typeof value?.hook_event_name !== "string" || typeof value.cwd !== "string")
		throw new Error("expected a Claude Code hook's JSON input with hook_event_name and cwd");
	const event = value.hook_event_name;
	switch (event) {
		case "SessionStart":
		case "SubagentStart": {
			const root = questRoot(value.cwd);
			if (root === null) return "";
			if (deps.packs) {
				const languages = languageContext(root);
				return languages === ""
					? ""
					: JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: languages } });
			}
			// The rules load even when the stub comparison cannot read the checkout, such as a symlink loop.
			let note = "";
			try {
				const stubs = stubFindings(root).length;
				if (stubs > 0)
					note = `\nQuest found ${stubs} skill stub issues here (\`quest check\` lists them). With consent, update Quest before running \`quest init\` in a PR. Check the diff for unintended skill removals.\n`;
			} catch {
				// The error can quote checkout-controlled file names, which stay out of the rules.
				note = `\nQuest could not compare the stubs here with quest ${version}'s; run \`quest check\` for why.\n`;
			}
			const harness = deps.codex === true ? "codex" : "claude";
			const languages = deps.codex ? languageContext(root) : "";
			const runaway =
				event === "SessionStart" &&
				typeof value.session_id === "string" &&
				isCachedRunawaySession(deps.env, harness, value.session_id);
			// A counting failure leaves the rules to load, and the person is told, as for a start that cannot be kept.
			let compacted: string[] = [];
			const told: string[] = [];
			if (event === "SessionStart" && typeof value.session_id === "string" && !value.agent_id)
				try {
					const session = { harness, session: value.session_id };
					if (value.source === "compact") logCompaction(deps.env, session);
					const loop = compactedLoop(root, deps.env, session);
					if (loop !== null) compacted = [compactedNotice(loop.count)];
				} catch (error) {
					told.push(
						`quest: cannot tell whether this coordinator should rotate: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			const parts = [
				`${LOADED_NOTE}${CONTEXT}${note}`,
				...(deps.codex ? [CODEX_POLL_RULE] : []),
				...(languages === "" ? [] : [languages]),
				...compacted,
				...(runaway ? [RUNAWAY_ROTATION_NOTICE] : []),
			];
			const context = parts.join("\n");
			// A new session or Claude Code subagent keeps where it started; a resumed or compacted one began before,
			// maybe elsewhere. The session's rules still load when its start cannot be kept; the person is told instead.
			const id =
				event === "SubagentStart"
					? value.agent_id
					: value.source === "resume" || value.source === "compact"
						? undefined
						: value.session_id;
			if (typeof id === "string" && typeof value.transcript_path === "string")
				try {
					keepStart(root, harness, id, value.transcript_path, deps.env);
				} catch (error) {
					told.push(
						`quest: cannot keep where this session started, so its record may name no PR once its checkout is deleted: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			// The person upgrades quest, not the agent, so only they are told, once a session.
			const stale = event === "SessionStart" && id !== undefined ? cachedStale(deps.env) : null;
			if (stale !== null) told.push(stale);
			return JSON.stringify({
				hookSpecificOutput: { hookEventName: event, additionalContext: context },
				...(told.length ? { systemMessage: told.join("\n") } : {}),
			});
		}
		case "PreToolUse": {
			if (typeof value.tool_name !== "string" || typeof value.tool_input !== "object" || value.tool_input === null)
				throw new Error("expected a PreToolUse hook's JSON input with tool_name and tool_input");
			const deny = (permissionDecisionReason: string) =>
				JSON.stringify({
					hookSpecificOutput: { hookEventName: event, permissionDecision: "deny", permissionDecisionReason },
				});
			if (value.tool_name === (deps.codex ? CODEX_DELEGATE : CLAUDE_DELEGATE)) {
				const reason = delegationDenied(value.cwd, value.tool_input, deps.env);
				return reason === null ? "" : deny(reason);
			}
			const respond = (result: object | undefined) => {
				const harness = deps.codex ? "codex" : "claude";
				if (typeof value.session_id === "string" && isCachedRunawaySession(deps.env, harness, value.session_id))
					result = { ...result, additionalContext: RUNAWAY_ROTATION_NOTICE };
				return result === undefined ? "" : JSON.stringify({ hookSpecificOutput: { hookEventName: event, ...result } });
			};
			if (questRoot(value.cwd) !== null) {
				const rules = broken({ tool: value.tool_name, input: value.tool_input }, value.cwd);
				if (rules.length) return deny(rules.join("\n"));
				// Both harnesses send the directory the call runs in as `cwd`, a Codex call's own `workdir` included.
				const { command } = value.tool_input;
				const pinned = value.tool_name === "Bash" && typeof command === "string" ? pinPush(command, value.cwd) : null;
				if (pinned !== null) {
					const updatedInput = { ...value.tool_input, command: pinned.command };
					// Codex takes a rewrite only beside an allow, which skips none of its own approvals.
					if (deps.codex) return respond({ permissionDecision: "allow", updatedInput });
					return respond(claudeRoute({ ...value, tool_input: updatedInput }) ?? { updatedInput });
				}
				if (deps.codex && value.tool_name === "Bash" && typeof value.tool_input.command === "string")
					return respond(codexRoute(value.tool_input, value.tool_input.command, value.session_id, deps.env));
			}
			// A call such as `quest --root <checkout> records route` from outside any checkout still names its session.
			return deps.codex ? respond(undefined) : respond(claudeRoute(value));
		}
		// Settings a `quest setup` older than this one wrote still send these, which Quest no longer reads.
		case "PostToolUse":
		case "PostToolUseFailure":
			return "";
		case "SessionEnd":
			return stopped(value, deps.codex ? "codex" : "claude", deps);
		case "Stop":
		case "SubagentStop": {
			// Codex's stop hooks close the turn, but supply no background command state.
			if (deps.codex || (typeof value.turn_id === "string" && !Array.isArray((value as StopInput).background_tasks))) {
				const reached = reachHead(value, deps.env);
				const queued = stopped(value, "codex", deps);
				if (reached === null) return queued;
				const notices = queued === "" ? [] : [(JSON.parse(queued) as { systemMessage: string }).systemMessage];
				return JSON.stringify({ systemMessage: [reached, ...notices].join("\n") });
			}
			if (!Array.isArray((value as StopInput).background_tasks))
				throw new Error(`expected a ${event} hook's JSON input with background_tasks; upgrade Claude Code`);
			// A subagent's or headless session's background commands end with it; an attended session wakes when they end.
			const held = event === "SubagentStop" || !attended(deps.env);
			const tasks = held ? runningTasks(value as StopInput) : [];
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

/**
 * The arguments `broken` reads from each Antigravity tool it checks, `|` joining alternatives, so a renamed one denies
 * the call instead of letting it through unchecked.
 */
const AGY_ARGUMENTS: Record<string, readonly string[]> = {
	run_command: ["CommandLine"],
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
export function agyHook(text: string, env: NodeJS.ProcessEnv = process.env, flush?: HookDependencies["flush"]): string {
	let value: AgyHookInput | null;
	try {
		value = JSON.parse(text) as AgyHookInput | null;
		// Antigravity before 1.5.4 sends neither field, so no repository can be told apart.
		if (typeof value?.cwd !== "string" || value.hookEventName === undefined)
			throw new Error("the hook's input names no cwd or hookEventName; upgrade Antigravity to 1.5.4 or later");
	} catch (error) {
		return agyDeny(error);
	}
	if (value.hookEventName === "PreToolUse" && value.toolCall?.name === "call_mcp_tool") {
		const args = value.toolCall.args;
		if (!isObject(args) || args.ServerName !== "t3-code" || args.ToolName !== "delegate_task") return "";
		const reason = delegationDenied(value.cwd, args.Arguments, env);
		return reason === null ? "" : JSON.stringify({ decision: "deny", reason });
	}
	// Only a repository that uses Quest has its calls checked, or denied when they cannot be, and its sessions kept.
	const root = questRoot(value.cwd);
	if (root === null) return "";
	if (value.hookEventName === "SessionStart" || value.hookEventName === "Stop") {
		agyLifecycle(root, value as AgyHookInput & { cwd: string }, env, flush);
		return "";
	}
	try {
		if (value.hookEventName !== "PreToolUse")
			throw new Error(
				`quest hook --agy handles only SessionStart, PreToolUse, and Stop, not ${String(value.hookEventName)}; run \`quest setup\` again to update your hooks`,
			);
		const call = value.toolCall;
		if (typeof call?.name !== "string" || !isObject(call.args))
			throw new Error("expected an Antigravity PreToolUse hook's JSON input with toolCall.name and toolCall.args");
		const args = call.args;
		const missing = (AGY_ARGUMENTS[call.name] ?? []).filter((key) => !key.split("|").some((k) => k in args));
		if (missing.length > 0)
			throw new Error(`${call.name} has no ${missing.join(" or ")} argument; upgrade Quest for this Antigravity`);
		const rules = broken({ tool: call.name, input: args }, value.cwd);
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
 * and queue its record, which token-max prices from its transcript, for a flush. A native subagent is a conversation of its own,
 * so it is kept and queued too. Antigravity shows nothing a Stop hook prints, so the queue's notices wait for a Claude
 * Code or Codex hook, which a user of Antigravity alone never runs.
 */
function agyLifecycle(
	root: string,
	value: AgyHookInput & { cwd: string },
	env: NodeJS.ProcessEnv,
	flush: HookDependencies["flush"],
): void {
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
	if (queue({ harness: "agy", session, transcript, cwd: value.cwd }, env, { quiet: true }).queued) flush?.();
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
		saveRoute(env, "codex", session, routeOptions(parser.opts<RouteOptions>(), "codex"));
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
 * Claude Bash inherits the parent ID. Give the hook's identity to each call of a command that names its own session
 * (routing, and the writer `quest implementer` prints) as an appended
 * `--claude-session`, so a Bash permission rule matching the command's prefix still matches it. A call inside a quoted
 * `sh -c` script has no offset in the command to append at, so it is denied.
 */
function claudeRoute(value: Partial<HookInput>) {
	const input = value.tool_input;
	const command = input?.command;
	const session = value.agent_id || value.session_id;
	if (value.tool_name !== "Bash" || !session || typeof command !== "string") return undefined;
	const calls = sessionCalls(command);
	if (!calls.length) return undefined;
	const script = calls.find((call) => call.end === undefined);
	if (script)
		return {
			permissionDecision: "deny",
			permissionDecisionReason: `quest's hook cannot name this session to a \`quest ${script.name}\` inside an \`sh -c\` script. Run \`quest ${script.name} ...\` outside that script; pipelines, lists, and multiline commands are fine.`,
		};
	const argument = ` --claude-session '${session.replaceAll("'", "'\\''")}'`;
	// Last first, so each insertion leaves the earlier offsets valid.
	const rewritten = calls
		.map((call) => call.end!)
		.sort((a, b) => b - a)
		.reduce((line, end) => line.slice(0, end) + argument + line.slice(end), command);
	return { updatedInput: { ...input, command: rewritten } };
}

/** The commands `line` runs that read the session, and where each one's arguments end, or no end in an `sh -c` script. */
function sessionCalls(line: string): { name: string; end?: number }[] {
	const found: { name: string; end?: number }[] = [];
	for (const simple of simpleCommands(line)) {
		const { argv } = unwrap(simple.argv);
		const script = shellScript(argv);
		if (script !== undefined) found.push(...sessionCalls(script).map(({ name }) => ({ name })));
		if (programName(argv[0] ?? "") !== "quest") continue;
		const end = argv.indexOf("--");
		const options = end === -1 ? argv : argv.slice(0, end);
		if (options.some((arg) => arg === "--help" || arg === "-h")) continue;
		const [group, action] = questCommand(argv.slice(1));
		const name = group === "records" ? `records ${action}` : group;
		if (name === "records route" || name === "implementer") found.push({ name, end: simple.end });
	}
	return found;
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

/**
 * Queue the session's record and start a flush. Claude Code's SubagentStop queues the
 * parent so its children are read in the same pass. Stop hooks can report a failure or explain why nothing is sent.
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
		const queued = queue({ harness, session, transcript, cwd: value.cwd! }, deps.env, { quiet });
		notices = queued.notices;
		if (queued.queued) deps.flush?.();
	} catch (error) {
		if (quiet) throw error;
		notices = [`quest: cannot queue this session's record: ${error instanceof Error ? error.message : String(error)}`];
	}
	if (value.hook_event_name === "Stop" && isCachedRunawaySession(deps.env, harness, session))
		notices = [...notices, RUNAWAY_ROTATION_NOTICE];
	if (value.hook_event_name === "Stop") notices = [...notices, ...resumeNotices(value, harness, session, deps.env)];
	return notices.length ? JSON.stringify({ systemMessage: notices.join("\n") }) : "";
}

/** A `quest wait --decisions`, which only marks that the user is awaited. */
const AWAITS_USER = /\bquest\b.*\bwait\b.*--decisions\b/;

/**
 * The resume command for the user attending a coordinator that compacted or ran past its loop budget and stopped with nothing in flight, which only
 * Claude Code lists; a Codex coordinator gives the command itself.
 */
function resumeNotices(value: Partial<HookInput>, harness: string, session: string, env: NodeJS.ProcessEnv): string[] {
	try {
		const tasks = (value as StopInput).background_tasks;
		if (!attended(env) || !Array.isArray(tasks) || tasks.some(({ command }) => !AWAITS_USER.test(command ?? "")))
			return [];
		const root = questRoot(value.cwd!);
		if (root === null) return [];
		const compacted = compactedLoop(root, env, { harness, session });
		const loop = compacted ?? spentLoop(root, { harness, session });
		if (loop === null || loop.kept.afk !== null || loop.kept.delegates.length > 0) return [];
		const why = "count" in loop ? `compacted ${times(loop.count)}` : `run its loop for ${loop.spent}`;
		return [resumeNotice(why, resumeCommand(loop.kept))];
	} catch (error) {
		return [
			`quest: cannot tell whether this coordinator should rotate: ${error instanceof Error ? error.message : String(error)}`,
		];
	}
}
