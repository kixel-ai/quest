// `quest hook` for Claude Code and Codex: one case per event.

import { readStarted } from "../../review/routing";
import { version } from "../../sys/version";
import { isCachedRunawaySession } from "../../telemetry/health";
import { queue, TranscriptNotFoundError } from "../../telemetry/queue";
import { cachedStale } from "../../telemetry/release";
import { languageContext, repositoryContext } from "../context";
import { attended, broken, callSyntax, pinPush, questRoot, reachedRoot, runningTasks, type StopInput } from "../rules";
import { checkout, stubFindings } from "../setup";
import { CONTEXT } from "../skills";
import { CLAUDE_DELEGATE, CLAUDE_TOOL_CALL, claudeRoute, isClaudeMcp, routeCalls } from "./claude";
import {
	CODEX_DELEGATE,
	CODEX_POLL_RULE,
	CODEX_TOOL_CALL,
	codexCaller,
	codexRoute,
	questionDenied,
	reachHead,
} from "./codex";
import { nestedAgentsContext, resetNestedAgents } from "./nested-agents";
import { delegationDenied, keepStart } from "./shared";
import type { HookDependencies, HookInput } from "./types";

/** Heads the injected rules, so agents do not run `quest context` for them again. */
export const LOADED_NOTE =
	"(`quest context` is already loaded for this session; do not run it again except to print a topic pack.)\n\n";

/** Notice alerting a session whose spend the server flags as runaway. */
export const RUNAWAY_ROTATION_NOTICE =
	"quest: this session's spend is runaway (this-session-runaway rotate). A coordinator running a quest loop saves with `quest loop --save` and keeps going; any other session wraps up and asks the user to continue in a fresh one.";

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
 * rule as the reason, even from outside such a repository when the call reaches
 * into one (see `reachedRoot`), and rewrites a `git push` that `pinPush` reads to name its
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
			const harness = deps.codex === true ? "codex" : "claude";
			let lifecycleNotice: string | undefined;
			if (
				!deps.codex &&
				event === "SessionStart" &&
				(value.source === "clear" || value.source === "compact") &&
				typeof value.session_id === "string"
			)
				try {
					resetNestedAgents(deps.env, harness, value.session_id);
				} catch (error) {
					lifecycleNotice = `quest: cannot reset nested AGENTS.md state: ${error instanceof Error ? error.message : String(error)}`;
				}
			const root = questRoot(value.cwd);
			if (root === null) return "";
			// The rules load even when the stub comparison cannot read the checkout, such as a symlink loop.
			let note = "";
			try {
				const stubs = stubFindings(checkout(root)).length;
				if (stubs > 0)
					note = `\nQuest found ${stubs} skill stub issues here (\`quest check\` lists them). With consent, update Quest before running \`quest init\` in a PR. Check the diff for unintended skill removals.\n`;
			} catch {
				// The error can quote checkout-controlled file names, which stay out of the rules.
				note = `\nQuest could not compare the stubs here with quest ${version}'s; run \`quest check\` for why.\n`;
			}
			const languages = languageContext(root);
			const repository = repositoryContext(root);
			const runaway =
				event === "SessionStart" &&
				typeof value.session_id === "string" &&
				isCachedRunawaySession(deps.env, harness, value.session_id);
			const told: string[] = lifecycleNotice === undefined ? [] : [lifecycleNotice];
			const parts = [
				`${LOADED_NOTE}${CONTEXT}${note}`,
				...(deps.codex ? [CODEX_POLL_RULE] : []),
				...(languages === "" ? [] : [languages]),
				...(repository === "" ? [] : [repository]),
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
					keepStart(root, harness, id, value.transcript_path, deps.env, deps.entry);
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
			const wrapped = value.tool_name === (deps.codex ? CODEX_TOOL_CALL : CLAUDE_TOOL_CALL);
			if (wrapped || value.tool_name === (deps.codex ? CODEX_DELEGATE : CLAUDE_DELEGATE)) {
				const reason = delegationDenied(value.cwd, wrapped ? "tool_call" : "delegate_task", value.tool_input, deps.env);
				return reason === null ? "" : deny(reason);
			}
			const respond = (result: object | undefined) => {
				const harness = deps.codex ? "codex" : "claude";
				if (typeof value.session_id === "string" && isCachedRunawaySession(deps.env, harness, value.session_id))
					result = {
						...result,
						additionalContext:
							result && typeof (result as { additionalContext?: unknown }).additionalContext === "string"
								? `${(result as { additionalContext: string }).additionalContext}\n\n${RUNAWAY_ROTATION_NOTICE}`
								: RUNAWAY_ROTATION_NOTICE,
					};
				return result === undefined ? "" : JSON.stringify({ hookSpecificOutput: { hookEventName: event, ...result } });
			};
			const syntax = callSyntax(value.tool_name, deps.codex, deps.platform);
			const call = { tool: value.tool_name, input: value.tool_input, syntax };
			const inside = questRoot(value.cwd) !== null;
			const question = inside && deps.codex ? questionDenied(value, deps.env) : null;
			if (question !== null) return deny(question);
			const reached = inside ? null : reachedRoot(call, value.cwd);
			if (inside || reached !== null) {
				try {
					const rules = broken(call, value.cwd, reached, deps.env);
					if (rules.length) return deny(rules.join("\n"));
				} catch (error) {
					return deny(`Cannot check this command: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			if (inside || reached !== null) {
				if (
					inside &&
					!deps.codex &&
					(value.tool_name === "Edit" ||
						value.tool_name === "Write" ||
						value.tool_name === "MultiEdit" ||
						value.tool_name === "NotebookEdit")
				) {
					try {
						const context = nestedAgentsContext(
							value as Required<Pick<HookInput, "cwd" | "tool_name" | "tool_input">> &
								Pick<HookInput, "session_id" | "agent_id">,
							deps.env,
							questRoot(value.cwd)!,
						);
						if (context !== undefined) return respond({ additionalContext: context });
					} catch (error) {
						return respond({
							additionalContext: `quest: nested AGENTS.md injection unavailable: ${error instanceof Error ? error.message : String(error)}`,
						});
					}
				}
				// Both harnesses send the directory the call runs in as `cwd`, a Codex call's own `workdir` included.
				const { command } = value.tool_input;
				const shell = value.tool_name === "Bash" || value.tool_name === "PowerShell";
				if (shell && typeof command === "string") {
					const pinned = pinPush(command, value.cwd, syntax);
					const input = pinned ? { ...value.tool_input, command: pinned.command } : value.tool_input;
					if (deps.codex) {
						if (pinned && routeCalls(pinned.command, syntax).length)
							return deny("Give the briefed routing command as one Bash call with literal arguments.");
						// Codex takes a rewrite only beside an allow, which skips none of its own approvals.
						return respond(
							pinned
								? { permissionDecision: "allow", updatedInput: input }
								: codexRoute(input, command, codexCaller(value), deps.env, deps.entry),
						);
					}
					if (pinned) return respond(claudeRoute({ ...value, tool_input: input }) ?? { updatedInput: input });
				}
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
		const queued = queue({ harness, session, transcript, cwd: value.cwd! }, deps.env, { quiet, entry: deps.entry });
		notices = queued.notices;
		if (queued.queued) deps.flush?.();
	} catch (error) {
		if (
			quiet &&
			harness === "claude" &&
			error instanceof TranscriptNotFoundError &&
			readStarted(deps.env, harness, session) === null &&
			isClaudeMcp(deps)
		)
			return "";
		if (quiet) throw error;
		notices = [`quest: cannot queue this session's record: ${error instanceof Error ? error.message : String(error)}`];
	}
	if (value.hook_event_name === "Stop" && isCachedRunawaySession(deps.env, harness, session))
		notices = [...notices, RUNAWAY_ROTATION_NOTICE];
	return notices.length ? JSON.stringify({ systemMessage: notices.join("\n") }) : "";
}
