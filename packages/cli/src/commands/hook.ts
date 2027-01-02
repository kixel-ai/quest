import { readFileSync } from "node:fs";
import { Option } from "commander";
import { type Cli, DOCS } from "./cli";

/** Register `quest hook`. */
export function registerHook(cli: Cli): void {
	const { flushRecords, out, postingDeps, program, settle, warn } = cli;
	program
		.command("hook")
		.summary("Handle a Claude Code, Codex, or Antigravity hook event `quest setup` installed, read on stdin")
		.description(
			"Handle a hook event quest setup installed, whose JSON arrives on stdin. Claude Code and Codex handle " +
				"quest records route in any directory. Context and session records require a root AGENTS.md or CLAUDE.md " +
				"with a line starting with `Quests: ` or naming `quest context`. Agents run this command automatically.\n\n" +
				"SessionStart and SubagentStart add quest context. PreToolUse denies calls that break a checked " +
				"rule, naming it. For actions such as external GitHub writes, prefix the command with QUEST_USER_ASKED=1 only when the user asked. " +
				"Stop and SubagentStop hold a Claude Code turn while its gated commands, quest test, or quest wait run in the " +
				"background, though Stop holds none in a session someone attends, and queue the session's record.\n\n" +
				"Exits 1 on malformed input or an event it does not handle, where --harness agy denies the call instead.\n\n" +
				`${DOCS}/agents.md#configure-your-agent`,
		)
		.addOption(
			new Option("--harness <harness>", "The agent whose event it is")
				.choices(["claude", "codex", "agy"])
				.default("claude"),
		)
		.action(async ({ harness }: { harness: "claude" | "codex" | "agy" }) => {
			const { resumeHolds } = await import("../pr/hold-owners");
			const { agyHook } = await import("../quest/hooks/agy");
			const { hook: handleHook } = await import("../quest/hooks/dispatch");
			const { callingSession } = await import("../sys/session");

			if (harness === "agy") {
				out.stdout(agyHook(readFileSync(0, "utf8"), process.env, flushRecords, process.platform, out.entry, warn));
				return;
			}
			const input = JSON.parse(readFileSync(0, "utf8"));
			out.stdout(
				handleHook(input, {
					env: process.env,
					entry: out.entry,
					codex: harness === "codex",
					flush: flushRecords,
				}),
			);
			if (input.hook_event_name !== "SessionStart" || typeof input.session_id !== "string") return;
			const variable = harness === "codex" ? "CODEX_THREAD_ID" : "CLAUDE_CODE_SESSION_ID";
			const { pid } = callingSession({ CLAUDE_PID: process.env.CLAUDE_PID, [variable]: input.session_id });
			const resumed = { harness, session: input.session_id, pid };
			settle(
				resumeHolds(resumed, postingDeps).catch((error: unknown) =>
					warn(`cannot renew this session's holds: ${error instanceof Error ? error.message : String(error)}`),
				),
				() => 0,
			);
		});
}
