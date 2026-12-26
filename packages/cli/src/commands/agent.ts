// What an agent reads: the guide, context, skills, and hooks.

import { readFileSync } from "node:fs";
import { Option } from "commander";
import { resumeHolds } from "../pr/hold-owners";
import { CONTEXT_PACKS, contextPacks } from "../quest/context";
import { agyHook } from "../quest/hooks/agy";
import { hook as handleHook } from "../quest/hooks/dispatch";
import { CHECKED_CONTEXT, USER_ASKED } from "../quest/rules";
import { CONTEXT, GUIDE, GUIDE_SECTIONS, guideSections, SKILLS, sectionHeading, skill } from "../quest/skills";
import { callingSession } from "../sys/session";
import { type Cli, DOCS, UsageError } from "./cli";

/** Register `quest guide`. */
export function registerGuide(cli: Cli): void {
	const { out, program } = cli;
	program
		.command("guide")
		.summary("Print the quest guide: the format, workflow, and rules agents follow")
		.description(
			"Print the quest guide: the format, workflow, and rules agents follow. Each skill already carries " +
				`the sections it needs. Name sections to print only those: ${GUIDE_SECTIONS.join(", ")}.`,
		)
		.argument("[section...]", "Sections to print, ignoring case")
		.action((sections: string[]) => {
			if (sections.length === 0) return out.stdout(GUIDE);
			for (const section of sections) {
				try {
					sectionHeading(section);
				} catch (error) {
					throw new UsageError(error instanceof Error ? error.message : String(error));
				}
			}
			out.stdout(`${guideSections(sections)}\n`);
		});
}

/** Register `quest context`. */
export function registerContext(cli: Cli): void {
	const { out, print, program } = cli;
	program
		.command("context")
		.summary("Print the engineering rules agents follow in every task, or on-demand topic packs")
		.description(
			"Print the engineering rules agents follow in every task, or the named topic packs: " +
				`${CONTEXT_PACKS.map((p) => p.name).join(", ")}. The hooks quest setup installs already add the ` +
				"rules and the checkout's primary language packs to each session.\n\n" +
				`${DOCS}/agents.md#configure-your-agent`,
		)
		.argument("[name...]", "Topic packs to print, ignoring case")
		.option("--list", "List available topic packs")
		.action((names: string[], options: { list?: boolean }) => {
			if (options.list && names.length > 0) throw new UsageError("--list takes no names");
			if (options.list) {
				for (const pack of CONTEXT_PACKS) print(`${pack.name} - ${pack.description}`);
				return;
			}
			if (names.length === 0) return out.stdout(`${CONTEXT}\n${CHECKED_CONTEXT}`);
			try {
				out.stdout(contextPacks(names));
			} catch (error) {
				throw new UsageError(error instanceof Error ? error.message : String(error));
			}
		});
}

/** Register `quest skill`. */
export function registerSkill(cli: Cli): void {
	const { out, print, program } = cli;
	program
		.command("skill")
		.summary("Print a skill's instructions, or list the skills with no name")
		.description(
			"Print a skill's instructions, with every skill and guide section it builds on, or list the skills " +
				"with no name. The stubs quest init writes run this, so the installed binary decides what an agent " +
				"follows.\n\n" +
				`${DOCS}/agents.md`,
		)
		.argument("[name]", "Skill to print")
		.action((name: string | undefined) => {
			if (name === undefined) {
				for (const s of SKILLS) print(`${s.name} - ${s.description}`);
				return;
			}
			const found = skill(name);
			if (!found) throw new UsageError(`no skill named ${name} (have: ${SKILLS.map((s) => s.name).join(", ")})`);
			out.stdout(found.instructions);
		});
}

/** Register `quest hook`. */
export function registerHook(cli: Cli): void {
	const { flushRecords, out, postingDeps, program, settle, warn } = cli;
	program
		.command("hook")
		.summary("Handle a Claude Code, Codex, or Antigravity hook event `quest setup` installed, read on stdin")
		.description(
			"Handle a hook event quest setup installed, whose JSON arrives on stdin, in a repository whose root " +
				"AGENTS.md or CLAUDE.md has a line starting with `Quests: ` or naming `quest context`. Agents run it; you do not need to.\n\n" +
				"SessionStart and SubagentStart add quest context. PreToolUse denies calls that break a checked " +
				`rule, naming it; a force-push, rebase, or single job log the user asked for passes with the ${USER_ASKED} prefix. ` +
				"Stop and SubagentStop hold a Claude Code turn while its gated commands or quest wait run in the " +
				"background, though Stop holds none in a session someone attends, and queue the session's record.\n\n" +
				"Exits 1 on malformed input or an event it does not handle, where --harness agy denies the call instead.\n\n" +
				`${DOCS}/agents.md#configure-your-agent`,
		)
		.addOption(
			new Option("--harness <harness>", "The agent whose event it is")
				.choices(["claude", "codex", "agy"])
				.default("claude"),
		)
		.addOption(new Option("--codex").hideHelp().conflicts(["harness", "agy"]))
		.addOption(new Option("--agy").hideHelp().conflicts("harness"))
		.action((options: { harness: "claude" | "codex" | "agy"; codex?: boolean; agy?: boolean }) => {
			const harness = options.codex ? "codex" : options.agy ? "agy" : options.harness;
			if (harness === "agy") {
				out.stdout(agyHook(readFileSync(0, "utf8"), process.env, flushRecords));
				return;
			}
			const input = JSON.parse(readFileSync(0, "utf8"));
			out.stdout(
				handleHook(input, {
					env: process.env,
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
