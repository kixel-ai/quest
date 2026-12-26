// `quest schema`: what each command that prints JSON prints, from the schemas the commands themselves declare.

import { toJsonSchema } from "@kixel-ai/quest-protocol/schema";
import type { Command } from "commander";
import { type Cli, JsonOption, UsageError } from "./cli";

/** Every command under `parent` that takes `--json`, by its name after `quest`, with what loads the schema of its output. */
function jsonOptions(parent: Command, prefix = ""): Map<string, JsonOption<unknown>["output"]> {
	const found = new Map<string, JsonOption<unknown>["output"]>();
	for (const command of parent.commands) {
		const name = `${prefix}${command.name()}`;
		const json = command.options.find((option) => option instanceof JsonOption);
		if (json) found.set(name, json.output);
		for (const [below, output] of jsonOptions(command, `${name} `)) found.set(below, output);
	}
	return found;
}

/** Register `quest schema`. */
export function registerSchema(cli: Cli): void {
	const { outputs, print, program } = cli;
	program
		.command("schema")
		.summary("Print the JSON Schema of the JSON a command prints")
		.description(
			"Print the JSON Schema of what a command's --json prints, or of what one that always prints JSON does, " +
				"such as gate status or loop. With no command, list every one it describes. Where a command prints one " +
				"object per line, the schema is each object's. `quest schema error` describes the object a failed --json " +
				"command prints as the last line of stderr.\n\n" +
				"Exits 0 when done and 2 for a command that prints no JSON.",
		)
		.argument("[command...]", "Command whose output to describe, such as unblocked, pr view, or gate status")
		// A listed command may hold its own flag, as `gate admit --probe` does.
		.allowUnknownOption()
		.action(async (words: string[]) => {
			const all = new Map([...jsonOptions(program), ...outputs]).set(
				"error",
				async () => (await import("./failure")).errorOutput,
			);
			if (words.length === 0) {
				for (const name of all.keys()) print(name);
				return;
			}
			const name = words.join(" ");
			const output = all.get(name);
			if (output === undefined)
				throw new UsageError(`quest ${name} prints no JSON; these do: ${[...all.keys()].join(", ")}`);
			print(JSON.stringify(toJsonSchema(await output()), null, 2));
		});
}
