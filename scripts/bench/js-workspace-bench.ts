// Measure the engine's own work for `workspace = "js"` tasks on a warm cache, without running any task: listing the
// tree, discovering the workspace, resolving each task's packages, and selecting every unit's input files, as
// `quest test --all` does before replaying hits. Reads the repository only.
//
//   bun scripts/bench/js-workspace-bench.ts <repository> [runs]
//
// Prints each phase's median wall and CPU milliseconds over `runs` (default 5) in-process runs, then a digest of every
// unit's packages, reads, and input files, which must match across builds that claim identical cache keys.
import { cpuUsage } from "node:process";
import { jsWorkspace } from "../../packages/cli/src/ci/js-workspace";
import { digest, inputFiles, treeFiles } from "../../packages/cli/src/ci/task-cache";
import { git } from "../../packages/local/src/sys/git";
import { unitMatches } from "../../packages/manifest/src/manifest";
import { rootManifest } from "../../packages/manifest/src/root";

const top = process.argv[2];
const runs = Number(process.argv[3] ?? 5);
if (top === undefined || !(runs > 0)) {
	console.error("usage: bun scripts/bench/js-workspace-bench.ts <repository> [runs]");
	process.exit(2);
}
// Each run parses the manifest again, as each invocation does, so nothing memoized on its tasks carries over.
const load = () => {
	const manifest = rootManifest(top);
	if (manifest === null) throw new Error(`no quest.toml at ${top}`);
	const tasks = manifest.tasks.filter((task) => task.workspace === "js");
	if (tasks.length === 0) throw new Error(`${top} has no workspace = "js" task`);
	return { manifest, tasks };
};

const phases = new Map<string, { wall: number[]; cpu: number[] }>();
const time = <T>(name: string, phase: () => T): T => {
	const wall = performance.now();
	const cpu = cpuUsage();
	const result = phase();
	const used = cpuUsage(cpu);
	// A phase called once per task sums into its run's sample.
	const entry = phases.get(name) ?? { wall: [], cpu: [] };
	entry.wall[run] = (entry.wall[run] ?? 0) + performance.now() - wall;
	entry.cpu[run] = (entry.cpu[run] ?? 0) + (used.user + used.system) / 1000;
	phases.set(name, entry);
	return result;
};

let outcome = "";
let run = 0;
for (; run < runs; run++) {
	const { manifest, tasks } = load();
	const tree = time("treeFiles", () => treeFiles(top));
	const listed = git(top, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").filter(Boolean);
	const js = time("jsWorkspace", () => jsWorkspace(top, listed));
	const material: unknown[] = [];
	let units = 0;
	for (const task of tasks) {
		const members = time("forTask", () => js.forTask(task)).filter(
			(member) => !task.excludeUnits.some((pattern) => unitMatches(pattern, member.name)),
		);
		units += members.length;
		time("inputFiles", () => {
			for (const member of members) {
				const files = inputFiles(task, tree.files, manifest.repo.invalidateAll, {
					kind: "js",
					member,
					dirs: js.dirs,
				});
				material.push([task.name, member, files.map((file) => [file.path, file.oid])]);
			}
		});
	}
	outcome = `${tasks.length} tasks, ${units} units, ${tree.files.length} files, digest ${digest(material)}`;
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
for (const [name, { wall, cpu }] of phases)
	console.log(
		`${name.padEnd(12)} wall ${median(wall).toFixed(0).padStart(6)} ms  cpu ${median(cpu).toFixed(0).padStart(6)} ms`,
	);
console.log(outcome);
