// Antigravity's hooks: `quest hook --harness agy`, and its named hook in `hooks.json`.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { reachBranch } from "../../review/routing";
import { git } from "../../sys/git";
import { queue } from "../../telemetry/queue";
import { broken, callSyntax, questRoot, reachedRoot } from "../rules";
import { delegationDenied, HOOK_COMMAND, home, isObject, keepStart, sessionContext } from "./shared";
import type { HookDependencies, HookEntry, Json } from "./types";

/** The command Antigravity's rule hook runs, since its input differs from Claude Code's and Codex's. */
export const AGY_HOOK_COMMAND = "quest hook --harness agy";
const LEGACY_AGY_HOOK_COMMAND = "quest hook --agy";

/**
 * The same for Antigravity, whose shell and question tools are `run_command`
 * and `ask_question`. Its PreToolUse output allows, denies, or asks, and blocks
 * in every writable mode: `--dangerously-skip-permissions`, `accept-edits`, and
 * the default. SessionStart keeps where each conversation started and injects
 * `quest context` via `injectSteps`, and Stop notes the branch it reached,
 * queues its record, and starts a flush.
 */
export const AGY_HOOKS: readonly HookEntry[] = [
	{ event: "SessionStart", command: AGY_HOOK_COMMAND },
	{ event: "PreToolUse", matcher: "run_command|ask_question|call_mcp_tool", command: AGY_HOOK_COMMAND },
	{ event: "Stop", command: AGY_HOOK_COMMAND },
];

/** The named hook Quest owns in Antigravity's `hooks.json`, whose top-level keys each name one. */
export const AGY_HOOK_NAME = "quest";

/**
 * Each T3 Code Antigravity profile's config directory, existing or not. T3 Code runs `agy acp --gemini-dir <profile>`,
 * so agy reads that profile's `config/hooks.json` rather than `~/.gemini`'s, which T3 Code does not link in.
 * Profiles live in `providers/antigravity/<profile>` under `$T3CODE_HOME/userdata`, or else `~/.t3/userdata`.
 */
export function t3AntigravityConfigs(env: NodeJS.ProcessEnv = process.env): string[] {
	const profiles = join(env.T3CODE_HOME || join(home(env), ".t3"), "userdata", "providers", "antigravity");
	if (!existsSync(profiles)) return [];
	return readdirSync(profiles, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(profiles, entry.name, "config"))
		.sort();
}

/**
 * Antigravity's `settings` with exactly `entries` under Quest's named hook,
 * or `settings` itself when it already has them so. A tool event's handlers
 * sit in a group with its matcher; any other event's are listed directly.
 * Every other named hook stays as it is.
 */
export function withNamedHook(settings: Json, entries: readonly HookEntry[], path: string): Json {
	const current = settings[AGY_HOOK_NAME];
	if (current !== undefined && !isObject(current)) throw new Error(`${path}: ${AGY_HOOK_NAME} is not an object`);
	// A handler of the user's own under Quest's name is never replaced or removed.
	const handlers = Object.values(current ?? {})
		.filter(Array.isArray)
		.flat()
		.flatMap((item: unknown) => (isObject(item) && Array.isArray(item.hooks) ? item.hooks : [item]));
	if (
		handlers.some(
			(handler) =>
				!isObject(handler) || (handler.command !== AGY_HOOK_COMMAND && handler.command !== LEGACY_AGY_HOOK_COMMAND),
		)
	)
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
 * What `quest hook --harness agy` prints for the Antigravity hook input in `text`, in a repository that uses Quest or for
 * a call reaching into one (see `reachedRoot`), and otherwise nothing. PreToolUse gets a deny naming each rule the call breaks, as `hook` gives Claude Code and Codex.
 * Antigravity runs a call whose hook fails, exits nonzero, or prints something other than JSON, so a PreToolUse
 * failure denies the call instead, naming why, as does any input that names no cwd. It also denies on an empty object
 * or decision, so nothing is printed to let a call through. SessionStart injects context via `injectSteps` and
 * Stop prints nothing; both throw on invalid input, for Antigravity to log.
 */
export function agyHook(
	text: string,
	env: NodeJS.ProcessEnv = process.env,
	flush?: HookDependencies["flush"],
	platform: NodeJS.Platform = process.platform,
	entry?: string[],
	warn?: (line: string) => void,
): string {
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
		if (!isObject(args) || args.ServerName !== "t3-code") return "";
		const reason = delegationDenied(value.cwd, args.ToolName, args.Arguments, env);
		return reason === null ? "" : JSON.stringify({ decision: "deny", reason });
	}
	const call = value.toolCall;
	const syntax = callSyntax("run_command", false, platform);
	// Only a repository that uses Quest has its calls checked, or denied when they cannot be, and its sessions kept.
	const root = questRoot(value.cwd);
	let reached: string | null = null;
	if (root === null) {
		if (value.hookEventName !== "PreToolUse" || typeof call?.name !== "string" || !isObject(call.args)) return "";
		reached = reachedRoot({ tool: call.name, input: call.args, syntax }, value.cwd);
		if (reached === null) return "";
	} else if (value.hookEventName === "SessionStart") {
		const session = agyStart(root, value as AgyHookInput & { cwd: string }, env, entry, warn);
		const context = sessionContext(root, {
			env,
			harness: "agy",
			session,
		});
		return JSON.stringify({
			injectSteps: [{ systemMessage: { systemMessage: context } }],
		});
	} else if (value.hookEventName === "Stop") {
		agyStop(value as AgyHookInput & { cwd: string }, env, flush, entry);
		return "";
	}
	try {
		if (value.hookEventName !== "PreToolUse")
			throw new Error(
				`${AGY_HOOK_COMMAND} handles only SessionStart, PreToolUse, and Stop, not ${String(value.hookEventName)}; run \`quest setup\` again to update your hooks`,
			);
		if (typeof call?.name !== "string" || !isObject(call.args))
			throw new Error("expected an Antigravity PreToolUse hook's JSON input with toolCall.name and toolCall.args");
		const args = call.args;
		const missing = (AGY_ARGUMENTS[call.name] ?? []).filter((key) => !key.split("|").some((k) => k in args));
		if (missing.length > 0)
			throw new Error(`${call.name} has no ${missing.join(" or ")} argument; upgrade Quest for this Antigravity`);
		const rules = broken({ tool: call.name, input: args, syntax }, value.cwd, reached, env);
		return rules.length === 0 ? "" : JSON.stringify({ decision: "deny", reason: rules.join("\n") });
	} catch (error) {
		return agyDeny(error);
	}
}

const agyDeny = (error: unknown) =>
	JSON.stringify({
		decision: "deny",
		reason: `${AGY_HOOK_COMMAND} failed, so it denies this call: ${error instanceof Error ? error.message : String(error)}`,
	});

function agyIds(value: AgyHookInput): { session: string; transcript: string } {
	const session = value.conversationId;
	const transcript = value.transcriptPath;
	if (typeof session !== "string" || session === "" || typeof transcript !== "string" || transcript === "")
		throw new Error(
			`expected an Antigravity ${value.hookEventName} hook's JSON input with conversationId and transcriptPath`,
		);
	return { session, transcript };
}

/** Keep where an Antigravity conversation started; failures warn on stderr while SessionStart still delivers context. */
function agyStart(
	root: string,
	value: AgyHookInput & { cwd: string },
	env: NodeJS.ProcessEnv,
	entry?: string[],
	warn?: (line: string) => void,
): string {
	const { session, transcript } = agyIds(value);
	try {
		keepStart(root, "agy", session, transcript, env, entry);
	} catch (error) {
		// Context injection still proceeds when routing state is unwritable, matching Claude Code and Codex.
		warn?.(
			`cannot keep where this session started, so its record may name no PR once its checkout is deleted: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return session;
}

/**
 * At an Antigravity conversation's stop, note the branch it reached, as a Codex stop does, and queue its record, which
 * token-max prices from its transcript, for a flush. A native subagent is a conversation of its own, so it is kept and
 * queued too. Antigravity shows nothing a Stop hook prints, so the queue's notices wait for a Claude Code or Codex
 * hook, which a user of Antigravity alone never runs.
 */
function agyStop(
	value: AgyHookInput & { cwd: string },
	env: NodeJS.ProcessEnv,
	flush: HookDependencies["flush"],
	entry?: string[],
): void {
	const { session, transcript } = agyIds(value);
	// A branch that cannot be noted, as in a directory deleted during the turn, still leaves the record to queue.
	let noted: unknown = null;
	try {
		const branch = git(value.cwd, ["branch", "--show-current"]);
		if (branch !== "") reachBranch(env, "agy", session, branch);
	} catch (error) {
		noted = error;
	}
	if (queue({ harness: "agy", session, transcript, cwd: value.cwd }, env, { quiet: true, entry }).queued) flush?.();
	if (noted !== null) throw noted;
}
