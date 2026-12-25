// `quest schema`: what each read command's `--json` prints, from the schemas the commands themselves declare.

import { toJsonSchema } from "@kixel-ai/quest-protocol/schema";
import type { Command } from "commander";
import { type Cli, JsonOption, UsageError } from "./cli";

/** Every command under `parent` that takes `--json`, by its name after `quest`, with what loads the schema of its output. */
function outputs(parent: Command, prefix = ""): Map<string, JsonOption<unknown>["output"]> {
	const found = new Map<string, JsonOption<unknown>["output"]>();
	for (const command of parent.commands) {
		const name = `${prefix}${command.name()}`;
		const json = command.options.find((option) => option instanceof JsonOption);
		if (json) found.set(name, json.output);
		for (const [below, output] of outputs(command, `${name} `)) found.set(below, output);
	}
	return found;
}

/** Register `quest schema`. */
export function registerSchema(cli: Cli): void {
	const { print, program } = cli;
	program
		.command("schema")
		.summary("Print the JSON Schema of what a command's --json prints")
		.description(
			"Print the JSON Schema of what a command's --json prints, or list the commands that take --json with " +
				"no command. Where a command prints one object per line, the schema is each object's.\n\n" +
				"Exits 0 when done and 2 for a command that takes no --json.",
		)
		.argument("[command...]", "Command whose output to describe, such as unblocked or pr view")
		.action(async (words: string[]) => {
			const all = outputs(program);
			if (words.length === 0) {
				for (const name of all.keys()) print(name);
				return;
			}
			const name = words.join(" ");
			const output = all.get(name);
			if (output === undefined)
				throw new UsageError(`quest ${name} has no --json output; these do: ${[...all.keys()].join(", ")}`);
			print(JSON.stringify(toJsonSchema(await output()), null, 2));
		});
}
