// Bash runs each generated command against the same tracing stubs the hook oracle uses.
// The marker reaching the tool's argv distinguishes a literal dollar from an expansion.
import { expect, test } from "bun:test";
import { selectsWorkspace } from "@kixel-ai/quest-core/manifest-validate";
import * as fc from "fast-check";
import { oracleShell, startOracle } from "./shell-oracle";

const shell = oracleShell("posix");
const wrapper = fc.constantFrom(
	"",
	"time -p ",
	"quest gate ",
	"quest gate --tail 3 -- ",
	"env FOO=1 ",
	"nice -n 1 ",
	"mbx exec ",
	"mise exec -- ",
	"xvfb-run -a -s '-screen 0 800x600x24' ",
);
const selection = fc.constantFrom(
	"",
	"$VAR",
	`'\${VAR}'`,
	"$'$VAR'",
	'"$VAR"',
	"\\$VAR",
	'"\\$VAR"',
	`"\${VAR}"`,
	"$QUEST_UNITS",
	"'$QUEST_UNITS'",
	"$OTHER",
);
const tools = fc.oneof(
	fc.record({
		kind: fc.constant("cargo" as const),
		tool: fc.constantFrom("cargo", "'cargo'", "ca\\rgo", "mbx"),
		flag: fc.constantFrom("--workspace", "--all", "'--all'", "--all-targets", "-- --workspace"),
	}),
	fc.record({
		kind: fc.constant("js" as const),
		tool: fc.constantFrom("bun", '"bun"'),
		flag: fc.constantFrom("--workspaces", "--filter='*'", '-F "*"', "--filter web", "-- --workspaces"),
	}),
);
test.if(shell !== null)("workspace validation agrees with Cargo and Bun argv across wrappers and quotes", async () => {
	const oracle = await startOracle("posix", shell!);
	await fc.assert(
		fc.asyncProperty(
			tools,
			fc.array(wrapper, { maxLength: 3 }),
			selection,
			fc.constantFrom("", "echo '$QUEST_UNITS'; ", "# $QUEST_UNITS\n"),
			fc.boolean(),
			async ({ kind, tool, flag }, prefixes, argument, before, script) => {
				const cargo = kind === "cargo";
				const variable = cargo ? "QUEST_CARGO_PACKAGES" : "QUEST_BUN_FILTERS";
				const other = cargo ? "QUEST_BUN_FILTERS" : "QUEST_CARGO_PACKAGES";
				const arg = argument.replace("VAR", variable).replace("OTHER", other);
				// A package script named `quest` is also a wrapper the validator looks behind.
				const command = script && !cargo ? `${tool} run ${flag} quest ${arg}` : `${tool} test ${flag} ${arg}`;
				const run = `${before}${prefixes.join("")}${command}`;
				const calls = await oracle.run(
					`export QUEST_UNITS=selected ${variable}=selected ${other}=other; ${run}`,
					oracle.quest,
				);
				const traced = calls.filter((call) => call.program === (cargo ? "cargo" : "bun"));
				expect(traced, run).toHaveLength(1);
				const { args } = traced[0]!;
				const flags = args.slice(0, args.includes("--") ? args.indexOf("--") : args.length);
				const whole = cargo
					? flags.includes("--all") || flags.includes("--workspace")
					: flags.includes("--workspaces") ||
						flags.includes("--filter=*") ||
						flags.some((word, i) => word === "-F" && flags[i + 1] === "*");
				expect(selectsWorkspace(run, kind), run).toBe(whole && !args.includes("selected"));
			},
		),
		{ seed: 20270101, numRuns: 150 },
	);
});
