// `quest records route`: a delegated session's routing and role.

import { InputError } from "@kixel-ai/quest-core/errors";
import { type Command, Option } from "commander";
import { namedHarness, type RouteOptions, routeCommand, routeOptions } from "../../telemetry/route-command";
import { nonEmpty } from "../arguments";
import { type Cli, UsageError } from "../cli";

/**
 * The harness of the session a routing call runs in: Claude Code's when its hook named the session, else the only one
 * the environment names. A session one harness starts inherits the other's variable, so among several the call's own
 * `given` harness decides.
 */
async function runningHarness(
	env: NodeJS.ProcessEnv,
	claudeSession: string | undefined,
	given: string | undefined,
): Promise<string> {
	if (claudeSession) return "claude";
	const { envSessions } = await import("../../sys/session");
	const named = envSessions(env).map(({ harness }) => harness);
	if (named.length === 1) return named[0]!;
	// A Codex call its hook missed fails either way, and naming the hook says more than the environment.
	if (given !== undefined && (named.includes(given) || given === "codex")) return given;
	throw new UsageError(
		named.length === 0
			? "the environment names no agent session"
			: `the environment names sessions of ${named.join(" and ")}, so which is calling cannot be told; route with --harness or --entry`,
	);
}

/** Register `quest records route` on `parent`. */
export function registerRoute(cli: Cli, parent: Command): void {
	const { out } = cli;
	routeCommand(parent.command("route"))
		.addOption(new Option("--claude-session <id>").argParser(nonEmpty).hideHelp())
		.action(async (options: RouteOptions & { claudeSession?: string }) => {
			const given = namedHarness(options);
			const harness = await runningHarness(process.env, options.claudeSession, given);
			const route = routeOptions(options, harness);
			if (harness === "codex") {
				// Quest's trusted Codex hook rewrites this call, so reaching here means Codex skipped or never ran it.
				throw new InputError(
					"Quest's Codex PreToolUse hook did not intercept this routing call; check it with `quest setup status` " +
						"and trust it with /hooks in Codex, then run the command alone in its own Bash call with literal arguments",
				);
			}
			if (harness === "agy") {
				const { envSession } = await import("../../sys/session");
				const { saveRoute } = await import("../../review/routing");
				saveRoute(process.env, "agy", envSession(process.env, "agy")!, route, out.entry);
				return;
			}
			if (!options.claudeSession)
				throw new UsageError(
					"run the routing command in a Bash call, outside any `sh -c` script, with the Quest hook installed",
				);
			const { saveRoute } = await import("../../review/routing");
			saveRoute(process.env, "claude", options.claudeSession, route, out.entry);
		});
}
