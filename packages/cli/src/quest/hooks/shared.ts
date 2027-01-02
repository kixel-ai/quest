// What more than one harness's hooks use.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { type ScriptSyntax, simpleCommands } from "@kixel-ai/quest-core/command";
import type { Repository } from "@kixel-ai/quest-core/forge";
import { programName, questCommand, shellScript, shellScriptSyntax, unwrap } from "@kixel-ai/quest-core/wrappers";
import { readRemote, remoteRepository } from "../../pr/github";
import { readStarted, saveStarted } from "../../review/routing";
import { git } from "../../sys/git";
import { checkoutRoot } from "../../sys/path";
import { envSession } from "../../sys/session";
import { version } from "../../sys/version";
import { isCachedRunawaySession } from "../../telemetry/health";
import { languageContext, nestedInstructionsContext, repositoryContext } from "../context";
import { questRoot } from "../rules";
import { checkout, stubFindings } from "../setup";
import { CONTEXT } from "../skills";
import type { Json } from "./types";

/** Heads the injected rules, so agents do not run `quest context` for them again. */
export const LOADED_NOTE =
	"(`quest context` is already loaded for this session; do not run it again except to print a topic pack.)\n\n";

/** Notice alerting a session whose spend the server flags as runaway. */
export const RUNAWAY_ROTATION_NOTICE =
	"quest: this session's spend is runaway (this-session-runaway rotate). A coordinator running a quest loop saves with `quest loop --save` and keeps going; any other session wraps up and asks the user to continue in a fresh one.";

/** The command Claude Code's rule hooks run. */
export const HOOK_COMMAND = "quest hook";

/** Legacy command removed automatically by `quest setup` now that rules and primary packs fit in one hook. */
export const LEGACY_PACKS_HOOK_COMMAND = "quest hook --packs";

/** Claude Code truncates longer hook context to a preview and a file path it never asks Claude to read. */
export const CONTEXT_LIMIT = 10_000;

/** When a session starts, resumes, or clears, and after compaction, which summarizes earlier output away; a fork already holds the rules. */
export const SESSION = "startup|resume|clear|compact";

/** A routing invocation after wrappers, its route options, and where Claude can append a session ID.
 * A script passed to another shell has no insertion point in the original command. */
interface RouteCall {
	argv: string[];
	args: string[];
	end: number | null;
}

export function routeCalls(line: string, syntax: ScriptSyntax): RouteCall[] {
	const found: RouteCall[] = [];
	for (const simple of simpleCommands(line, syntax)) {
		const { argv } = unwrap(simple.argv);
		const script = shellScript(argv);
		if (script !== undefined)
			for (const call of routeCalls(script, shellScriptSyntax(argv))) found.push({ ...call, end: null });
		if (programName(argv[0] ?? "") !== "quest") continue;
		const [group, action, ...args] = questCommand(argv.slice(1));
		if (group === "records" && action === "route") found.push({ argv, args, end: simple.end });
	}
	return found;
}

/**
 * The home directory as `env` names it, where Go programs such as agy look: `USERPROFILE` on Windows, even where Git
 * Bash sets `HOME`, else `HOME`. Never Bun's `os.homedir()`, which keeps the `HOME` the process started with and, with
 * none, falls back to the account's own home, so a caller that cleared or replaced `HOME` would get the real one.
 */
export function home(env: NodeJS.ProcessEnv): string {
	const name = process.platform === "win32" ? "USERPROFILE" : "HOME";
	const dir = env[name];
	if (!dir) throw new Error(`${name} is unset, so quest cannot find the agents' settings`);
	return dir;
}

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
export function delegationDenied(cwd: string, tool: unknown, input: unknown, env: NodeJS.ProcessEnv): string | null {
	if (tool === "tool_call") {
		if (!isObject(input) || input.name !== "delegate_task") return null;
		input = input.arguments;
	} else if (tool !== "delegate_task") return null;
	const target = isObject(input) && isObject(input.target) ? input.target : {};
	// Delegation follows the quest tree even when the checkout lacks the instruction stub used by other rules.
	const tree = existsSync(join(checkoutRoot(cwd), "quest", "README.md"));
	if (!tree && questRoot(cwd) === null) return null;
	if (maxEffort(target.options)) return "Never delegate at `max` effort; use a stronger model instead.";
	if (!target.environmentId && (!isObject(input) || input.isolation !== "worktree"))
		return 'Set isolation: "worktree" when delegating locally in a Quest checkout.';
	if (!tree || (!target.environmentId && !envSession(env, "agy"))) return null;
	if ([target.providerInstanceId, target.model].every((field) => typeof field === "string" && field.trim() !== ""))
		return null;
	return "Set both target.providerInstanceId and target.model when delegating remotely or from Antigravity.";
}

export function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Keep the GitHub repositories the checkout's origin fetches from and pushes to, as Quest resolves them, and its
 * branch for the session, so its record still names them once the checkout is deleted, for as long as its transcript
 * stays. A checkout whose origin neither fetches from nor pushes to GitHub has no PR for a record to name, so nothing
 * is kept.
 */
export function keepStart(
	root: string,
	harness: string,
	session: string,
	transcript: string,
	env: NodeJS.ProcessEnv,
	entry?: string[],
): void {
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
	saveStarted(
		env,
		harness,
		session,
		{
			origin,
			repositories,
			branch: branch === "" ? null : branch,
			transcript,
		},
		undefined,
		entry,
	);
}

/**
 * The shared SessionStart/SubagentStart context injected for Claude Code, Codex, and Antigravity in a Quest checkout:
 * rules, stub-drift note, optional extra harness line (such as Codex's polling guidance), primary language packs,
 * nested `AGENTS.md` index, orchestrator decision-mode note, and runaway-session rotation notice.
 */
export function sessionContext(
	root: string,
	options: {
		env: NodeJS.ProcessEnv;
		harness: "claude" | "codex" | "agy";
		session?: string;
		extra?: string;
	},
): string {
	// The rules load even when the stub comparison cannot read the checkout, such as a symlink loop.
	let note = "";
	try {
		const { errors, absent } = stubFindings(checkout(root));
		const stubs = errors.length + absent.length;
		if (stubs > 0)
			note = `\nQuest found ${stubs} skill stub issues here (\`quest check\` lists them). With consent, update Quest before running \`quest init\` in a PR. Check the diff for unintended skill removals.\n`;
	} catch {
		// The error can quote checkout-controlled file names, which stay out of the rules.
		note = `\nQuest could not compare the stubs here with quest ${version}'s; run \`quest check\` for why.\n`;
	}
	const languages = languageContext(root);
	const nested = nestedInstructionsContext(root);
	const repository = repositoryContext(root);
	const runaway =
		options.session !== undefined && isCachedRunawaySession(options.env, options.harness, options.session);
	const parts = [
		`${LOADED_NOTE}${CONTEXT}${note}`,
		...(options.extra ? [options.extra] : []),
		...(languages === "" ? [] : [languages]),
		...(nested === "" ? [] : [nested]),
		...(repository === "" ? [] : [repository]),
		...(runaway ? [RUNAWAY_ROTATION_NOTICE] : []),
	];
	return parts.join("\n");
}
