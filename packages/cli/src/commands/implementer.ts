// `quest implementer`: the running session's Implementer line.

import { homedir } from "node:os";
import { Option } from "commander";
import { nonEmpty } from "./arguments";
import { type Cli, DOCS } from "./cli";

/** Register `quest implementer`. */
export function registerImplementer(cli: Cli): void {
	const { print, program } = cli;
	program
		.command("implementer")
		.summary("Print the running agent session's Implementer line, read from its transcript")
		.description(
			"Print the `Implementer: <harness>, <model>, <effort>` line of the running agent session, naming the " +
				"model and effort with the most spend in its transcript, or in Antigravity its routed entry. In Claude Code, run it outside any `sh -c` script " +
				"with quest setup's hook installed. Fails outside an agent session, without token-max, or when the " +
				"session cannot be told apart.\n\n" +
				`${DOCS}/routing.md`,
		)
		.addOption(new Option("--claude-session <id>").argParser(nonEmpty).hideHelp())
		.action(async (options: { claudeSession?: string }) => {
			const { implementerLine, invokingSession, sessionWriter } = await import("../telemetry/implementer");
			const { runTokenMax } = await import("../telemetry/sessions");
			const writer = sessionWriter(invokingSession(process.env, options.claudeSession), {
				env: process.env,
				home: homedir(),
				sessions: runTokenMax,
			});
			print(implementerLine(writer));
		});
}
