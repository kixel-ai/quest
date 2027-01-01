import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { splitJunit } from "@kixel-ai/quest-core/ci-reports";
import type { ManifestTask } from "@kixel-ai/quest-core/manifest-types";
import type { TaskResult } from "@kixel-ai/quest-protocol/task-cache";
import { unitNameSegment } from "@kixel-ai/quest-protocol/unit-name";
import { decode, junitReport, reportProblem } from "../telemetry/reports";

export type ReportUnit = {
	task: Pick<ManifestTask, "junit" | "metrics" | "name" | "workspace">;
	member: { name: string } | null;
};

const validJunit = (bytes: Buffer) => {
	const checked = junitReport(bytes);
	return checked.problem === null && checked.failedTests.length === 0;
};

export function validLocalJunit(hit: TaskResult): boolean {
	const junit = hit.reports.find((each) => each.name === "junit.xml");
	return junit === undefined || validReport("junit.xml", Buffer.from(junit.base64, "base64"));
}

const validReport = (name: "junit.xml" | "metrics.json", bytes: Buffer) =>
	name === "junit.xml" ? validJunit(bytes) : reportProblem(name, bytes) === null;

export function validRemoteHit(task: Pick<ManifestTask, "junit" | "metrics">, hit: TaskResult): boolean {
	const outputs = declared(task);
	return (
		hit.reports.length === outputs.length &&
		outputs.every(({ name }) => {
			const report = hit.reports.find((each) => each.name === name);
			return report !== undefined && validReport(name, Buffer.from(report.base64, "base64"));
		})
	);
}

/** `--report` copies to `<dir>/<task>`, with one more segment for a workspace unit. */
export function reportDir(report: string | null, unit: ReportUnit): string | null {
	if (report === null) return null;
	return unit.member === null
		? join(report, unit.task.name)
		: join(report, unit.task.name, unitNameSegment(unit.member.name));
}

/** The reports `task` declares, each with the name `--report` gives its copy. */
export function declared(
	task: Pick<ManifestTask, "junit" | "metrics">,
): { path: string; name: "junit.xml" | "metrics.json" }[] {
	return [
		...(task.junit === null ? [] : [{ path: task.junit, name: "junit.xml" as const }]),
		...(task.metrics === null ? [] : [{ path: task.metrics, name: "metrics.json" as const }]),
	];
}

/** Nextest's JUnit suite prefix for workspace setup scripts, which belongs to the Cargo batch rather than a crate. */
const CARGO_SETUP_SCRIPT_PREFIX = "@setup-script:";
/** Collision-free splitJunit key for Cargo nextest setup-script suites, kept out of per-crate caches. */
const CARGO_SETUP_SCRIPT = Symbol("cargo-setup-script");
const isCargoSetupScript = (suite: string) =>
	suite.startsWith(CARGO_SETUP_SCRIPT_PREFIX) && suite.length > CARGO_SETUP_SCRIPT_PREFIX.length;

export function attribute<T extends ReportUnit>(
	batch: T[],
	valid: Collected["valid"],
	packages: readonly { dir: string; name: string }[],
): { units: Map<T, TaskResult["reports"]>; batch: string | null } | { problem: string } {
	const junit = valid.find((each) => each.name === "junit.xml");
	if (junit === undefined) return { units: new Map(batch.map((unit) => [unit, []])), batch: null };
	const js = batch[0]!.task.workspace === "js";
	/**
	 * Each unit's share of a workspace batch's report. Cargo suites are named by their test binary (`crate` or
	 * `crate::target`). JS suites are named by test-file paths from the repository root. Setup-script suites stay at the
	 * batch level, outside per-crate caches, and an unexpected unit is rejected so a command cannot report work it did not run.
	 */
	// Every package of the workspace, so a nested package's suites never pass for the package holding it.
	const dirs = packages.map(({ dir, name }) => [dir, name] as const);
	const owner = (suite: string): string | typeof CARGO_SETUP_SCRIPT => {
		if (!js) return isCargoSetupScript(suite) ? CARGO_SETUP_SCRIPT : suite.split("::")[0]!;
		// Windows runners name test files with backslashes, which elsewhere may be part of a name.
		const path = (process.platform === "win32" ? suite.replaceAll("\\", "/") : suite).replace(/^\.\//, "");
		let found: (typeof dirs)[number] | undefined;
		for (const each of dirs)
			if (path.startsWith(`${each[0]}/`) && (found === undefined || each[0].length > found[0].length)) found = each;
		return found?.[1] ?? suite;
	};
	const groups = splitJunit(decode(junit.bytes)!, owner);
	const names = new Set(batch.map((unit) => unit.member!.name));
	const strangers = [...groups.keys()].filter((name): name is string => typeof name === "string" && !names.has(name));
	if (strangers.length > 0)
		return {
			problem: js
				? `its JUnit report has tests of ${strangers.map((name) => JSON.stringify(name)).join(", ")}, outside the packages it was asked to run; a workspace command runs only the packages QUEST_BUN_FILTERS names, from the repository root`
				: `its JUnit report has tests of ${strangers.map((name) => JSON.stringify(name)).join(", ")}, which it was not asked to run; a workspace command runs only the crates QUEST_CARGO_PACKAGES names`,
		};
	return {
		units: new Map(
			batch.map((unit) => {
				const xml =
					groups.get(unit.member!.name) ?? '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites></testsuites>\n';
				return [unit, [{ name: "junit.xml", base64: Buffer.from(xml).toString("base64") }]];
			}),
		),
		batch: groups.get(CARGO_SETUP_SCRIPT) ?? null,
	};
}

export type Collected = {
	/** What fails an exit-zero task: missing reports or failed testcases in its JUnit report. */
	problems: string[];
	/** Each report Quest refuses, and why, which is left out of `--report` and fails the run. */
	refused: string[];
	/** The bytes of each valid report as checked, which `--report` and the cache both take. */
	valid: { name: "junit.xml" | "metrics.json"; bytes: Buffer }[];
};

/** Write reports under the unit directory, leaving an absent `--report` destination untouched. */
export function writeReports(destination: string | null, reports: readonly TaskResult["reports"][number][]): void {
	if (destination === null || reports.length === 0) return;
	mkdirSync(destination, { recursive: true });
	for (const { name, base64 } of reports) writeFileSync(join(destination, name), Buffer.from(base64, "base64"));
}

export function collect(
	top: string,
	outputs: { path: string; name: "junit.xml" | "metrics.json" }[],
	exitZero: boolean,
): Collected {
	const collected: Collected = { problems: [], refused: [], valid: [] };
	for (const { path, name } of outputs) {
		const file = join(top, path);
		if (!existsSync(file)) {
			if (exitZero) collected.problems.push(`it did not write ${path}`);
			continue;
		}
		const bytes = readFileSync(file);
		const junit = exitZero && name === "junit.xml" ? junitReport(bytes) : null;
		const problem = junit === null ? reportProblem(name, bytes) : junit.problem;
		if (problem !== null) {
			collected.refused.push(`${path} is malformed: ${problem}`);
			continue;
		}
		if (junit?.problem === null && junit.failedTests.length > 0)
			collected.problems.push(
				`${path} records failed testcases: ${junit.failedTests.map((test) => JSON.stringify(test)).join(", ")}`,
			);
		collected.valid.push({ name, bytes });
	}
	return collected;
}
