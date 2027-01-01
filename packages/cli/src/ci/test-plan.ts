import { InputError } from "@kixel-ai/quest-core/forge";
import type { TaskPick } from "@kixel-ai/quest-core/manifest-plan";
import {
	chosenTasks,
	patternPaths,
	pickTasks,
	reachedPaths,
	redeclaredTasks,
	shellPatterns,
	unitMatches,
} from "@kixel-ai/quest-core/manifest-plan";
import type { Manifest } from "@kixel-ai/quest-core/manifest-types";
import { MANIFEST_FILE, type ManifestTask, type Platform, possibleAfter } from "@kixel-ai/quest-core/manifest-types";
import { producersOf, unitSelected, type WorkspaceMember } from "./task-cache";
import type { TestOptions } from "./test-exec";
import type { Workspaces } from "./test-runtime";

/** What a task is cached and reported by: the task itself, or one crate or package of a workspace task. */
export interface Unit {
	task: ManifestTask;
	member: WorkspaceMember | null;
	/** The task's name, then `:` and the member's for one member. */
	name: string;
	/** The digest of the inputs, shared by all the selected crates of a Cargo task. */
	digest: string | null;
}

const inFull = (name: string) =>
	new InputError(`cannot select units of ${name}: another requested task needs it in full`);
const refuseUnits = (name: string, why: string) => new InputError(`cannot select units of ${name}: ${why}`);
const unselected = "this run does not select it; name it with --only";

export function taskPlan(manifest: Manifest, pick: TaskPick, options: TestOptions) {
	const picked = pickTasks(manifest, pick);
	// Set only now, since a variable given for this run is no change to the task's declaration.
	const tasks = picked.map((task): ManifestTask => {
		const scoped = options.environment?.get(task.name);
		return scoped === undefined
			? task
			: { ...task, environment: { ...task.environment, ...Object.fromEntries(scoped) } };
	});
	// The tasks to run: at first the chosen ones and all they run after whatever their units. Choosing units, below, adds
	// what those run after too, and any other pick only `unit_after` names stays out.
	const kept = chosenTasks(manifest, pick);
	/** The kept tasks another runs after, which needs all their work. */
	const prerequisites = new Set<string>();
	if (options.units !== undefined) {
		if (tasks.length === 0) throw new InputError("explicit units need a workspace task");
		// Exact units take of the tier's tests without units only what they run after.
		const producers = new Set(tasks.flatMap(possibleAfter));
		for (const { name, workspace } of tasks)
			if (workspace === null && producers.has(name) && !options.only?.includes(name)) kept.delete(name);
	}
	for (const task of [...tasks].reverse())
		if (kept.has(task.name))
			for (const name of task.after) {
				kept.add(name);
				prerequisites.add(name);
			}
	if (options.units !== undefined) {
		for (const task of tasks) {
			if (!kept.has(task.name)) continue;
			if (prerequisites.has(task.name)) {
				if (options.only?.includes(task.name)) throw inFull(task.name);
			} else if (task.workspace === null)
				throw new InputError(`cannot select units of ${task.name}: it has no workspace`);
		}

		if (options.units.size === 0) return null;
	}
	for (const name of options.taskUnits?.keys() ?? []) {
		const refuse = (why: string) => refuseUnits(name, why);
		if (!manifest.tasks.some((task) => task.name === name))
			throw refuse(`${MANIFEST_FILE} declares no test or setup step of that name`);
		const task = tasks.find((each) => each.name === name);
		if (task === undefined) throw refuse(unselected);
		if (task.workspace === null) throw refuse("it has no workspace");
		if (prerequisites.has(name)) throw refuse("another selected task needs it in full");
	}

	return { tasks, kept, prerequisites };
}
export type TaskPlan = NonNullable<ReturnType<typeof taskPlan>>;

export function cachePolicy(options: TestOptions, manifest: Manifest, target: Platform, tasks: ManifestTask[]) {
	const explained = options.explainKey;
	const local = options.cache && options.localCache !== false;
	const remote = options.cache && options.remoteCache !== false && manifest.repo.taskCache !== null;
	// The remote cache's wire format has no 32-bit Arm, so an armv7 pass stays on the 64-bit host that ran it.
	const shares = (task: ManifestTask) => remote && task.cache === "remote" && target !== "linux/armv7";
	const caching = explained !== undefined || tasks.some((task) => task.cache !== false && (local || shares(task)));
	// Walk back through prerequisites. Only shells that can contribute to a pass need a fingerprint. Reading a Cargo
	// workspace takes one of them, so this counts what any unit may run after.
	const fingerprint = new Set<string>();
	if (caching)
		for (const task of [...tasks].reverse())
			if (task.cache || task.name === explained || fingerprint.has(task.name)) {
				fingerprint.add(task.name);
				for (const before of possibleAfter(task)) fingerprint.add(before);
			}

	return { local, shares, caching, fingerprint };
}
export type CachePolicy = ReturnType<typeof cachePolicy>;

export function unitPlan(
	manifest: Manifest,
	pick: TaskPick,
	options: TestOptions,
	plan: TaskPlan,
	workspace: Pick<Workspaces, "js" | "workspaceUnit" | "lockFor" | "cargoWorkspaceFor">,
) {
	const { tasks } = plan;
	const { changed, base: baseManifest = null, cargoRoots = [] } = pick;
	const { js, cargoWorkspaceFor, workspaceUnit, lockFor } = workspace;
	const kept = new Set(plan.kept);
	const prerequisites = new Set(plan.prerequisites);
	const messages: string[] = [];
	// A change selects the crates it reaches, --only included, unless the run takes every unit: with --all, or after a
	// change to the manifest's [repo] table or an invalidate_all path, which reaches every task.
	const redeclared = changed === null ? null : redeclaredTasks(manifest, changed, baseManifest);
	// A task also takes every crate when another task runs after it, which needs all its work, or when a change reached
	// it through its declaration, through the dev shell, whose tools build every crate, or through a task it runs after,
	// such as generated code no crate's files hold.
	const paths = changed === null ? null : patternPaths(manifest, changed);
	const reached = paths === null ? null : reachedPaths(manifest.tasks, paths, shellPatterns(manifest.repo), cargoRoots);
	const reachedWhole = (task: ManifestTask) =>
		redeclared === null ||
		redeclared.whole.has(task.name) ||
		reached!.viaShell(task).size > 0 ||
		reached!.viaProducers(task).size > 0;
	// One that reached it through what only some units run after selects those.
	const reachedAfter = (task: ManifestTask, member: WorkspaceMember) => {
		const producers = producersOf(task, [member]);
		return [...producers].some((name) => redeclared!.all.has(name)) || reached!.viaProducers(task, producers).size > 0;
	};
	/** The units each kept task runs, one batch for a workspace task, which may have none. */
	const chosenUnits = new Map<string, Unit[]>();
	/** What each kept task's units run after. */
	const taskProducers = new Map<string, ReadonlySet<string>>();
	const selectUnits = (task: ManifestTask): Unit[] => {
		if (task.workspace === null) return [{ task, member: null, name: task.name, digest: null }];
		const all = task.workspace === "js" ? js!.forTask(task) : cargoWorkspaceFor(task).crates;
		for (const key of ["unitInputs", "unitAfter"] as const)
			for (const name of Object.keys(task[key]))
				if (!all.some((member) => member.name === name))
					throw new Error(
						`${MANIFEST_FILE}: ${task.name} ${key === "unitInputs" ? "unit_inputs" : "unit_after"} names unknown unit ${name}`,
					);
		for (const pattern of task.excludeUnits)
			if (!all.some((member) => unitMatches(pattern, member.name)))
				throw new Error(
					`${MANIFEST_FILE}: ${task.name} exclude_units pattern \`${pattern}\` matches no workspace member`,
				);
		const members = all.filter((member) => !task.excludeUnits.some((pattern) => unitMatches(pattern, member.name)));
		const explicit = prerequisites.has(task.name) ? undefined : (options.units ?? options.taskUnits?.get(task.name));
		let selected: WorkspaceMember[] = members;
		if (explicit !== undefined) {
			for (const name of explicit)
				if (!members.some((member) => member.name === name))
					throw new InputError(`--unit ${name}: unknown or excluded unit of ${task.name}`);
			// Keep workspace order, since a Cargo selection has one batch key whatever order the caller used.
			selected = members.filter((member) => explicit.has(member.name));
		} else if (!prerequisites.has(task.name) && task.outputs.length === 0 && !reachedWhole(task)) {
			// A task with outputs may supply another host's run, which needs all its work.
			const lock = lockFor(task);
			selected = members.filter(
				(member) =>
					unitSelected(task, manifest.repo.invalidateAll, workspaceUnit(task, member), paths!, lock, cargoRoots) ||
					reachedAfter(task, member),
			);
		}
		if (selected.length < members.length) {
			const kind = task.workspace === "cargo" ? "crates" : "packages";
			messages.push(`quest: ${task.name} selects ${selected.length} of ${members.length} ${kind}\n`);
		}
		return selected.map((member) => ({ task, member, name: `${task.name}:${member.name}`, digest: null }));
	};
	// Tasks come after those they run after, so going back, each is reached once every unit that may need it is chosen.
	for (const task of [...tasks].reverse()) {
		const { name } = task;
		if (!kept.has(name)) {
			if (options.taskUnits?.has(name)) throw refuseUnits(name, unselected);
			continue;
		}
		if (prerequisites.has(name)) {
			if (options.units !== undefined && options.only?.includes(name)) throw inFull(name);
			if (options.taskUnits?.has(name)) throw refuseUnits(name, "another selected task needs it in full");
		}
		const chosen = selectUnits(task);
		const producers = producersOf(
			task,
			chosen.map(({ member }) => member),
		);
		for (const name of producers) {
			kept.add(name);
			prerequisites.add(name);
		}
		chosenUnits.set(name, chosen);
		taskProducers.set(name, producers);
	}
	const selections = tasks.map((task) => chosenUnits.get(task.name) ?? []).filter((batch) => batch.length > 0);
	const units = selections.flat();
	/** What each unit runs after. */
	const unitProducers = new Map(units.map((unit) => [unit, producersOf(unit.task, [unit.member])]));

	return { tasks, kept, messages, selections, units, unitProducers, taskProducers, chosenUnits };
}
export type UnitPlan = ReturnType<typeof unitPlan>;

export function schedulePlan(
	options: Pick<TestOptions, "phases" | "tier" | "only">,
	plan: UnitPlan,
	hits: ReadonlyMap<Unit, unknown>,
) {
	const { tasks, units, unitProducers, taskProducers } = plan;
	// Walk back from misses and explicit setup requests. A miss may read what an indirect prerequisite
	// writes, even when the test in between replays a cached pass.
	const needed = new Set<string>();
	for (const unit of units)
		if (unit.task.kind === "test" && !hits.has(unit)) for (const name of unitProducers.get(unit)!) needed.add(name);
	for (const task of [...tasks].reverse()) {
		if (task.kind === "setup" && options.only?.includes(task.name)) needed.add(task.name);
		if (needed.has(task.name)) for (const name of taskProducers.get(task.name) ?? []) needed.add(name);
	}
	const omitSetup = (unit: Unit) => unit.task.kind === "setup" && !needed.has(unit.task.name);
	// The fast phase: the fast tests and the setup steps they run after, which a pr or gate run finishes first, each main
	// unit waiting on them as on its `after` tasks. Only for scheduling: digests read `after` alone, so a fast hit lets
	// main start at once. Cumulative tiers run everything, so a format failure never costs a nightly or release its
	// other signal.
	const fast = new Set<string>();
	if (options.phases && (options.tier === "pr" || options.tier === "gate"))
		for (const task of [...tasks].reverse())
			if (task.phase === "fast" || fast.has(task.name)) {
				fast.add(task.name);
				for (const name of taskProducers.get(task.name) ?? []) fast.add(name);
			}
	// Fast units first, which keeps `after`'s order, since a fast test runs after no main one: a fast hit replays before
	// the scan reaches the main units it releases.
	const fastUnits = units.filter((unit) => fast.has(unit.task.name));
	const scheduled = [...fastUnits, ...units.filter((unit) => !fast.has(unit.task.name))];
	// A unit is keyed when its digest names a pass: a cached one's, or one a keyed unit's digest covers through
	// `after`, since what it writes under that digest must not vary either. Units come after those they run after.
	const keyed = new Set<Unit>();
	for (const unit of [...units].reverse())
		if (
			unit.digest !== null &&
			(unit.task.cache || [...keyed].some((each) => unitProducers.get(each)!.has(unit.task.name)))
		)
			keyed.add(unit);

	return { keyed, omitSetup, scheduled, fast, units, unitProducers, taskProducers, chosenUnits: plan.chosenUnits };
}

export type SchedulePlan = ReturnType<typeof schedulePlan>;
