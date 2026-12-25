import { InputError, PASSED_REASONS, type Routing, SIZES } from "@kixel-ai/quest-core";
import { Command, InvalidArgumentError, Option } from "commander";
import { HARNESSES } from "../review/harness";
import { ARM_NAMES, type Model } from "../review/models";
import { SESSION_ROLES, type SessionRole, saveRole, saveRouting } from "../review/routing";

/** Options shared by the shell command and the trusted Codex hook. */
export type RouteOptions = Partial<Routing["picked"]> & {
	size?: Routing["size"];
	role?: SessionRole;
	arm?: Routing["arm"];
	cohort?: Routing["cohort"];
	passed?: Routing["passed"];
};

/** The routing command and its argument validation. */
export function routeCommand(command = new Command("route")): Command {
	return command
		.summary("Record the current agent session's routing and role")
		.description(
			"Run the briefed command before starting work in a delegated session. A records flush reads the routing " +
				"from this host. A session with no briefed routing, such as one a person started, records its role alone " +
				"with --role and no other option; otherwise give --size, --harness, --model, and --effort. " +
				"Give --arm and --cohort together when the session runs a writer A/B arm. " +
				"Repeat --passed in rank order, using these reasons: " +
				PASSED_REASONS.join(", ") +
				". Use missing when no supported dispatch path can run the entry. Run it as a standalone Bash call " +
				"with quest setup's PreToolUse hook installed. Codex's trusted hook records it outside the sandbox; " +
				"a Codex call that reaches quest instead fails; quest setup --status shows why Codex skipped the hook. " +
				"Claude Code's hook supplies the session ID, and Antigravity reads ANTIGRAVITY_CONVERSATION_ID.",
		)
		.addOption(new Option("--size <size>", "Size or review level that ranked the entry").choices(SIZES))
		.addOption(new Option("--harness <name>", "Harness running this session").choices(HARNESSES))
		.option("--model <model>", "Model of the selected entry")
		.option("--effort <effort>", "Reasoning effort of the selected entry")
		.addOption(
			new Option("--role <role>", "What this session does, which its record names over its branch").choices(
				SESSION_ROLES,
			),
		)
		.addOption(new Option("--arm <arm>", "Writer A/B arm").choices(ARM_NAMES))
		.option("--cohort <cohort>", "Writer A/B cohort")
		.option("--passed <harness/model/effort=reason>", "An entry passed over, with its reason", passedEntry)
		.allowExcessArguments(false);
}

/** What these options record: the session's routing, its role, or both, for the routing store to validate and save. */
export function routeOptions({ role, arm = null, cohort = null, passed = [], ...entry }: RouteOptions): {
	routing: Routing | null;
	role: SessionRole | null;
} {
	const { size, harness, model, effort } = entry;
	const routed = [size, harness, model, effort, arm, cohort].some((value) => value != null) || passed.length > 0;
	if (role !== undefined && !routed) return { routing: null, role };
	if (size === undefined || harness === undefined || model === undefined || effort === undefined) {
		const missing = (["size", "harness", "model", "effort"] as const).filter((name) => entry[name] === undefined);
		throw new InputError(
			`missing ${missing.map((name) => `--${name}`).join(", ")}; give --size, --harness, --model, and --effort together, or --role alone`,
		);
	}
	if (effort === "max") throw new InputError("max is never run; use a stronger model instead");
	return {
		routing: {
			size,
			picked: { harness, model, effort },
			arm,
			cohort,
			...(arm !== null && cohort !== null && { experiments: { [cohort]: arm } }),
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
	{ role, arm = null, cohort = null, passed = [] }: Pick<RouteOptions, "role" | "arm" | "cohort" | "passed"> = {},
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
		...passed.map((each) => ["--passed", `${each.harness}/${each.model}/${each.effort}=${each.reason}`]),
	];
	return ["quest records route", ...flags.flat()].join(" ");
}

/** One passed entry, appended in the order the coordinator ranked it. */
export function passedEntry(value: string, previous: Routing["passed"] = []): Routing["passed"] {
	const match = /^([^/]+)\/(.+)\/([^/=]+)=([^=]+)$/.exec(value);
	const reason = PASSED_REASONS.find((reason) => reason === match?.[4]);
	if (!match || !reason) throw new InvalidArgumentError("give harness/model/effort=reason with a listed reason");
	return [...previous, { harness: match[1]!, model: match[2]!, effort: match[3]!, reason }];
}
