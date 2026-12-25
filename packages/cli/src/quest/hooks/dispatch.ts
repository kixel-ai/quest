// `quest hook` for Claude Code and Codex: one case per event.

import { compactedLoop, logCompaction, resumeCommand, spentLoop } from "../../pr/loop";
import { version } from "../../sys/version";
import { isCachedRunawaySession } from "../../telemetry/health";
import { cachedStale } from "../../telemetry/release";
import { queue } from "../../telemetry/send";
import { languageContext } from "../context";
import { attended, broken, pinPush, questRoot, reachedRoot, runningTasks, type StopInput } from "../rules";
import { checkout, stubFindings } from "../setup";
import { CONTEXT } from "../skills";
import { CLAUDE_DELEGATE, claudeRoute } from "./claude";
import { CODEX_DELEGATE, CODEX_POLL_RULE, codexRoute, reachHead } from "./codex";
import { delegationDenied, keepStart } from "./shared";
import type { HookDependencies, HookInput } from "./types";

/** Heads the injected rules, so agents do not run `quest context` for them again. */
export const LOADED_NOTE =
	"(`quest context` is already loaded for this session; do not run it again except to print a topic pack.)\n\n";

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
				const stubs = stubFindings(checkout(root)).length;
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
			const call = { tool: value.tool_name, input: value.tool_input };
			const inside = questRoot(value.cwd) !== null;
			const reached = inside ? null : reachedRoot(call, value.cwd);
			if (inside || reached !== null) {
				const rules = broken(call, value.cwd, reached);
				if (rules.length) return deny(rules.join("\n"));
			}
			if (inside) {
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
