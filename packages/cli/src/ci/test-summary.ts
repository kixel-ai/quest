import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ManifestTask, type Platform, platformParts } from "@kixel-ai/quest-core/manifest-types";
import type { TaskResult } from "@kixel-ai/quest-protocol/task-cache";
import { cancelled } from "../sys/interrupt";
import type { JsWorkspace } from "./js-workspace";
import type { SchedulePlan } from "./test-plan";
import { attribute, collect, declared, reportDir, writeReports } from "./test-reports";
import { OUTCOMES, type Outcome } from "./test-scheduler";
import type { TestIO, Unit } from "./test-types";

export function batchReports(
	top: string,
	report: string | null,
	batch: Unit[],
	js: JsWorkspace | null,
	status: string | null,
) {
	const first = batch[0]!;
	const { task } = first;
	const outputs = declared(task);
	const workspaceTask = task.workspace !== null;
	let problems: string[];
	let malformed: string[] = [];
	/** Each unit's reports: the task's own, or for a workspace task, the share of the batch's that names it. */
	let reports = new Map<Unit, TaskResult["reports"]>();
	try {
		const collected = collect(top, outputs, status === null);
		({ problems, refused: malformed } = collected);
		if (!workspaceTask) {
			const result = collected.valid.map(({ name, bytes }) => ({ name, base64: bytes.toString("base64") }));
			reports.set(first, result);
			const destination = reportDir(report, first);
			writeReports(destination, result);
		}
		// A failed run's report goes to --report too, so its failed tests reach Kixel Quest.
		else if (
			malformed.length === 0 &&
			((status === null && problems.length === 0) || collected.valid.some((each) => each.name === "junit.xml"))
		) {
			const attributed = attribute(batch, collected.valid, js?.packages ?? []);
			if ("problem" in attributed) problems.push(attributed.problem);
			else {
				reports = attributed.units;
				for (const [unit, each] of reports) {
					const destination = reportDir(report, unit);
					writeReports(destination, each);
				}
				if (report !== null && attributed.batch !== null) {
					const destination = join(report, task.name);
					mkdirSync(destination, { recursive: true });
					writeFileSync(join(destination, "junit.xml"), attributed.batch);
				}
			}
		}
	} catch (error) {
		problems = [`cannot collect its reports: ${(error as Error).message}`];
	}

	return { reports, problems, malformed };
}

interface Summary {
	results: Map<Unit, string>;
	failureTails: Map<string, string>;
	refused: string[];
	gateFailed: boolean;
	outcomes: ReadonlyMap<Unit, Outcome>;
}
export function summarize(
	io: TestIO,
	target: Platform,
	nightly: string | undefined,
	signal: AbortSignal,
	tasks: ManifestTask[],
	{ units, omitSetup }: SchedulePlan,
	{ results, failureTails, refused, gateFailed, outcomes }: Summary,
) {
	const counts = new Map<Outcome, number>();
	const nightlySummary: string[] = [];
	let incomplete = false;
	const [resultOs, resultArch] = platformParts(target);
	for (const unit of units) {
		if (omitSetup(unit)) continue;
		const outcome = outcomes.get(unit) ?? "skipped";
		counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
		const result = results.get(unit);
		if (nightly) {
			if (unit.task.releaseGate) {
				if (outcome === "failed") gateFailed = true;
				else if (outcome !== "passed") incomplete = true;
			}
			nightlySummary.push(
				`- ${result === "hit" ? "cached" : result === undefined ? "skipped" : "ran"} \`${unit.name}\` · ${outcome}`,
			);
		}
		if (result === "hit") io.stderr(`quest: cached (hit) ${unit.name}\n`);
		else if (result !== undefined)
			io.stderr(`quest: ran ${unit.name} (${result}${outcome === "passed" ? "" : `, ${outcome}`})\n`);
	}
	for (const task of tasks) {
		const taskOutcomes = units
			.filter((unit) => unit.task === task && !omitSetup(unit))
			.map((unit) => outcomes.get(unit) ?? "skipped");
		if (taskOutcomes.length === 0) continue;
		const status: Outcome = taskOutcomes.includes("failed")
			? "failed"
			: taskOutcomes.includes("cancelled")
				? "cancelled"
				: taskOutcomes.includes("skipped")
					? "skipped"
					: "passed";
		io.stderr(
			`quest: suite-result v1 ${JSON.stringify({ suite: task.name, status, os: resultOs, arch: resultArch })}\n`,
		);
	}
	const cached = [...results.values()].filter((result) => result === "hit").length;
	if (failureTails.size > 0) {
		io.stderr("quest: failure digest\n");
		for (const [label, digest] of failureTails) io.stderr(`== ${label} ==\n${digest}\n`);
		io.stderr("quest: end failure digest\n");
	}
	io.stderr(
		`quest: ${OUTCOMES.flatMap((each) =>
			counts.has(each)
				? [`${counts.get(each)} ${each}${each === "passed" && cached > 0 ? ` (${cached} cached)` : ""}`]
				: [],
		).join(", ")}\n`,
	);
	if (refused.length > 0)
		io.stderr(
			`quest: ${refused.length} malformed ${refused.length === 1 ? "report" : "reports"} left out:\n${refused.map((each) => `  ${each}\n`).join("")}`,
		);
	if (signal.aborted) return cancelled(signal);
	if (nightly) {
		if (io.env.GITHUB_STEP_SUMMARY !== undefined)
			appendFileSync(io.env.GITHUB_STEP_SUMMARY, `${nightlySummary.join("\n")}\n`);
		if ((gateFailed || !incomplete) && io.env.GITHUB_OUTPUT !== undefined)
			appendFileSync(io.env.GITHUB_OUTPUT!, `checkpoint=${nightly} ${gateFailed ? "red" : "green"} ${io.now()}\n`);
	}
	return counts.has("failed") || counts.has("cancelled") || refused.length > 0 ? 1 : 0;
}
