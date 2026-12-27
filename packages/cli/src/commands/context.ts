// `quest context`: the engineering rules, and the topic packs loaded on demand.

import { CONTEXT_PACKS, repositoryContext } from "../quest/context";
import { type Cli, DOCS, UsageError } from "./cli";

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
		.action(async (names: string[], options: { list?: boolean }) => {
			if (options.list && names.length > 0) throw new UsageError("--list takes no names");
			if (options.list) {
				for (const pack of CONTEXT_PACKS) print(`${pack.name} - ${pack.description}`);
				return;
			}
			if (names.length === 0) {
				const { CONTEXT } = await import("../quest/skills");
				const { CHECKED_CONTEXT } = await import("../quest/rules");
				const repository = repositoryContext(program.opts<{ root: string }>().root);
				return out.stdout(`${CONTEXT}\n${CHECKED_CONTEXT}${repository === "" ? "" : `\n${repository}\n`}`);
			}
			const { contextPacks } = await import("../quest/context");
			try {
				out.stdout(contextPacks(names));
			} catch (error) {
				throw new UsageError(error instanceof Error ? error.message : String(error));
			}
		});
}
