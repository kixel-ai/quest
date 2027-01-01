import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { handedOver } from "@kixel-ai/quest-core/manifest-plan";
import type { Manifest } from "@kixel-ai/quest-core/manifest-types";
import {
	type ManifestTask,
	MISE_FILES,
	MISE_OPTIONAL_FILES,
	type Platform,
	possibleAfter,
} from "@kixel-ai/quest-core/manifest-types";
import { unkeyedRun } from "@kixel-ai/quest-core/manifest-validate";
import type { TaskUnit } from "@kixel-ai/quest-protocol/task-cache";
import { git } from "../sys/git";
import { hostCpuFeatures } from "./cpu-features";
import { type JsWorkspace, jsWorkspace } from "./js-workspace";
import { workingTree } from "./manifest";
import { miseProblem } from "./mise-problem";
import { digest } from "./nix-drv-cache";
import {
	CARGO_REPO_PATTERN,
	type CargoConfigs,
	cargoConfigInputs,
	cargoConfigs,
	DIRTY,
	fileKey,
	inputFiles,
	regularMode,
	stamp,
	type Tree,
	type TreeFile,
	treeFiles,
	usesCargo,
} from "./task-cache";
import type { TestIO } from "./test-exec";
import type { Unit, UnitPlan } from "./test-plan";
import { isCi, shellOf, type Tools, variables, type Workspaces } from "./test-runtime";

/** Why a host task is uncached. */
const UNPINNED = "it runs on the host's own tools, which nothing pins";

/** Everything a cache group's digest names, in the order it is hashed; a part left undefined stays out of the digest. */
interface KeyMaterial {
	version: number;
	system: string;
	cpu: string[] | undefined;
	shell: string;
	run: string;
	environment: [string, string][];
	variables: [string, string][];
	cargoConfig: Exclude<CargoConfigs, { uncached: string }>;
	junit: string | null;
	metrics: string | null;
	unit: unknown;
	files: string[][];
	after: (string | null)[];
}

/** Why quest.toml leaves `task` out of the cache, given the manifest's other `tasks`. */
function uncachedTask(task: ManifestTask, tasks: ManifestTask[]): string {
	if (task.kind === "setup") return "it is a setup step, which is never cached";
	if (task.toolchain === "host") return UNPINNED;
	if (task.tier === "weekly") return "it is a weekly test, which is never cached";
	if (task.tier === "nightly") return "it is a nightly test that does not set cache = true";
	if (task.metrics !== null) return "it declares metrics and does not set cache = true";
	if (task.outputs.length > 0) return "it declares outputs, which a reused pass would not write";
	const later = tasks.find((each) => possibleAfter(each).includes(task.name));
	if (later !== undefined) return `${later.name} runs after it and it does not set cache = true`;
	return "it sets cache = false";
}

/** One line per part of a cache key, `<name> <part> <hash>`, naming variables and Cargo configs but no value. */
function explainKey(name: string, key: { digest: string; material: KeyMaterial }): string {
	const lines = [["digest", key.digest]];
	for (const [part, value] of Object.entries(key.material)) {
		if (part === "cargoConfig" && key.material.cargoConfig.length === 0) continue;
		lines.push([part, value === undefined ? "unset" : digest(value)]);
		if (part === "variables")
			for (const [variable, text] of key.material.variables) lines.push([`${part}:${variable}`, digest(text)]);
		if (part === "environment")
			for (const [variable, text] of key.material.environment) lines.push([`${part}:${variable}`, digest(text)]);
		if (part === "cargoConfig")
			for (const [origin, ...config] of key.material.cargoConfig) lines.push([`${part}:${origin}`, digest(config)]);
	}
	return lines.map((line) => `${name} ${line.join(" ")}\n`).join("");
}

/** The id of a file changed or added since the run read the tree, which no digest names. */
const CHANGED = "changed";

// The build key is shared, while the cache still stores each crate's report and metrics individually.
export const cacheKey = (unit: Unit) =>
	unit.task.workspace === "cargo" ? digest([unit.digest, unit.member!.name]) : unit.digest!;
export const taskKey = (unit: Unit, digest: string): TaskUnit => ({
	task: unit.task.name,
	crate: unit.member?.name ?? null,
	digest,
});

export function testKeys(
	top: string,
	manifest: Manifest,
	target: Platform,
	plan: UnitPlan,
	fingerprint: ReadonlySet<string>,
	tools: Tools,
	workspaces: Workspaces,
	io: TestIO,
	explained?: string,
) {
	const { tasks, selections, units, taskProducers, unitProducers } = plan;
	const { shells, taskEnv } = tools;
	const { cargoWorkspaceKey, cargoWorkspaceFor, workspaceUnit } = workspaces;
	// Cargo unifies features across the selected crates. Its task must replay or execute that exact selection.
	const cacheGroups = selections
		.filter(([unit]) => fingerprint.has(unit!.task.name))
		.flatMap((batch) => (batch[0]!.task.workspace === "cargo" ? [batch] : batch.map((unit) => [unit])));
	/** What a cache group's units run after: a Cargo task's whole selection, or a unit of its own. */
	const groupProducers = ([unit]: Unit[]) =>
		unit!.task.workspace === "cargo" ? taskProducers.get(unit!.task.name)! : unitProducers.get(unit!)!;
	const realTop = realpathSync(top);
	const cargoInputs = new WeakMap<TreeFile[], Map<string, string>>();
	const cargoHomes = new Map<string, CargoConfigs>();
	const cargoRepos = new WeakMap<TreeFile[], boolean>();
	// Read once, and only when a task keys on them, since a host may have no way to.
	let cpuFeatures: string[] | undefined;
	/** The working tree as the run read it at its start, which every digest names. */
	const tree = treeFiles(top);
	/**
	 * The digest of everything a cache group reads in `files`, including the digests of the groups it runs after. For
	 * any listing but the run's start, as when checking a pass against what changed since, the Cargo configuration is
	 * read again rather than taken from the start.
	 */
	const digestOf = (
		group: Unit[],
		files: TreeFile[],
		prior: Map<Unit, string | null>,
	): { digest: string; material: KeyMaterial } | { uncached: string } => {
		const { task, member } = group[0]!;
		const unkeyed = unkeyedRun(task);
		if (unkeyed !== null) return { uncached: unkeyed };
		const isCargo = task.workspace === "cargo";
		const read = new Set<TreeFile>();
		for (const { member } of group)
			for (const file of inputFiles(
				task,
				files,
				manifest.repo.invalidateAll,
				member === null ? null : workspaceUnit(task, member),
			))
				read.add(file);
		// A link is read as what it leads to.
		for (const file of read) {
			if (file.mode !== "120000") continue;
			const linkPath = join(top, file.path);
			let target: string;
			try {
				// Where the host makes no links, Git writes the link's text as a file, whose bytes are hashed.
				if (!lstatSync(linkPath).isSymbolicLink()) continue;
				target = relative(realTop, realpathSync(linkPath)).split(sep).join("/");
				// A link it passes through may be one Git ignores, which could lead elsewhere with no keyed change.
				const direct = relative(top, resolve(dirname(linkPath), readlinkSync(linkPath)));
				if (direct.split(sep).join("/") !== target)
					return { uncached: `it reads the symbolic link ${file.path}, which leads through another` };
			} catch {
				return { uncached: `it reads the symbolic link ${file.path}, whose target cannot be read` };
			}
			const targets = files.filter((each) => each.path === target || each.path.startsWith(`${target}/`));
			if (targets.length === 0)
				return { uncached: `it reads the symbolic link ${file.path}, whose target Git does not list` };
			// The loop reaches these too, so a link among them is followed in turn.
			for (const each of targets) read.add(each);
		}
		// Tasks come after those they run after, whose digests each covers, since it may read what they wrote.
		const producers = groupProducers(group);
		const before = units.filter((each) => producers.has(each.task.name));
		const after = before.map((each) => prior.get(each) ?? null);
		if ([...read].some((file) => file.oid === DIRTY))
			return { uncached: "it reads a submodule with uncommitted changes" };
		const unlisted = group.flatMap(({ member }) => member?.unlisted ?? []);
		if (isCargo && unlisted.length > 0)
			return {
				uncached: `cargo metadata lists no crate at ${[...new Set(unlisted)].join(", ")}, a path dependency it may build`,
			};
		if (!isCargo && unlisted.length > 0)
			return { uncached: `it reads ${unlisted.join(", ")}, which Git does not list in this repository` };
		// Nothing pins the host's tools, which is also why the manifest refuses `cache` on such a task.
		if (task.toolchain === "host") return { uncached: UNPINNED };
		if (task.toolchain === "mise") {
			const problem = miseProblem(workingTree(top), [task.name]);
			if (problem !== null) return { uncached: problem };
			for (const path of [...MISE_FILES, ...MISE_OPTIONAL_FILES]) {
				const file = files.find((each) => each.path === path);
				if (file === undefined) {
					if ((MISE_OPTIONAL_FILES as readonly string[]).includes(path)) continue;
					return { uncached: `Git does not track ${path}` };
				}
				if (file.untracked) return { uncached: `Git does not track ${path}` };
				read.add(file);
			}
		}
		const [foreign] = handedOver(manifest, producers, target);
		if (foreign !== undefined)
			return { uncached: `it reads what ${foreign.name} wrote on another platform, which no digest names` };
		const shell = shells.get(shellOf(task)!)!;
		// Inspect the full listing once, even when the task's paths exclude the manifest.
		let hasCargoRepo = cargoRepos.get(files);
		if (hasCargoRepo === undefined) {
			hasCargoRepo = files.some(({ path }) => CARGO_REPO_PATTERN.test(path));
			cargoRepos.set(files, hasCargoRepo);
		}
		// Cargo reads its configuration from the Cargo home the task runs with: the keyed environment's, then its
		// pass list's, then its environment table's.
		const cargoConfig = usesCargo(task, read, hasCargoRepo)
			? cargoConfigs(
					top,
					{ ...shell.env, ...Object.fromEntries(variables(taskEnv, task.pass)), ...task.environment },
					files === tree.files ? cargoHomes : undefined,
				)
			: [];
		if ("uncached" in cargoConfig) return cargoConfig;
		const cargoProblem = cargoConfigInputs(top, cargoConfig);
		if ("uncached" in cargoProblem) return cargoProblem;
		const uncachedBefore = before.find((each) => (prior.get(each) ?? null) === null);
		if (uncachedBefore !== undefined)
			return { uncached: `it runs after ${uncachedBefore.name}, whose inputs no digest names` };
		// Manifests outside the selection can still contribute features (e.g. workspace-wide unification).
		// Read them and the lockfile even if Git ignores them or the task's paths exclude them.
		let cargoGraph = isCargo ? cargoInputs.get(files)?.get(cargoWorkspaceKey(task)) : undefined;
		if (isCargo && cargoGraph === undefined) {
			const manifests = ["Cargo.lock", ...cargoWorkspaceFor(task).manifests];
			cargoGraph = digest(manifests.map((path) => [path, readFileSync(join(top, path), "utf8")]));
			if (!cargoInputs.has(files)) cargoInputs.set(files, new Map());
			cargoInputs.get(files)!.set(cargoWorkspaceKey(task), cargoGraph);
		}
		if (task.cpuFeatures) cpuFeatures ??= (io.cpuFeatures ?? hostCpuFeatures)();
		const material: KeyMaterial = {
			// The Cargo batch key supersedes the per-crate key without invalidating other task caches.
			version: isCargo ? 8 : 7,
			// A pass of the 64-bit host's own never stands in for one of the 32-bit platform it also runs.
			system: target === "linux/armv7" ? "armv7-linux" : `${process.arch}-${process.platform}`,
			// Undefined, which JSON leaves out, keeps the keys of tasks that do not opt in.
			cpu: task.cpuFeatures ? cpuFeatures : undefined,
			shell: shell.drv,
			run: task.run,
			environment: Object.entries(task.environment).sort(),
			variables: task.ci ? shell.variables : shell.variables.filter(([name]) => !isCi(name)),
			// Read for each digest, so a pass is recorded only while the configuration it ran with still holds.
			cargoConfig,
			junit: task.junit,
			metrics: task.metrics,
			unit: isCargo
				? { kind: "cargo", crates: group.map(({ member }) => [member!.name, member!.packages]), cargoGraph }
				: member === null
					? null
					: { kind: task.workspace, name: member.name, packages: member.packages, manifest: null },
			files: files.filter((file) => read.has(file)).map(fileKey),
			after,
		};
		return { digest: digest(material), material };
	};
	const digests = new Map<Unit, string | null>();
	const cached: Unit[][] = [];
	for (const group of cacheGroups) {
		const key = digestOf(group, tree.files, digests);
		for (const unit of group) {
			unit.digest = "digest" in key ? key.digest : null;
			digests.set(unit, unit.digest);
		}
		const { task } = group[0]!;
		if (task.name === explained) {
			const name = task.workspace === "cargo" ? task.name : group[0]!.name;
			// An uncached task's digest still enters those of the tasks after it, so its parts print too, or why it has none.
			const reasons = new Set<string>();
			if (!task.cache) reasons.add(uncachedTask(task, manifest.tasks));
			if ("uncached" in key) reasons.add(key.uncached);
			for (const reason of reasons) io.stdout(`${name} uncached ${reason}\n`);
			if ("digest" in key) {
				io.stdout(explainKey(name, key));
				if (task.workspace === "cargo") for (const unit of group) io.stdout(`${unit.name} digest ${cacheKey(unit)}\n`);
			}
			continue;
		}
		if (!task.cache) continue;
		if ("uncached" in key) {
			for (const unit of group) io.stderr(`quest: ${unit.name} is not cached, since ${key.uncached}\n`);
			continue;
		}
		cached.push(group);
	}
	/** The JS workspace read again from each listing a batch's passes are checked against, once per batch. */
	const rediscovered = new WeakMap<TreeFile[], JsWorkspace>();
	/** Why a unit's inputs no longer match its digest, including its prerequisites' inputs. */
	const changedSince = (unit: Unit, files: TreeFile[]): string | null => {
		const fresh = new Map<Unit, string | null>();
		const own = cacheGroups.find((group) => group.includes(unit))!;
		const prerequisites = new Set(groupProducers(own));
		for (const each of [...tasks].reverse())
			if (prerequisites.has(each.name)) for (const before of taskProducers.get(each.name)!) prerequisites.add(before);
		for (const group of cacheGroups) {
			if (group !== own && !prerequisites.has(group[0]!.task.name)) continue;
			const again = digestOf(group, files, fresh);
			for (const each of group) fresh.set(each, "digest" in again ? again.digest : null);
		}
		if (fresh.get(unit) !== unit.digest) return "its inputs changed while it ran";
		// A JS package's digest names the lock packages discovery resolved, which an install meanwhile may
		// have changed under its tests.
		if (unit.task.workspace === "js" && stamp(top, "bun.lock") !== tree.stamps.get("bun.lock")) {
			let workspace = rediscovered.get(files);
			if (workspace === undefined) {
				workspace = jsWorkspace(
					top,
					files.map(({ path }) => path),
				);
				rediscovered.set(files, workspace);
			}
			const again = workspace.forTask(unit.task).find(({ name }) => name === unit.member!.name);
			if (JSON.stringify(again?.packages) !== JSON.stringify(unit.member!.packages))
				return "its locked packages changed while it ran";
		}
		return null;
	};

	return { cached, current: () => current(top, tree), changedSince };
}
/**
 * The working tree as it stands, for checking a batch's passes against the digests the run's start read: each
 * file then listed, hashed again only once its stamp moved, and each one since added, which may be read.
 */
function current(top: string, start: Tree): TreeFile[] {
	// A submodule's commit can move with no stamp changing, so a tree holding one is read again whole.
	if (start.files.some((file) => file.mode === "160000")) return treeFiles(top).files;
	// Staging or untracking a file leaves its stamp alone. Git's -t marks untracked paths with "? ".
	const listed = new Map<string, boolean>();
	const paths = git(top, ["ls-files", "-t", "-z", "--cached", "--others", "--exclude-standard"]);
	for (const line of paths.split("\0")) if (line !== "") listed.set(line.slice(2), line.startsWith("? "));
	const moved: { file: TreeFile; was: string }[] = [];
	const files = start.files.map((file) => {
		if (listed.get(file.path) !== !!file.untracked) return { ...file, oid: CHANGED };
		if (stamp(top, file.path) === start.stamps.get(file.path)) return file;
		const again = { ...file, oid: CHANGED };
		moved.push({ file: again, was: file.oid });
		return again;
	});
	// A file rewritten with the same bytes and mode, such as by a generator, keeps its id.
	const rehash = moved.filter(({ file }) => {
		if (!file.mode.startsWith("100") || file.path.includes("\n")) return false;
		const info = lstatSync(join(top, file.path), { throwIfNoEntry: false });
		return info?.isFile() === true && regularMode(info.mode, file.mode) === file.mode;
	});
	if (rehash.length > 0) {
		const paths = rehash.map(({ file }) => file.path).join("\n");
		const oids = git(top, ["hash-object", "--no-filters", "--stdin-paths"], { input: paths }).split("\n");
		rehash.forEach(({ file, was }, index) => {
			if (oids[index] === was) file.oid = was;
		});
	}
	// Each file added since, staged or not, and each tracked one deleted when the run started, then restored.
	for (const path of listed.keys())
		if (!path.endsWith("/") && !start.stamps.has(path)) files.push({ path, mode: "100644", oid: CHANGED });
	for (const [path, was] of start.stamps)
		if (was === null && stamp(top, path) !== null) files.push({ path, mode: "100644", oid: CHANGED });
	return files;
}
