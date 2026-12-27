import { type Cli, DOCS, JsonOption } from "./cli";

/** Register `quest run`. */
export function registerRun(cli: Cli): void {
	const { out, printJson, program, root, settle } = cli;
	program
		.command("run")
		.summary("List or run a quest.toml task")
		.description(
			"List built-in shorthands and quest.toml tasks with no name, or run one task with its positional and flag " +
				"arguments forwarded. Interactive [tasks.*] entries inherit the terminal and run their `after` prerequisites. " +
				"Built-ins are check, test, gate, ci, fix, and fmt, and an explicit task with one of those names overrides it.\n\n" +
				`${DOCS}/ci.md#run-interactive-tasks`,
		)
		.argument("[task]", "Task to run")
		.argument("[args...]", "Arguments forwarded to the task")
		.option("--list", "List tasks, even when a task name is supplied")
		.addOption(new JsonOption(async () => (await import("../ci/run")).runOutput, "Print the task list as JSON"))
		.allowUnknownOption()
		.action((task: string | undefined, args: string[], options: { list?: boolean; json?: boolean }) => {
			settle(
				import("../ci/run").then(async ({ run, runOutput }) => {
					const result = await run(root(), options.list ? undefined : task, args, {
						stdout: out.stdout,
						stderr: out.stderr,
						env: process.env,
					});
					if (typeof result === "number") return result;
					if (options.json) printJson(runOutput, result);
					else {
						for (const group of ["builtin", "task", "test", "setup"] as const) {
							const entries = result.tasks.filter((item) => item.kind === group);
							if (entries.length === 0) continue;
							out.stdout(`${group === "builtin" ? "Built-ins" : `[${group}s]`}\n`);
							for (const item of entries)
								out.stdout(`  ${item.name}${item.description ? ` - ${item.description}` : ""}\n`);
						}
					}
					return 0;
				}),
				(code) => code,
			);
		})
		.configureHelp({ sortSubcommands: true });
}
