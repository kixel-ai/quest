import type { FailedJob } from "./land-watch";

/** `text` within `max` characters, cut at a word and ending in `…` when it was cut, or in `end` when it was not. */
export function clip(text: string, max: number, end = ""): string {
	if (text.length <= max) return end && !text.endsWith(end) ? text + end : text;
	const cut = text.slice(0, max - 1);
	const space = cut.lastIndexOf(" ");
	return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** A failure a job's runner reported before any of the workflow's steps ran, so no pull request's code caused it. */
export interface RunnerFailure {
	/** The runner's name from the job's setup, when it printed one. */
	runner?: string;
	/** The failing job and the runner's line that names the failure. */
	failure: string;
}

/** The lines the runner prints right before a self-hosted runner's job-started and job-completed hooks run. */
const STARTED = "A job started hook has been configured by the self-hosted runner administrator";
const COMPLETED = "A job completed hook has been configured by the self-hosted runner administrator";
/** A broken runner disk or mount, in the runner's own setup or job-started hook. */
const BROKEN = /No space left on device|\bENOSPC\b|Read-only file system|\bEROFS\b/;
/**
 * A warning or error the runner administrator's job-started hook printed, such as a health check's. The
 * runner's own `##[error]` lines are left out: past the hook they may be a PR's, such as its container's pull.
 */
const WARNED = /^(?:\[(?:WARN|ERROR)|##\[warning\]|(?:warning|error):)/i;

/**
 * The runner failure behind `jobs`, if every one failed before any workflow step ran, with its runner's setup
 * or job-started hook reporting a broken disk or mount, or the hook a warning or error. A job that reached a
 * workflow step gets no runner retry, whatever the runner said first: a hook may warn on every job. An
 * empty or missing log, or a workflow-caused setup failure such as an unresolvable action, names no cause.
 * The job-started hook's output ends at the runner's next group, such as its container setup, whose errors a
 * PR's workflow may cause; the job-completed hook runs after the failure, so neither counts as evidence.
 */
export function runnerFailure(jobs: { workflow: string; name: string; log: string }[]): RunnerFailure | undefined {
	const failures = jobs.map((job): RunnerFailure | undefined => {
		const lines = job.log.split("\n").map((line) => line.trimEnd());
		const setup: string[] = [];
		const hook: string[] = [];
		let region: "setup" | "started" | "after" | "completed" = "setup";
		for (const [index, line] of lines.entries()) {
			if (line.startsWith("##[group]Run ")) {
				// A hook's own group follows the runner's line naming it; any other group is a workflow step.
				const before = lines[index - 1]?.trim();
				if (before === STARTED && region === "setup") region = "started";
				else if (before === COMPLETED && region !== "completed") region = "completed";
				else return undefined;
			} else if (line.startsWith("##[group]") && region === "started") region = "after";
			if (region === "setup") setup.push(line);
			else if (region === "started") hook.push(line);
		}
		const runner = setup.map((line) => /^Runner name: '([^']+)'$/.exec(line)?.[1]).find(Boolean);
		const named =
			[...setup, ...hook].find((line) => BROKEN.test(line)) ?? hook.find((line) => WARNED.test(line.trim()));
		return named
			? { ...(runner ? { runner } : {}), failure: `${job.workflow} / ${job.name}: ${clip(named.trim(), 200)}` }
			: undefined;
	});
	return failures.length > 0 && failures.every(Boolean) ? failures[0] : undefined;
}

/**
 * What cut `jobs` off, if a runner shutdown stopped every one mid-step. A PR's code may kill its own runner, so this
 * earns the one unchanged retry but is no evidence against the runner.
 */
export function runnerShutdown(jobs: FailedJob[]): string | undefined {
	const [first] = jobs;
	return first && jobs.every((job) => job.cutOff)
		? `${first.workflow} / ${first.name}: its runner shut down during ${first.step}`
		: undefined;
}
