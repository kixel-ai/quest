import { simpleCommands } from "./command";
import { header, includes, type ManifestTask, possibleAfter, type WorkspaceKind } from "./manifest-types";
import { programName, unwrap } from "./wrappers";
/** Why a task's `run` keeps it from the cache whatever its `cache` says, or null. */
export const unkeyedRun = ({ run }: Pick<ManifestTask, "run">): string | null =>
	// They stay out of the digest so a pass holds across tiers and rebases.
	/\bQUEST_(?:TIER|BASE)\b/.test(run)
		? "its run reads QUEST_TIER or QUEST_BASE, which no digest names; set cache = false on it"
		: null;

/** The variables `quest test` sets for every task, which a task's `environment` cannot replace. */
export const RESERVED = [
	"QUEST_BASE",
	"QUEST_BUN_FILTERS",
	"QUEST_CARGO_PACKAGES",
	"QUEST_TIER",
	"QUEST_PLATFORM",
	"QUEST_UNITS",
];

export const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Why a command cannot set the variable `name` in its environment, or null when it can. */
export const nameProblem = (name: string, reserved: readonly string[]): string | null =>
	!VARIABLE.test(name)
		? `\`${name}\` is not a variable name`
		: reserved.includes(name)
			? `quest test sets \`${name}\` itself`
			: null;

/** Why `task` cannot take the variable `name` over its `environment`, or null when it can. */
export function variableProblem(task: ManifestTask, name: string): string | null {
	return nameProblem(name, RESERVED) ?? (!task.ci && name.toUpperCase() === "CI" ? "`ci = false` strips `CI`" : null);
}

/**
 * The command behind wrappers, those of build and test scripts as well as the hooks', after each `bun run` of a `quest`
 * script around it, whose own options can name every package too.
 */
function workspaceCommands(words: string[], tool: "cargo" | "bun"): string[][] {
	const launchers: string[][] = [];
	for (;;) {
		const { argv } = unwrap(words, { bun: (args) => launchers.push(["bun", ...args]) });
		const name = programName(argv[0] ?? "");
		if (name === "mbx" && argv[1] !== "exec") {
			// mbx is also a Cargo proxy, e.g. mbx +stable test --workspace.
			return [...launchers, ["cargo", ...argv.slice(1)]];
		}
		if (name !== "flock" && name !== "xvfb-run" && name !== "mbx") {
			// An unknown wrapper can still mark its command with --. The tool's own -- ends option parsing.
			const separator = argv.indexOf("--");
			if (name === tool || separator < 0) return [...launchers, argv];
			words = argv.slice(separator + 1);
			continue;
		}
		let i = name === "mbx" ? 2 : 1;
		const values =
			name === "flock"
				? ["-w", "--timeout", "-E", "--conflict-exit-code"]
				: name === "mbx"
					? ["--project-root"]
					: [
							"-e",
							"--error-file",
							"-f",
							"--auth-file",
							"-n",
							"--server-num",
							"-p",
							"--xauth-protocol",
							"-s",
							"--server-args",
							"-w",
							"--wait",
						];
		while (argv[i]?.startsWith("-")) {
			const flag = argv[i++]!;
			if (flag === "--") break;
			if (values.includes(flag)) i++;
		}
		words = argv.slice(name === "flock" ? i + 1 : i);
	}
}

function wholeCommand(words: string[], tool: "cargo" | "bun"): boolean {
	if (programName(words[0] ?? "") !== tool) return false;
	for (let i = 1; i < words.length && words[i] !== "--"; i++) {
		const flag = words[i]!;
		if (tool === "cargo") {
			if (flag === "--workspace" || flag === "--all") return true;
		} else if (
			flag === "--workspaces" ||
			flag === "--filter=*" ||
			flag === "-F=*" ||
			((flag === "--filter" || flag === "-F") && words[i + 1] === "*")
		)
			return true;
	}
	return false;
}

/** Check direct Cargo and Bun invocations only. Scripts may consume the selection internally. */
export function selectsWorkspace(run: string, workspace: WorkspaceKind): boolean {
	const tool = workspace === "cargo" ? "cargo" : "bun";
	const selection = workspace === "cargo" ? "QUEST_CARGO_PACKAGES" : "QUEST_BUN_FILTERS";
	// The selection can reach the tool through an assignment, a substitution, or another branch.
	const parameters = new Set<string>();
	const commands = simpleCommands(run, "posix", parameters);
	if (parameters.has(selection) || parameters.has("QUEST_UNITS")) return false;
	return commands.some(({ argv }) => workspaceCommands(argv, tool).some((words) => wholeCommand(words, tool)));
}

interface Reader {
	source: string;
	problem(where: string, message: string): void;
}
/**
 * Note each report path two tasks declare that may run at once, which would collect each other's file: neither runs
 * after the other. Paths compare without case, as macOS and Windows checkouts name files.
 */
export function checkReports(read: Reader, tasks: ManifestTask[]): void {
	const byName = new Map(tasks.map((task) => [task.name, task]));
	/** Every task `task` always runs after, directly or not: a run whose units need no `unit_after` task waits on none. */
	const before = (task: ManifestTask, seen = new Set<string>()): Set<string> => {
		for (const name of task.after) {
			const first = byName.get(name);
			if (first === undefined || seen.has(name)) continue;
			seen.add(name);
			before(first, seen);
		}
		return seen;
	};
	const owners = new Map<string, { task: ManifestTask; path: string }[]>();
	for (const task of tasks) {
		read.source = task.sourceFile;
		for (const [key, path] of [
			["junit", task.junit],
			["metrics", task.metrics],
		] as const) {
			if (path === null) continue;
			const others = owners.get(path.toLowerCase()) ?? [];
			const clash = others.find(
				(other) =>
					other.task === task ||
					(task.platforms.some((platform) => other.task.platforms.includes(platform)) &&
						!before(task).has(other.task.name) &&
						!before(other.task).has(task.name)),
			);
			if (clash?.task === task) read.problem(`${header(task)} ${key}`, "is also the task's junit report");
			else if (clash !== undefined)
				read.problem(
					`${header(task)} ${key}`,
					`\`${clash.task.name}\` may run at the same time and also writes \`${clash.path}\``,
				);
			owners.set(path.toLowerCase(), [...others, { task, path }]);
		}
	}
}

/** The key of `task` that has it run after `name`, for a problem to name. */
const afterKey = (task: ManifestTask, name: string) => (task.after.includes(name) ? "after" : "unit_after");

/**
 * Note each `after` or `unit_after` entry naming no task, a test a run of the task's tier excludes (a later tier's, or for a weekly
 * test any other tier's), a test from a setup step, or one on fewer platforms that hands over no `outputs`, and each cycle.
 */
export function checkAfter(read: Reader, tasks: ManifestTask[]): void {
	const byName = new Map(tasks.map((task) => [task.name, task]));
	for (const task of tasks) {
		read.source = task.sourceFile;
		const entries = [
			...task.after.map((name) => ({ name, where: `${header(task)} after` })),
			...Object.entries(task.unitAfter).flatMap(([unit, after]) =>
				after.map((name) => ({ name, where: `${header(task)} unit_after ${unit}` })),
			),
		];
		for (const { name, where } of entries) {
			const first = byName.get(name);
			if (first === undefined) {
				read.problem(where, `no test or setup step is named \`${name}\``);
				continue;
			}
			// A setup step has no tier, so a test it pulled in could run outside its own.
			if (task.tier === null && first.tier !== null)
				read.problem(where, `\`${name}\` is a test; a setup step runs after only other setup steps`);
			// Otherwise a run of the task's tier would pull in a test that tier leaves out, and a diff could miss the
			// task, since a change reaches it only through producers its tier's run picks from.
			else if (task.tier !== null && first.tier !== null && !includes(task.tier, first.tier))
				read.problem(where, `\`${name}\` is a ${first.tier} test, which a ${task.tier} run must not pull in`);
			// A fast test finishes before any main task starts, so it cannot wait on one; setup steps run in either.
			if (task.phase === "fast" && first.phase === "main")
				read.problem(where, `\`${name}\` is a main-phase test, which a fast-phase test cannot run after`);
			const missing = task.platforms.filter((platform) => !first.platforms.includes(platform));
			if (missing.length > 0 && first.outputs.length === 0)
				read.problem(where, `\`${name}\` does not run on ${missing.join(", ")}`);
		}
	}
	// Depth-first, reporting each cycle once from the first task on it.
	const state = new Map<string, "open" | "done">();
	const visit = (task: ManifestTask, path: string[]) => {
		state.set(task.name, "open");
		for (const name of possibleAfter(task)) {
			const next = byName.get(name);
			if (next === undefined) continue;
			if (state.get(name) === "open") {
				const cycle = [...path.slice(path.indexOf(name)), name];
				read.source = next.sourceFile;
				read.problem(
					`${header(next)} ${afterKey(next, cycle[1]!)}`,
					`cycle ${cycle.map((each) => `\`${each}\``).join(" -> ")}`,
				);
			} else if (!state.has(name)) visit(next, [...path, name]);
		}
		state.set(task.name, "done");
	};
	for (const task of tasks) if (!state.has(task.name)) visit(task, [task.name]);
}

/**
 * Note each release-gating test that runs after, directly or not, a nightly test that sets `release_gate = false`,
 * which a release-gate run would then pull in and let hold a release.
 */
export function checkReleaseGate(read: Reader, tasks: ManifestTask[]): void {
	const byName = new Map(tasks.map((task) => [task.name, task]));
	for (const task of tasks) {
		// A pr or gate test runs after no nightly test, which checkAfter notes.
		read.source = task.sourceFile;
		if (!task.releaseGate || (task.tier !== "nightly" && task.tier !== "release-gate")) continue;
		// Breadth-first, so each signal-only test is named by its shortest chain.
		const seen = new Set<string>();
		const queue: string[][] = possibleAfter(task).map((name) => [name]);
		while (queue.length > 0) {
			const chain = queue.shift()!;
			const name = chain[chain.length - 1]!;
			const first = byName.get(name);
			if (first === undefined || seen.has(name)) continue;
			seen.add(name);
			if (first.tier === "nightly" && !first.releaseGate) {
				const via =
					chain.length > 1
						? `, through ${chain
								.slice(0, -1)
								.map((each) => `\`${each}\``)
								.join(" -> ")}`
						: "";
				read.problem(
					`${header(task)} ${afterKey(task, chain[0]!)}`,
					`runs after \`${name}\`, which sets \`release_gate = false\`${via}, so a release-gate run would pull it in`,
				);
				continue;
			}
			for (const next of possibleAfter(first)) queue.push([...chain, next]);
		}
	}
}
