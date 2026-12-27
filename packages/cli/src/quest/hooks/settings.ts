// Quest's settings in the user's own Claude Code, Codex, and Antigravity settings, which `quest setup` writes.
// Repositories write no hooks, since their settings would bind every contributor, so a user opts in once for all their
// repositories. Every rule hook runs the same command and `hook` in dispatch.ts dispatches on the event, so a new hook
// is one more row in an agent's hooks and one more case there.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { which } from "../../sys/program";
import { AGY_HOOK_NAME, AGY_HOOKS, t3AntigravityConfigs, withNamedHook } from "./agy";
import { CLAUDE_ENV, CLAUDE_HOOKS, settingsPath } from "./claude";
import { CODEX_HOOK_COMMAND, CODEX_HOOKS, LEGACY_CODEX_HOOK_COMMAND } from "./codex";
import { HOOK_COMMAND, home, isObject, LEGACY_PACKS_HOOK_COMMAND } from "./shared";
import type { HookEntry, Json, Target } from "./types";

/**
 * Configure Claude Code when installed or configured, Codex's
 * `hooks.json` when its home directory exists, in `CODEX_HOME` when set, else
 * `~/.codex`; and Antigravity's `hooks.json` in `~/.gemini/config` and in
 * each T3 Code Antigravity profile's config directory, where they exist.
 */
export function targets(env: NodeJS.ProcessEnv = process.env): Target[] {
	const claudeSettings = settingsPath(env);
	const found: Target[] = [];
	if (which("claude", env) !== undefined || existsSync(dirname(claudeSettings)) || env.CLAUDE_CONFIG_DIR)
		found.push({ kind: "claude", name: "Claude Code", path: claudeSettings, hooks: CLAUDE_HOOKS });
	const codexHome = env.CODEX_HOME || join(home(env), ".codex");
	if (existsSync(codexHome))
		found.push({ kind: "codex", name: "Codex", path: join(codexHome, "hooks.json"), hooks: CODEX_HOOKS });
	for (const config of [join(home(env), ".gemini", "config"), ...t3AntigravityConfigs(env)])
		if (existsSync(config))
			found.push({ kind: "agy", name: "Antigravity", path: join(config, "hooks.json"), hooks: AGY_HOOKS });
	return found;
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
			handler.command === LEGACY_PACKS_HOOK_COMMAND ||
			handler.command === CODEX_HOOK_COMMAND ||
			handler.command === LEGACY_CODEX_HOOK_COMMAND ||
			handler.command.endsWith("quest worktree hook"))
	);
}
