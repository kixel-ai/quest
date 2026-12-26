import { SIZES } from "@kixel-ai/quest-core/doc";
import { EXCLUDED } from "@kixel-ai/quest-core/experiments";
import { InputError } from "@kixel-ai/quest-core/forge";
import { PASSED_REASONS, type Routing } from "@kixel-ai/quest-core/record";
import { parse, s } from "@kixel-ai/quest-protocol/schema";
import { Command, InvalidArgumentError, Option } from "commander";
import { HARNESSES } from "../review/harness";
import { ARM_NAMES, type Model, model } from "../review/models";
import { SESSION_ROLES, type SessionRole, saveRole, saveRouting } from "../review/routing";

/** Options shared by the shell command and the trusted Codex hook. */
export type RouteOptions = Partial<Routing["picked"]> & {
	size?: Routing["size"];
	entry?: Model;
	json?: Model;
	role?: SessionRole;
	arm?: Routing["arm"];
	cohort?: Routing["cohort"];
	excluded?: string | null;
	passed?: Routing["passed"];
};

/** The routing command and its argument validation. */
export function routeCommand(command = new Command("route")): Command {
	return command
		.summary("Record the current agent session's routing and role")
		.description(
			"Run the briefed command before starting work in a delegated session. A records flush reads the routing " +
				"from this host. A session with no briefed routing, such as one a person started, records its role alone " +
				"with --role, and --harness where the environment names several sessions; otherwise give --size and the entry, as --entry, --json, or --model with " +
				"--effort. The harness is the calling session's, and naming another fails. " +
				"Give --arm and --cohort together when the PR drew a writer A/B arm, whichever entry runs, or --excluded " +
				"with the cohort a start was kept out of on purpose. " +
				"Repeat --passed in rank order, using these reasons: " +
				PASSED_REASONS.join(", ") +
				". Use missing when no supported dispatch path can run the entry. Run it as a standalone Bash call " +
				"with quest setup's PreToolUse hook installed. Codex's trusted hook records it outside the sandbox; " +
				"a Codex call that reaches quest instead fails; quest setup --status shows why Codex skipped the hook. " +
				"Claude Code's hook supplies the session ID, and Antigravity reads ANTIGRAVITY_CONVERSATION_ID.",
		)
		.addOption(new Option("--size <size>", "Size or review level that ranked the entry").choices(SIZES))
		.addOption(
			new Option("--harness <name>", "Harness running this session, by default the one calling").choices(HARNESSES),
		)
		.option("--model <model>", "Model of the selected entry")
		.option("--effort <effort>", "Reasoning effort of the selected entry")
		.addOption(
			new Option("--entry <harness/model/effort>", "The selected entry, instead of --harness, --model, and --effort")
				.argParser(entryArgument)
				.conflicts(["json", "harness", "model", "effort"]),
		)
		.addOption(
			new Option(
				"--json <entry>",
				"The selected entry as quest models <size> --json or quest next --json prints it; its routeCommand, arm, and cohort are ignored, so give --size, --role, --arm, --cohort, --excluded, and --passed as flags",
			)
				.argParser(jsonEntry)
				.conflicts(["entry", "harness", "model", "effort"]),
		)
		.addOption(
			new Option("--role <role>", "What this session does, which its record names over its branch").choices(
				SESSION_ROLES,
			),
		)
		.addOption(new Option("--arm <arm>", "Writer A/B arm").choices(ARM_NAMES))
		.option("--cohort <cohort>", "Writer A/B cohort")
		.addOption(
			new Option("--excluded <cohort>", "Writer A/B cohort this start stays out of on purpose").conflicts([
				"arm",
				"cohort",
			]),
		)
		.option("--passed <harness/model/effort=reason>", "An entry passed over, with its reason", passedEntry)
		.allowExcessArguments(false);
}

/** The harness the options name, whichever way they give the entry. */
export const namedHarness = ({ entry, json, harness }: RouteOptions): string | undefined =>
	(entry ?? json)?.harness ?? harness;

/**
 * What these options record for a session of `running`: its routing, its role, or both, for the routing store to
 * validate and save.
 */
export function routeOptions(
	options: RouteOptions,
	running: string,
): { routing: Routing | null; role: SessionRole | null } {
	const { role, size, arm = null, cohort = null, excluded = null, passed = [] } = options;
	const harness = namedHarness(options);
	const { model, effort } = options.entry ?? options.json ?? options;
	if (harness !== undefined && harness !== running)
		throw new InputError(`this session runs in ${running}, not ${harness}; give the entry it runs`);
	const routed = [size, model, effort, arm, cohort, excluded].some((value) => value != null) || passed.length > 0;
	if (role !== undefined && !routed) return { routing: null, role };
	if (size === undefined || model === undefined || effort === undefined) {
		const missing = Object.entries({ size, model, effort }).filter(([, value]) => value === undefined);
		throw new InputError(
			`missing ${missing.map(([name]) => `--${name}`).join(", ")}; give --size with --entry, --json, or --model and --effort, or --role alone`,
		);
	}
	if (effort === "max") throw new InputError("max is never run; use a stronger model instead");
	return {
		routing: {
			size,
			picked: { harness: running, model, effort },
			arm,
			cohort,
			...(arm !== null && cohort !== null && { experiments: { [cohort]: arm } }),
			...(excluded !== null && { experiments: { [excluded]: EXCLUDED } }),
			passed,
		},
		role: role ?? null,
	};
}

/** Keep what {@link routeOptions} read for the session, its routing first since only that can be refused. */
export function saveRoute(
	env: NodeJS.ProcessEnv,
	harness: string,
	session: string,
	{ routing, role }: ReturnType<typeof routeOptions>,
): void {
	if (routing !== null) saveRouting(env, harness, session, routing);
	if (role !== null) saveRole(env, harness, session, role);
}

/** The standalone command a delegated session records `entry` with; each `passed` entry was ranked above it. */
export function routeLine(
	size: RouteOptions["size"],
	entry: Model,
	{
		role,
		arm = null,
		cohort = null,
		excluded = null,
		passed = [],
	}: Pick<RouteOptions, "role" | "arm" | "cohort" | "excluded" | "passed"> = {},
): string {
	const flags = [
		["--size", size],
		["--harness", entry.harness],
		["--model", entry.model],
		["--effort", entry.effort],
		...(role !== undefined ? [["--role", role]] : []),
		...(arm !== null && cohort !== null
			? [
					["--arm", arm],
					["--cohort", cohort],
				]
			: []),
		...(excluded !== null ? [["--excluded", excluded]] : []),
		...passed.map((each) => ["--passed", `${each.harness}/${each.model}/${each.effort}=${each.reason}`]),
	];
	return ["quest records route", ...flags.flat()].join(" ");
}

/** An entry given as `harness/model/effort`. */
export function entryArgument(value: string): Model {
	const match = /^([^/]+)\/(.+)\/([^/]+)$/.exec(value);
	const harness = HARNESSES.find((name) => name === match?.[1]);
	if (!match || !harness) throw new InvalidArgumentError(`give harness/model/effort, harness ${HARNESSES.join(", ")}`);
	return { harness, model: match[2]!, effort: match[3]! };
}

const printedEntry = s.object({ ...model.shape, routeCommand: s.ignored(), arm: s.ignored(), cohort: s.ignored() });

/** An entry given as the JSON object Quest prints for it. */
function jsonEntry(value: string): Model {
	try {
		return parse(printedEntry, JSON.parse(value), "entry");
	} catch (error) {
		throw new InvalidArgumentError((error as Error).message);
	}
}

/** One passed entry, appended in the order the coordinator ranked it. */
export function passedEntry(value: string, previous: Routing["passed"] = []): Routing["passed"] {
	const match = /^([^/]+)\/(.+)\/([^/=]+)=([^=]+)$/.exec(value);
	const reason = PASSED_REASONS.find((reason) => reason === match?.[4]);
	if (!match || !reason) throw new InvalidArgumentError("give harness/model/effort=reason with a listed reason");
	return [...previous, { harness: match[1]!, model: match[2]!, effort: match[3]!, reason }];
}
