// What Quest's hook modules share: the installed entries, the settings files, and a hook's input.

import type { Ancestor } from "../../sys/session";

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

export type Json = Record<string, unknown>;

/** The fields of a Claude Code or Codex hook's JSON input that `quest hook` reads. */
export interface HookInput {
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
export interface HookDependencies {
	env: NodeJS.ProcessEnv;
	/** The installed Quest entry, so detached maintenance starts the same executable. */
	entry?: string[];
	/** Whether Codex runs the hook (`quest hook --harness codex`). */
	codex?: boolean;
	/** The platform the harness runs on; this one when absent. */
	platform?: NodeJS.Platform;
	/** Start a records flush in the background once a stop queued a record; absent under test. */
	flush?: () => void;
	/** The processes above this hook, read only when a check needs them; this process's own when absent. */
	ancestors?: () => Ancestor[];
}
