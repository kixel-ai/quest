// `quest context`: the engineering rules, and the topic packs loaded on demand.

import { CONTEXT_PACKS, languageContext, nestedInstructionsContext, repositoryContext } from "../quest/context";
import { type Cli, DOCS, UsageError } from "./cli";

/** Register `quest context`. */
export function registerContext(cli: Cli): void {
	const { out, print, program } = cli;
	program
		.command("context")
		.summary("Print the engineering rules agents follow in every task, or on-demand topic packs")
		.description(
			"Print the engineering rules agents follow in every task, or the named topic packs: " +
				`${CONTEXT_PACKS.map((p) => p.name).join(", ")}. The rules come with the checkout's primary language ` +
				"packs, nested AGENTS.md index, and leave out rules the calling agent's hooks are confirmed to check. " +
				"The hooks quest setup installs already add them to each Claude Code, Codex, and Antigravity session.\n\n" +
				`${DOCS}/agents.md#configure-your-agent`,
		)
		.argument("[name...]", "Topic packs to print, ignoring case")
		.option("--list", "List available topic packs")
		.action(async (names: string[], options: { list?: boolean }) => {
			if (options.list && names.length > 0) throw new UsageError("--list takes no names");
			if (options.list) {
				for (const pack of CONTEXT_PACKS) print(`${pack.name} - ${pack.description}`);
				return;
			}
			if (names.length === 0) {
				const { resolve } = await import("node:path");
				const { hooksActive } = await import("../quest/hooks/active");
				const { CHECKED_CONTEXT, questRoot } = await import("../quest/rules");
				const { CONTEXT } = await import("../quest/skills");
				const { checkoutRoot } = await import("../sys/path");
				const root = checkoutRoot(resolve(program.opts<{ root: string }>().root));
				// The hooks check calls only in a checkout that uses Quest.
				const checked = questRoot(root) !== null && (await hooksActive(process.env, root));
				const repository = repositoryContext(root);
				const parts = [
					CONTEXT,
					checked ? "" : CHECKED_CONTEXT,
					languageContext(root),
					nestedInstructionsContext(root),
					repository === "" ? "" : `${repository}\n`,
				];
				return out.stdout(parts.filter((part) => part !== "").join("\n"));
			}
			const { contextPacks } = await import("../quest/context");
			try {
				out.stdout(contextPacks(names));
			} catch (error) {
				throw new UsageError(error instanceof Error ? error.message : String(error));
			}
		});
}
